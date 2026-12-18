/**
 * godot-agent-kit — auto-binding control pane for a live-controlled Godot game.
 *
 * Install: copy to ~/.hermes/desktop-plugins/godot-agent-kit/plugin.js (the
 * folder name must match the ID constant below). There are NO per-project
 * constants anymore: the pane binds itself to whatever project the focused
 * session's workspace is.
 *
 * Binding flow (auto-bind):
 *  1. Each project's supervisor writes `.godot-agent-kit.json` to the project
 *     root at daemon start (name, bridge_port, supervisor_port, token_file —
 *     no secret in the marker, just a file reference).
 *  2. The kit registry daemon (registry/registry.py, fixed port 18780) serves
 *     markers: GET /lookup?cwd=<session workspace> resolves marker + token
 *     file (origin-gated: non-loopback http(s) origins get 403).
 *  3. This pane looks up host.state.cwd on load and whenever the session
 *     changes: found → bound (live stats + controls target THAT project);
 *     missing → setup card; registry unreachable → error card + retry. An
 *     existing binding survives registry blips (only the lookup needs it).
 *     "Never drive the wrong project" is now structural: the pane only ever
 *     talks to the session's own project.
 *
 * Channels (once bound):
 *  - DIRECT game API (bridge_port): live state/logs polling, movement pad,
 *    dev toggle (game sends CORS *).
 *  - DIRECT supervisor (supervisor_port): start/stop/restart + stdout logs;
 *    token fetched from the registry at runtime, never stored in this file.
 *  - AGENT fallback: host.composer.submit(null, "panel: …") sends a prompt to
 *    chat when the supervisor is unreachable; the free-form "tell the agent"
 *    box always goes through the agent.
 *
 * Form: plain ESM runtime plugin — imports only @hermes/plugin-sdk, react,
 * react/jsx-runtime; own CSS injected into document.head (disk plugins are not
 * Tailwind-scanned), themed with var(--ui-*) + fallbacks.
 *
 * JSX-runtime gotcha: children go INSIDE props ({children: [...]}), never as a
 * third positional argument — jsx/jsxs's third arg is `key`. An array passed
 * positionally renders an empty node, silently.
 */
import { host, useValue } from '@hermes/plugin-sdk'
import { useEffect, useRef, useState } from 'react'
import { jsx, jsxs } from 'react/jsx-runtime'

const ID = 'godot-agent-kit'  // must match the plugin folder name
const REGISTRY = 'http://127.0.0.1:18780'  // kit registry daemon (registry/registry.py)
const SHOW_PAD = true  // false for games without a WASD player

