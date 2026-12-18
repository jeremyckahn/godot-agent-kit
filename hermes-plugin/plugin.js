/**
 * godot-agent-kit — control pane for a live-controlled Godot game.
 *
 * Install: copy to ~/.hermes/desktop-plugins/<id>/plugin.js (the folder name
 * must match the ID constant below), paste your supervisor token into SUP_AUTH,
 * tune API/SUP ports + PANE_TITLE. Full steps: kit docs/new-project.md.
 *
 * Channels:
 *  - DIRECT game API (http://127.0.0.1:18765): live state/logs polling, movement
 *    pad, dev toggle (game sends CORS *).
 *  - DIRECT supervisor (http://127.0.0.1:18766, tools/supervisor.py): process
 *    start/stop/restart + stdout logs. SUP_AUTH must match the project's
 *    .supervisor-token (regenerate = sync both files).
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

const ID = 'godot-agent'  // must match the plugin folder name
const API = 'http://127.0.0.1:18765'  // game bridge (agent_api.gd @export port)
const SUP = 'http://127.0.0.1:18766'  // supervisor (config "port")
const SUP_AUTH = 'PASTE_TOKEN_HERE'  // contents of the supervisor's .supervisor-token
const PANE_TITLE = 'Agent Control'
const SHOW_PAD = true  // false for games without a WASD player
const PROJECT_PATH = ''  // absolute path of the Godot project this pane
                         // controls (set at setup). Session check: when the
                         // focused chat's workspace is a DIFFERENT project,
                         // direct controls disable themselves — panes are
                         // app-global, and a pane opened in the wrong session
                         // must never silently drive the wrong game. '' = off.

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
  const [st, setSt] = useState(null)
  const [offline, setOffline] = useState(true)
  const [sup, setSup] = useState(null)
  const [procLogs, setProcLogs] = useState([])
  const [logs, setLogs] = useState([])
  const [note, setNote] = useState('ready')
  const [ask, setAsk] = useState('')
  const [held, setHeld] = useState({})
  const busy = useValue(host.state.busy)
  // Workspace cwd of the focused session ('' = detached/unknown) — how a
  // pane knows WHICH Hermes project it is being viewed in.
  const sessCwd = useValue(host.state.cwd || NO_ATOM) || ''
  const borrowedRef = useRef(false)
  const logRef = useRef(null)

  useEffect(() => {
    let alive = true
    const poll = async () => {
      if (borrowedRef.current) { setSt(null); setOffline(true); return }
      try {
        const r = await fetch(API + '/state', { cache: 'no-store' })
        const s = await r.json()
        if (alive) { setSt(s); setOffline(false) }
      } catch (e) {
        if (alive) { setOffline(true); setSt(null) }
      }
    }
    const pollLogs = async () => {
      if (borrowedRef.current) { setLogs([]); return }
      try {
        const r = await fetch(API + '/logs?n=40', { cache: 'no-store' })
        const d = await r.json()
        if (alive) setLogs(d.events || [])
      } catch (e) { /* offline */ }
    }
    const pollSup = async () => {
      if (borrowedRef.current) { setSup(null); return }
      try {
        const r = await fetch(SUP + '/status', { headers: { 'X-Supervisor-Token': SUP_AUTH }, cache: 'no-store' })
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
  }, [])

  useEffect(() => {
    const el = logRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [logs])

  const supUp = sup != null

  // Session awareness: borrowed = this session's workspace is a different
  // project than the one this pane controls. Empty signals (no PROJECT_PATH,
  // detached session) mean "no check" — behave normally.
  const borrowed = (() => {
    if (!PROJECT_PATH || !sessCwd) return false
    const norm = (p) => p.replace(/\/+$/, '')
    const a = norm(sessCwd), b = norm(PROJECT_PATH)
    return a !== b && !a.startsWith(b + '/') && !b.startsWith(a + '/')
  })()
  borrowedRef.current = borrowed

  useEffect(() => {
    if (!supUp) return
    let alive = true
    const pull = async () => {
      try {
        const r = await fetch(SUP + '/logs?n=30', { headers: { 'X-Supervisor-Token': SUP_AUTH }, cache: 'no-store' })
        const d = await r.json()
        if (alive && d.ok) setProcLogs(d.lines || [])
      } catch (e) { /* ignore */ }
    }
    pull()
    const t = setInterval(pull, 4000)
    return () => { alive = false; clearInterval(t) }
  }, [supUp])

  const apiPost = (path, obj) =>
    fetch(API + path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj)
    }).catch(() => {})

  const supCall = (path, method) =>
    fetch(SUP + path, {
      method: method || 'GET',
      headers: { 'X-Supervisor-Token': SUP_AUTH }
    }).then(r => r.text().then(t => {
      if (!r.ok) {
        return { ok: false, error: 'HTTP ' + r.status + (r.status === 401 ? ' — SUP_AUTH token mismatch?' : '') }
      }
      try { return JSON.parse(t) } catch (e) { return { ok: false, error: 'HTTP ' + r.status + ' (non-JSON body)' } }
    }))

  // Identity tag for agent-mediated fallback prompts: the receiving Hermes
  // session sees WHICH pane/project a request came from (panes are
  // app-global — without this, "panel: start the game" is ambiguous and
  // can act on the wrong project's supervisor).
  const PANE_TAG = (typeof PANE_TITLE !== 'undefined' ? PANE_TITLE : ID) +
    ' | sup ' + SUP.replace(/^http:\/\/127\.0\.0\.1:/, ':') +
    ' | api ' + API.replace(/^http:\/\/127\.0\.0\.1:/, ':')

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
    disabled: borrowed,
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
    disabled: borrowed,
    title,
    onClick: () => apiPost('/input', { look_dx: dx, look_dy: dy }),
    children: label
  })

  const sendAsk = () => {
    const v = ask.trim()
    if (!v) return
    setAsk('')
    const tag = borrowed ? PANE_TAG + ' | session workspace: ' + sessCwd : PANE_TAG
    send('panel: [' + tag + '] ' + v)
  }

  const sel = st && st.selection && st.selection.path

  return jsxs('div', {
    className: 'gbp',
    children: [
      // --- borrowed-session banner ---
      borrowed ? jsxs('div', {
        className: 'card',
        style: { borderColor: 'rgba(255,180,60,.5)' },
        children: [
          jsx('div', { className: 'sect', children: '⚠ Different project session' }),
          jsxs('div', {
            children: [
              'This pane controls ', jsx('b', { children: PROJECT_PATH }), '. This session is in ',
              jsx('b', { children: sessCwd }),
              '. Direct controls are disabled; the box below is tagged for this session\'s project.'
            ]
          })
        ]
      }) : null,

      // --- status ---
      jsxs('div', {
        className: 'card',
        children: [
          jsxs('div', {
            className: 'hdr',
            children: [
              jsx('span', { className: 'dot ' + (offline ? '' : (st && st.dev_mode ? 'dev' : 'on')) }),
              jsx('h1', { children: PANE_TITLE }),
              jsx('span', {
                className: 'muted',
                style: { marginLeft: 'auto' },
                children: borrowed
                  ? 'other project — direct controls off'
                  : !offline
                    ? (st && st.dev_mode ? 'live · dev mode' : 'live')
                    : (sup ? (sup.running ? 'starting…' : 'stopped') : 'offline — no supervisor')
              })
            ]
          }),
          jsxs('div', {
            className: 'stats',
            style: { marginTop: '6px' },
            children: [
              jsx('span', { children: ['fps ', jsx('b', { children: st ? Math.round(st.fps || 0) : '–' })] }),
              jsx('span', { children: ['up ', jsx('b', { children: st ? fmtUp(st.uptime_s) : '–' })] }),
              jsx('span', { children: ['objects ', jsx('b', { children: st && st.objects ? st.objects.length : '–' })] }),
              (st && st.dev_mode) ? jsx('span', { style: { color: '#ffd75e', fontWeight: 600 }, children: '⚙ DEV' }) : null,
              busy ? jsx('span', { className: 'muted', children: '· Hermes working…' }) : null
            ]
          }),
          jsx('div', {
            className: 'muted',
            style: { marginTop: '4px' },
            children: sel ? '▸ ' + sel + ((st.selection && st.selection.color) ? '  ' + st.selection.color : '') : '▸ pointing at: —'
          })
        ]
      }),

      // --- borrowed session: offer to set the kit up for THIS session's
      // project — the prompt carries the workspace path, so the agent knows
      // exactly which project to wire (no guessing, no wrong-project risk).
      // The pane can't know whether the workspace already HAS the kit (no
      // filesystem access), so the wording offers setup without claiming its
      // absence, and the prompt checks first. ---
      borrowed ? jsxs('div', {
        className: 'card',
        children: [
          jsx('div', { className: 'sect', children: '⚠ Kit setup for this session\'s project' }),
          jsx('div', {
            className: 'muted',
            style: { marginBottom: '6px' },
            children: 'This session is in ' + sessCwd + ', not the project this pane targets. If the kit isn\'t wired here yet, set it up — or open the pane that targets ' + PROJECT_PATH + '.'
          }),
          jsx('button', {
            onClick: () => {
              const ok = send('panel: godot-agent-kit setup — this session\'s workspace is ' + sessCwd +
                ' (a different project than the pane targets, ' + PROJECT_PATH + '). FIRST check whether the kit is already wired there (addons/godot_agent_kit/ + an [autoload] section in project.godot): if it is, verify the supervisor/pane/bridge are healthy and report — don\'t redo it. Otherwise set it up: copy the kit addon in (godot/agent_api.gd + godot/point_prompt/ -> addons/godot_agent_kit/), ' +
                'wire it via [autoload] in project.godot (AgentAPI + PointPrompt lines — exact paths in the kit script headers), ' +
                'create + start the project supervisor, install a pane for it (kit hermes-plugin/plugin.js template, with ID/API/SUP/SUP_AUTH/PANE_TITLE/PROJECT_PATH set), ' +
                'start the game, and verify /state responds. Follow docs/new-project.md in the kit.')
              if (ok) setNote('asked Hermes to set up this session\'s project — watch the chat')
            },
            children: '⚙ Set up kit for this session'
          })
        ]
      }) : null,

      // --- setup (bridge unreachable AND no supervisor: the project itself
      // isn't wired up. If the supervisor is up, the game is just stopped —
      // the process card below handles that, no setup needed.) ---
      (!borrowed && offline && !supUp) ? jsxs('div', {
        className: 'card',
        children: [
          jsx('div', { className: 'sect', children: '⚠ No bridge at ' + API }),
          jsxs('div', {
            className: 'row',
            children: [
              jsx('button', {
                onClick: () => {
                  const ok = send('panel: godot-agent-kit setup — the bridge is not responding at ' + API +
                    '. Set up the kit for the Godot project in this workspace (ask the user for the project path if you cannot find one): ' +
                    'copy the kit addon in (godot/agent_api.gd + godot/point_prompt/ -> addons/godot_agent_kit/), ' +
                    'wire it via [autoload] in project.godot (AgentAPI + PointPrompt lines — exact paths in the kit script headers), ' +
                    'create + start the project supervisor, align this pane\'s constants (ID/API/SUP/SUP_AUTH/PANE_TITLE), ' +
                    'start the game, and verify /state responds. Follow docs/new-project.md in the kit.')
                  if (ok) setNote('asked Hermes to set the project up — watch the chat')
                },
                children: '⚙ Set up with Hermes'
              }),
              jsx('span', { className: 'muted', children: supUp ? '' : '· supervisor offline too' })
            ]
          })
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
                disabled: borrowed,
                title: borrowed ? 'Direct controls are off — this session is in a different project than this pane targets' : '',
                onClick: () => supCall('/start', 'POST')
                  .then(d => setNote(d.ok ? '▶ started (pid ' + d.pid + ')' : '✗ ' + (d.error || 'start failed')))
                  .catch(() => { if (send('panel: [' + PANE_TAG + '] start the game')) setNote('supervisor unreachable — asked Hermes to start the game') }),
                children: '▶ Start'
              }),
              jsx('button', {
                disabled: borrowed,
                title: borrowed ? 'Direct controls are off — this session is in a different project than this pane targets' : '',
                onClick: () => supCall('/stop', 'POST')
                  .then(d => setNote(d.ok ? '■ stopped' : '✗ ' + (d.error || 'stop failed')))
                  .catch(() => { if (send('panel: [' + PANE_TAG + '] stop the game')) setNote('supervisor unreachable — asked Hermes to stop the game') }),
                children: '■ Stop'
              }),
              jsx('button', {
                disabled: borrowed,
                title: borrowed ? 'Direct controls are off — this session is in a different project than this pane targets' : '',
                onClick: () => supCall('/restart', 'POST')
                  .then(d => setNote(d.ok ? '⟳ restarted (pid ' + ((d.start || {}).pid) + ')' : '✗ restart failed'))
                  .catch(() => { if (send('panel: [' + PANE_TAG + '] restart the game')) setNote('supervisor unreachable — asked Hermes to restart the game') }),
                children: '⟳ Restart'
              }),
              jsx('button', {
                disabled: borrowed,
                title: borrowed ? 'Direct controls are off — this session is in a different project than this pane targets' : '',
                onClick: () => supCall('/logs?n=40')
                  .then(d => { setProcLogs(d.lines || []); setNote('📜 ' + (d.lines || []).length + ' log lines') })
                  .catch(() => { if (send("panel: [" + PANE_TAG + "] show the game's process logs")) setNote('supervisor unreachable — asked Hermes for the process logs') }),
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
                disabled: borrowed,
                title: borrowed ? 'Direct controls are off — this session is in a different project than this pane targets' : '',
                onClick: () => {
                  if (offline) send('panel: [' + PANE_TAG + '] toggle dev mode')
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
              : jsx('span', { className: 'muted', children: supUp ? '(empty)' : 'supervisor offline — 📜 Logs falls back to chat' })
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
  name: PANE_TITLE,
  description: 'Control pane for a live-controlled Godot game (godot-agent-kit): stats, process control, movement, dev mode, logs.',
  defaultEnabled: true,
  register(ctx) {
    const style = document.createElement('style')
    style.textContent = CSS
    document.head.append(style)
    ctx.onDispose(() => style.remove())
    ctx.register({
      id: 'agent-control-pane',
      area: 'panes',
      title: PANE_TITLE,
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