const CSS = `
.gbp{display:flex;flex-direction:column;gap:8px;padding:10px;font-size:12px;line-height:1.45;color:var(--ui-text-primary,#ddd);height:100%;overflow-y:auto}
.gbp .card{border:1px solid var(--ui-border,rgba(128,128,128,.28));border-radius:8px;padding:8px 10px;flex:0 0 auto}
.gbp .sect{font-size:10px;text-transform:uppercase;letter-spacing:.08em;color:var(--ui-text-tertiary,#999);margin-bottom:6px}
.gbp .row{display:flex;gap:6px;flex-wrap:wrap;align-items:center}
.gbp .stats{display:flex;gap:12px;flex-wrap:wrap;font-variant-numeric:tabular-nums}
.gbp .muted{color:var(--ui-text-tertiary,#999);font-size:11px}
.gbp .dot{width:9px;height:9px;border-radius:50%;background:var(--ui-text-tertiary,#777);flex:0 0 auto}
.gbp .dot.on{background:#35d07f;box-shadow:0 0 6px #35d07f88}
.gbp .dot.dev{background:#ffd75e;box-shadow:0 0 6px #ffd75e88}
.gbp button{font:inherit;font-size:12px;padding:4px 10px;border-radius:6px;border:1px solid var(--ui-border,rgba(128,128,128,.28));background:var(--ui-bg-tertiary,rgba(128,128,128,.08));color:var(--ui-text-primary,#ddd);cursor:pointer}
.gbp button:hover{border-color:var(--ui-accent,#4a9eff)}
.gbp button:disabled{opacity:.4;cursor:not-allowed}
.gbp button:disabled:hover{border-color:var(--ui-border,rgba(128,128,128,.28))}
.gbp button:active{transform:translateY(1px)}
.gbp button.held{border-color:var(--ui-accent,#4a9eff);background:rgba(74,158,255,.18)}
.gbp .pad{display:flex;gap:5px;flex-wrap:wrap}
.gbp .pad button{min-width:42px;touch-action:none;font-weight:600}
.gbp input{font:inherit;font-size:12px;flex:1;min-width:0;padding:4px 8px;border-radius:6px;border:1px solid var(--ui-border,rgba(128,128,128,.28));background:transparent;color:var(--ui-text-primary,#ddd)}
.gbp .log{max-height:140px;overflow-y:auto;font-family:var(--font-mono,monospace);font-size:10.5px;line-height:1.5;border-top:1px solid var(--ui-border,rgba(128,128,128,.2));margin-top:6px;padding-top:5px}
.gbp .ln{white-space:pre-wrap;word-break:break-word}
.gbp .k-dev_mode{color:#ffd75e}
.gbp .k-boot{color:#35d07f}
.gbp .k-keys{color:var(--ui-text-tertiary,#999)}
.gbp .hdr{display:flex;align-items:center;gap:7px}
.gbp h1{font-size:13px;margin:0;font-weight:700}
`

// Fallback store for SDK builds without host.state.cwd (degrades to
// "no session signal" instead of crashing the pane).
const NO_ATOM = { get: () => '', subscribe: (fn) => { fn(''); return () => {} } }

function fmtUp(s) {
  s = Math.floor(s || 0)
  return s >= 60 ? Math.floor(s / 60) + 'm' + (s % 60) + 's' : s + 's'
}

function Panel() {
  const [bind, setBind] = useState(null)
  const [bindState, setBindState] = useState('loading')  // loading | bound | unbound | down
  const [projects, setProjects] = useState([])
  const [picking, setPicking] = useState(false)
  const [retryTick, setRetryTick] = useState(0)
  const [st, setSt] = useState(null)
  const [offline, setOffline] = useState(true)
  const [sup, setSup] = useState(null)
  const [procLogs, setProcLogs] = useState([])
  const [logs, setLogs] = useState([])
  const [note, setNote] = useState('ready')
  const [ask, setAsk] = useState('')
  const [held, setHeld] = useState({})
  const busy = useValue(host.state.busy)
  // Workspace cwd of the focused session. host.state.cwd is the PRIMARY
  // view's remembered workspace and can lag tile switches (the app's own
  // status bar reads richer per-session state that the SDK doesn't expose);
  // prefer a focusedCwd atom if a future app build provides one.
  const sessCwd = useValue(host.state.focusedCwd || host.state.cwd || NO_ATOM) || ''
  // Durable id of the focused session — localStorage key for manual bindings
  // (runtime ids don't survive reloads; fall back to the cwd signal).
  const storedSessionId = useValue(host.state.focusedStoredSessionId || NO_ATOM) || ''
  const sessionKey = storedSessionId || sessCwd
  const bindRef = useRef(null)
  bindRef.current = bind
  const logRef = useRef(null)

  const applyBinding = (b) => {
    setBind(b); bindRef.current = b; setBindState('bound'); setPicking(false)
  }

  // --- binding refresh: re-runs on session change (+ retry button); the
  // interval also picks up marker/registration changes. Priority:
  //   1. manual binding persisted for THIS session (localStorage),
  //   2. registry lookup of the session's workspace cwd,
  //   3. manual picker over /projects (the cwd signal is unreliable in
  //      multi-tile windows — that's what the picker is for).
  // A failed refresh never drops an EXISTING binding.
  useEffect(() => {
    let alive = true
    const lsKey = 'godot-agent-kit:bind:' + (sessionKey || '')
    const refresh = async () => {
      let list = null
      try {
        const pr = await fetch(REGISTRY + '/projects', { cache: 'no-store' })
        if (!pr.ok) throw new Error('HTTP ' + pr.status)
        const pd = await pr.json()
        list = pd.projects || []
      } catch (e) {
        if (alive && !bindRef.current) { setBind(null); bindRef.current = null; setBindState('down') }
        return
      }
      if (!alive) return
      setProjects(list)

      let savedPath = null
      try { savedPath = localStorage.getItem(lsKey) } catch (e) { /* private mode */ }
      if (savedPath) {
        const match = list.find(p => p.project_path === savedPath)
        if (match) { applyBinding(match); return }
      }

      if (sessCwd) {
        try {
          const r = await fetch(REGISTRY + '/lookup?cwd=' + encodeURIComponent(sessCwd), { cache: 'no-store' })
          if (r.ok) {
            const d = await r.json()
            if (alive && d && d.found) { applyBinding(d); return }
          }
        } catch (e) { /* fall through to picker */ }
      }

      if (alive && !bindRef.current) {
        setBind(null); bindRef.current = null; setBindState('unbound'); setPicking(false)
      }
    }
    refresh()
    const t = setInterval(refresh, 10000)
    return () => { alive = false; clearInterval(t) }
  }, [sessCwd, sessionKey, retryTick])

  const bindManual = (p) => {
    try { localStorage.setItem('godot-agent-kit:bind:' + (sessionKey || ''), p.project_path) } catch (e) { /* private mode */ }
    applyBinding(p)
    setNote('bound to ' + p.name + ' for this session')
  }

  const bound = bindState === 'bound' && bind != null
  const API = bound && bind.bridge_port ? 'http://127.0.0.1:' + bind.bridge_port : null
  const SUP = bound && bind.supervisor_port ? 'http://127.0.0.1:' + bind.supervisor_port : null
  const projKey = bound ? bind.project_path + ':' + bind.bridge_port + ':' + bind.supervisor_port : ''

  // --- live polling (only while bound; restarts when the binding changes)
  useEffect(() => {
    if (!bound) {
      setSt(null); setOffline(true); setSup(null); setLogs([]); setProcLogs([])
      return () => {}
    }
    let alive = true
    const api = API
    const supUrl = SUP
    const token = bind.supervisor_token || ''
    const poll = async () => {
      if (!api) { setOffline(true); setSt(null); return }
      try {
        const r = await fetch(api + '/state', { cache: 'no-store' })
        const s = await r.json()
        if (alive) { setSt(s); setOffline(false) }
      } catch (e) {
        if (alive) { setOffline(true); setSt(null) }
      }
    }
    const pollLogs = async () => {
      if (!api) { setLogs([]); return }
      try {
        const r = await fetch(api + '/logs?n=40', { cache: 'no-store' })
        const d = await r.json()
        if (alive) setLogs(d.events || [])
      } catch (e) { /* offline */ }
    }
    const pollSup = async () => {
      if (!supUrl) { setSup(null); return }
      try {
        const r = await fetch(supUrl + '/status', { headers: { 'X-Supervisor-Token': token }, cache: 'no-store' })
        const d = await r.json()
        if (alive) setSup(d && d.ok ? d : null)
      } catch (e) {
        if (alive) setSup(null)
      }
    }
    poll()
    pollLogs()
    pollSup()
    const t1 = setInterval(poll, 1500)
    const t2 = setInterval(pollLogs, 2500)
    const t3 = setInterval(pollSup, 3000)
    return () => { alive = false; clearInterval(t1); clearInterval(t2); clearInterval(t3) }
  }, [projKey])

  // --- process logs (godot stdout, via supervisor)
  useEffect(() => {
    if (!bound || !SUP || !bind.supervisor_token) return () => {}
    let alive = true
    const supUrl = SUP
    const token = bind.supervisor_token
    const pull = async () => {
      try {
        const r = await fetch(supUrl + '/logs?n=30', { headers: { 'X-Supervisor-Token': token }, cache: 'no-store' })
        const d = await r.json()
        if (alive && d.ok) setProcLogs(d.lines || [])
      } catch (e) { /* ignore */ }
    }
    pull()
    const t = setInterval(pull, 4000)
    return () => { alive = false; clearInterval(t) }
  }, [projKey])

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logs])

  const supUp = sup != null

  const apiPost = (path, obj) => {
    if (!API) return
    fetch(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj)
    }).catch(() => {})
  }

  const supCall = (path, method) => {
    if (!SUP) return Promise.resolve({ ok: false, error: 'no supervisor binding' })
    return fetch(SUP + path, {
      method: method || 'GET',
      headers: { 'X-Supervisor-Token': bind.supervisor_token || '' }
    }).then(r => r.text().then(t => {
      if (!r.ok) {
        return { ok: false, error: 'HTTP ' + r.status + (r.status === 401 ? ' — token missing or stale?' : '') }
      }
      try { return JSON.parse(t) } catch (e) { return { ok: false, error: 'HTTP ' + r.status + ' (non-JSON body)' } }
    }))
  }

  // Identity tag for agent-mediated fallback prompts: the receiving Hermes
  // session sees WHICH project/pane a request came from.
  const PANE_TAG = (bound ? bind.name : 'Godot Agent Kit') +
    ' | sup ' + (bound && bind.supervisor_port ? ':' + bind.supervisor_port : '—') +
    ' | api ' + (bound && bind.bridge_port ? ':' + bind.bridge_port : '—') +
    (bound ? '' : ' | session workspace: ' + (sessCwd || '(none)'))

  const send = (prompt) => {
    const ok = host.composer.submit(null, prompt)
    setNote(ok ? '→ Hermes: ' + prompt : 'composer unavailable — is a chat tab focused?')
    return ok
  }

  const setKey = (k, v) => setHeld(prev => {
    if (v ? prev[k] : !prev[k]) return prev
    const next = Object.assign({}, prev)
    if (v) next[k] = 1
    else delete next[k]
    apiPost('/input', {
      keys: { w: !!next.w, a: !!next.a, s: !!next.s, d: !!next.d, space: !!next.space, shift: !!next.shift }
    })
    return next
  })

  const keyBtn = (label, k) => jsx('button', {
    disabled: !bound,
    title: bound ? '' : 'Not bound — this session\'s workspace has no kit binding',
    className: held[k] ? 'held' : '',
    onPointerDown: (e) => {
      e.preventDefault()
      try { e.currentTarget.setPointerCapture(e.pointerId) } catch (err) { /* synthetic */ }
      setKey(k, 1)
    },
    onPointerUp: () => setKey(k, 0),
    onPointerCancel: () => setKey(k, 0),
    onLostPointerCapture: () => setKey(k, 0),
    children: label
  })

  const lookBtn = (label, dx, dy, title) => jsx('button', {
    disabled: !bound,
    title: bound ? title : 'Not bound — this session\'s workspace has no kit binding',
    onClick: () => apiPost('/input', { look_dx: dx, look_dy: dy }),
    children: label
  })

  const sendAsk = () => {
    const v = ask.trim()
    if (!v) return
    setAsk('')
    send('panel: [' + PANE_TAG + '] ' + v)
  }

  const sel = st && st.selection && st.selection.path
  const title = bound ? bind.name : 'Godot Agent Kit'
  const statusText = bound
    ? (!offline
        ? (st && st.dev_mode ? 'live · dev mode' : 'live')
        : (sup ? (sup.running ? 'starting…' : 'stopped') : 'bridge offline'))
    : bindState === 'loading' ? 'looking up session…'
    : bindState === 'down' ? 'kit registry offline'
    : 'no kit for this session\'s project'
  const disabledHint = 'Not bound — this session\'s workspace has no kit binding'

  return jsxs('div', {
    className: 'gbp',
    children: [
      // --- status ---
      jsxs('div', {
        className: 'card',
        children: [
          jsxs('div', {
            className: 'hdr',
            children: [
              jsx('span', { className: 'dot ' + (bound && !offline ? (st && st.dev_mode ? 'dev' : 'on') : '') }),
              jsx('h1', { children: title }),
              jsx('span', {
                className: 'muted',
                style: { marginLeft: 'auto' },
                children: statusText
              })
            ]
          }),
          bound ? jsxs('div', {
            className: 'stats',
            style: { marginTop: '6px' },
            children: [
              jsx('span', { children: ['fps ', jsx('b', { children: st ? Math.round(st.fps || 0) : '–' })] }),
              jsx('span', { children: ['up ', jsx('b', { children: st ? fmtUp(st.uptime_s) : '–' })] }),
              jsx('span', { children: ['objects ', jsx('b', { children: st && st.objects ? st.objects.length : '–' })] }),
              (st && st.dev_mode) ? jsx('span', { style: { color: '#ffd75e', fontWeight: 600 }, children: '⚙ DEV' }) : null,
              busy ? jsx('span', { className: 'muted', children: '· Hermes working…' }) : null
            ]
          }) : null,
          bound ? jsx('div', {
            className: 'muted',
            style: { marginTop: '4px' },
            children: sel ? '▸ ' + sel + ((st.selection && st.selection.color) ? '  ' + st.selection.color : '') : '▸ pointing at: —'
          }) : null,
          bound && bind.project_path ? jsx('div', {
            className: 'muted',
            style: { marginTop: '4px', wordBreak: 'break-all' },
            children: bind.project_path
          }) : null,
          bound ? jsx('div', {
            className: 'row',
            style: { marginTop: '6px' },
            children: jsx('button', {
              onClick: () => setPicking(true),
              children: picking ? 'Choosing project…' : 'Bind to a different project…'
            })
          }) : null
        ]
      }),

      // --- registry down: nothing can be looked up until it's back ---
      (bindState === 'down' && !bound) ? jsxs('div', {
        className: 'card',
        children: [
          jsx('div', { className: 'sect', children: '⚠ Kit registry offline' }),
          jsx('div', {
            className: 'muted',
            style: { marginBottom: '6px' },
            children: 'No registry answering at ' + REGISTRY + '. Start it once per boot:  python3 <kit>/registry/registry.py   — the pane binds automatically once it\'s up.'
          }),
          jsx('button', { onClick: () => setRetryTick(t => t + 1), children: 'Retry' })
        ]
      }) : null,

      // --- unbound / picking: manual binding picker over the registered
      // projects (host.state.cwd is the primary view's workspace and lags
      // tile switches, so the picker is the reliable path in multi-tile
      // windows), or the setup prompt when nothing is registered yet ---
      (bindState === 'unbound' || picking) ? jsxs('div', {
        className: 'card',
        children: [
          jsx('div', { className: 'sect', children: bound && picking ? 'Bind to a different project' : '⚠ No kit for this session\'s project' }),
          jsx('div', {
            className: 'muted',
            style: { marginBottom: '6px' },
            children: bound
              ? 'Pick which registered project this session should control (remembered for this session):'
              : projects.length
                ? 'This session is in ' + (sessCwd || '(no workspace)') + ' — no kit binding matches there. Pick a project to bind manually (remembered for this session):'
                : 'This session is in ' + (sessCwd || '(no workspace)') + '. No kit projects are registered on this machine yet — set one up and it will appear here.'
          }),
          projects.length ? jsxs('div', {
            className: 'row',
            children: projects.map(p => jsx('button', {
              key: p.project_path,
              onClick: () => bindManual(p),
              title: p.project_path,
              children: p.name
            }))
          }) : null,
          !projects.length && !bound ? jsx('button', {
            onClick: () => {
              const ok = send('panel: godot-agent-kit setup — this session\'s workspace is ' + (sessCwd || '(unknown — ask the user)') +
                ' and has no kit binding yet (.godot-agent-kit.json missing). Set the kit up there: copy the addon in (godot/agent_api.gd + godot/point_prompt/ -> addons/godot_agent_kit/), ' +
                'wire it via [autoload] in project.godot (exact paths in the kit script headers), ' +
                'give it a supervisor config (supervisor/supervisor.py — it writes the .godot-agent-kit.json marker and registers with the kit registry automatically at startup) and start the supervisor, ' +
                'make sure the kit registry daemon is running (registry/registry.py on :18780), ' +
                'start the game, and verify /state responds. Follow docs/new-project.md in the kit.')
              if (ok) setNote('asked Hermes to set up this session\'s project — watch the chat')
            },
            children: '⚙ Set up kit for this session'
          }) : null,
          bound && picking ? jsx('div', {
            style: { marginTop: '6px' },
            children: jsx('button', { onClick: () => setPicking(false), children: 'Cancel' })
          }) : null
        ]
      }) : null,

      // --- game process (agent-mediated) ---
      jsxs('div', {
        className: 'card',
        children: [
          jsx('div', { className: 'sect', children: 'Game process · supervisor (direct)' + (sup && sup.name ? ' · ' + sup.name : '') }),
          jsxs('div', {
            className: 'row',
            children: [
              jsx('button', {
                disabled: !bound || !SUP,
                title: bound ? (SUP ? '' : 'no supervisor port in the binding') : disabledHint,
                onClick: () => supCall('/start', 'POST')
                  .then(d => setNote(d.ok ? '▶ started (pid ' + d.pid + ')' : '✗ ' + (d.error || 'start failed')))
                  .catch(() => { if (send('panel: [' + PANE_TAG + '] start the game')) setNote('supervisor unreachable — asked Hermes to start the game') }),
                children: '▶ Start'
              }),
              jsx('button', {
                disabled: !bound || !SUP,
                title: bound ? '' : disabledHint,
                onClick: () => supCall('/stop', 'POST')
                  .then(d => setNote(d.ok ? '■ stopped' : '✗ ' + (d.error || 'stop failed')))
                  .catch(() => { if (send('panel: [' + PANE_TAG + '] stop the game')) setNote('supervisor unreachable — asked Hermes to stop the game') }),
                children: '■ Stop'
              }),
              jsx('button', {
                disabled: !bound || !SUP,
                title: bound ? '' : disabledHint,
                onClick: () => supCall('/restart', 'POST')
                  .then(d => setNote(d.ok ? '⟳ restarted (pid ' + ((d.start || {}).pid) + ')' : '✗ restart failed'))
                  .catch(() => { if (send('panel: [' + PANE_TAG + '] restart the game')) setNote('supervisor unreachable — asked Hermes to restart the game') }),
                children: '⟳ Restart'
              }),
              jsx('button', {
                disabled: !bound || !SUP,
                title: bound ? '' : disabledHint,
                onClick: () => supCall('/logs?n=40')
                  .then(d => { setProcLogs(d.lines || []); setNote('📜 ' + (d.lines || []).length + ' log lines') })
                  .catch(() => { if (send('panel: [' + PANE_TAG + '] show the game\'s process logs')) setNote('supervisor unreachable — asked Hermes for the process logs') }),
                children: '📜 Logs'
              })
            ]
          })
        ]
      }),

      // --- dev mode ---
      jsxs('div', {
        className: 'card',
        children: [
          jsx('div', { className: 'sect', children: 'Developer mode' }),
          jsxs('div', {
            className: 'row',
            children: [
              jsx('button', {
                disabled: !bound,
                title: bound ? '' : disabledHint,
                onClick: () => {
                  if (offline || !API) send('panel: [' + PANE_TAG + '] toggle dev mode')
                  else apiPost('/input', { toggle_dev: true })
                },
                children: '⚙ Toggle dev mode'
              })
            ]
          })
        ]
      }),

      // --- movement pad (direct; set SHOW_PAD=false for non-WASD games) ---
      SHOW_PAD ? jsxs('div', {
        className: 'card',
        children: [
          jsx('div', {
            className: 'sect',
            children: ['Remote movement', offline ? jsx('span', { className: 'muted', children: ' (game offline)' }) : null]
          }),
          jsxs('div', {
            className: 'pad',
            children: [keyBtn('W', 'w'), keyBtn('A', 'a'), keyBtn('s', 's'), keyBtn('D', 'd'), keyBtn('JUMP', 'space'), keyBtn('RUN', 'shift')]
          }),
          jsxs('div', {
            className: 'pad',
            style: { marginTop: '5px' },
            children: [lookBtn('⟲', -150, 0, 'turn left'), lookBtn('⟳', 150, 0, 'turn right'), lookBtn('⤒', 0, -100, 'look up'), lookBtn('⤓', 0, 100, 'look down')]
          })
        ]
      }) : null,

      // --- tell the agent ---
      jsxs('div', {
        className: 'card',
        children: [
          jsx('div', { className: 'sect', children: 'Tell the agent' }),
          jsxs('div', {
            className: 'row',
            children: [
              jsx('input', {
                value: ask,
                placeholder: "e.g. add a purple tower where I'm pointing",
                onChange: (e) => setAsk(e.target.value),
                onKeyDown: (e) => { if (e.key === 'Enter') sendAsk() }
              }),
              jsx('button', { onClick: sendAsk, children: 'Send' })
            ]
          }),
          jsx('div', { className: 'muted', style: { marginTop: '5px' }, children: note })
        ]
      }),

      // --- process log (godot stdout, via supervisor) ---
      jsxs('div', {
        className: 'card',
        children: [
          jsx('div', { className: 'sect', children: 'Process log · godot stdout' }),
          jsx('div', {
            className: 'log',
            style: { maxHeight: '110px' },
            children: procLogs.length
              ? procLogs.map((l, i) => jsx('div', { key: i, className: 'ln', children: l }))
              : jsx('span', { className: 'muted', children: bound ? (supUp ? '(empty)' : 'supervisor offline — 📜 Logs falls back to chat') : '(not bound)' })
          })
        ]
      }),

      // --- event log ---
      jsxs('div', {
        className: 'card',
        style: { flex: '1 1 auto', minHeight: '80px', display: 'flex', flexDirection: 'column' },
        children: [
          jsx('div', { className: 'sect', children: 'Game event log · live from /logs' }),
          jsx('div', {
            className: 'log',
            ref: logRef,
            children: logs.map(ev => {
              const det = ev.detail && Object.keys(ev.detail).length ? '  ' + JSON.stringify(ev.detail) : ''
              return jsx('div', {
                key: ev.id,
                className: 'ln k-' + ev.kind,
                children: (ev.up_s != null ? ev.up_s.toFixed(1) + 's  ' : '') + ev.kind + det
              })
            })
          })
        ]
      })
    ]
  })
}

export default {
  id: ID,
  name: 'Godot Agent Kit',
  description: 'Auto-binding control pane for live-controlled Godot games (godot-agent-kit): follows the session\'s project — stats, process control, movement, dev mode, logs.',
  defaultEnabled: true,
  register(ctx) {
    const style = document.createElement('style')
    style.textContent = CSS
    document.head.append(style)
    ctx.onDispose(() => style.remove())
    ctx.register({
      id: 'kit-pane',
      area: 'panes',
      title: 'Godot Agent Kit',
      order: 100,
      data: {
        placement: 'right',
        collapsible: true,
        width: '300px',
        minWidth: '240px',
        maxWidth: '440px'
      },
      render: () => jsx(Panel, {})
    })
  }
}