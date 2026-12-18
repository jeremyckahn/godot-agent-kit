# godot-agent-kit

Let an AI agent (or any local controller) **live-control a running Godot game**:
inspect its state, point at objects, build/modify the scene while it runs, drive
the player, watch stdout — without restarting anything.

Extracted from a working "Hermes as game IDE" setup (Dec 2026, Godot 4.8). The
game content lives in a separate project; this repo is only the reusable
tooling. Nothing here is tied to any particular game.

## Architecture

Three components, all localhost-only:

```mermaid
flowchart LR
    subgraph machine["your machine — all localhost"]
        subgraph surfaces["control surfaces"]
            pane["Hermes pane<br/>(desktop plugin)"]
            web["web/panel.html<br/>(browser fallback)"]
            curl["plain curl<br/>(any HTTP client)"]
        end

        sup["supervisor.py<br/>:18766 · token-gated<br/>start / stop / restart<br/>status / stdout logs"]

        subgraph game["the game"]
            subgraph proc["Godot process"]
                bridge["agent_api.gd bridge<br/>:18765<br/>state / command / input / logs"]
            end
        end
    end

    pane -->|direct| sup
    web -.->|via agent chat| sup
    curl -->|direct| sup
    pane -->|poll + input| bridge
    web -->|readouts| bridge
    curl -->|direct| bridge
    sup ==>|launches / owns| proc
```

- **`godot/agent_api.gd`** — in-game HTTP bridge (a `Node` you attach to any
  scene — or register as an **autoload** for zero scene edits; group-based
  discovery with `point_prompt/`). Serves `GET /state`, `POST /command`, `POST /input`, `GET /logs` on
  `127.0.0.1:18765`. Built on `TCPServer` because Godot 4.8 removed
  `HTTPServer`. Config-driven via `@export` (port, player path, spawn
  container, deletion guards). **Project persistence:** successful mutations
  rewrite the project's scene file in place (`PackedScene.pack` +
  `ResourceSaver.save`), so agent changes are real project edits that survive
  restarts — undo via your VCS. `GET /persist` reports status.
- **`godot/point_prompt/`** — the drop-in *point-and-prompt* experience for any
  project, with or without a player: aim raycast (screen-center FPS-style or
  mouse point-and-click), high-contrast crosshair with targeted state, a
  dev-mode-only pulsing highlight volume (separate node — never touches object
  materials, so `/state` colors stay true), and a 2×-scaled dev HUD. See
  [docs/new-project.md](docs/new-project.md).
- **`supervisor/supervisor.py`** — resident daemon that owns the game *process*:
  `POST /start|/stop|/restart`, `GET /status`, `GET /logs?n=` (tails the child's
  stdout) on `127.0.0.1:18766`, token-authenticated. App-agnostic: any command
  in its JSON config. Survives agent-session restarts.
- **`hermes-plugin/plugin.js`** — a Hermes desktop-app pane with live stats,
  process buttons, movement pad, event + process logs, and a "tell the agent"
  box. **Auto-binding:** one pane serves all projects — it looks up the
  focused session's workspace in the registry and binds to that project's
  marker (no per-project constants, no token pasting).
- **`registry/registry.py`** — tiny fixed-port (:18780) localhost service
  mapping session workspaces to project bindings: each project's supervisor
  writes `.godot-agent-kit.json` at startup; the registry serves
  `GET /lookup?cwd=…` (marker + supervisor token, origin-gated so drive-by
  pages can't mint tokens). Run it once per boot.
- **`web/panel.html`** is the same idea for any browser (chat-bridge
  buttons; no Hermes required for the readouts).

Full protocol spec + extension points: [docs/architecture.md](docs/architecture.md).

## Quickstart (example project)

```sh
cd godot/
godot --path . &                        # windowed; bridge on :18799
# or headless for pure API work:
godot --headless --path . &

curl -s http://127.0.0.1:18799/state | python3 -m json.tool
curl -s -X POST http://127.0.0.1:18799/command \
  -d '{"action":"add","kind":"box","name":"Tower","position":[2,1,-3],"color":"#8844ff","scale":[1,3,1]}'
curl -s -X POST http://127.0.0.1:18799/command -d '{"action":"list"}'
curl -s "http://127.0.0.1:18799/logs?n=10"
```

The example project (`godot/`) is a runnable Godot project with the bridge
attached — it doubles as the integration reference and the test bed.

## Wire it into your own game

See [docs/new-project.md](docs/new-project.md) — three steps: copy the bridge
script, attach a `Node` under your scene root, tune the `@export` settings.
For the full point-and-prompt experience (aim + crosshair + highlight + HUD)
without writing any player code, copy `godot/point_prompt/` and point
`player_path` at it. Optional: supervisor config for process control, Hermes
pane / web panel for a control surface.

## Security model

- Both HTTP services bind **127.0.0.1 only** — never reachable off-machine.
- The supervisor requires an `X-Supervisor-Token` header (random, stored
  `0600`, gitignored) on every request, so drive-by web pages cannot reach the
  process-control port. The game bridge has no auth by design (its commands can
  modify a running game, not your machine) — keep it localhost, and note its
  CORS `*` header exists so browser panels can read state.
- Deletion through the bridge is guarded: only node paths under configured
  prefixes (default `Props/`, `Created/`) can be deleted.

## Layout

```
godot/            agent_api.gd (the bridge), point_prompt/ (point-and-prompt
                  experience), auto_shot.gd (visual-test scaffolding),
                  + minimal example project wiring it all
supervisor/       supervisor.py (config-driven process daemon) + example config
registry/         registry.py (session-workspace -> project-binding lookup)
hermes-plugin/    plugin.js — Hermes desktop pane (auto-binding; one for all projects)
web/              panel.html — browser control surface (chat-bridge variant)
docs/             architecture.md (protocol spec), new-project.md (integration)
```

## Status & notes

- Tested on Godot **4.8** (official Linux binary; the `HTTPServer` removal is
  why the bridge hand-rolls HTTP on `TCPServer`).
- The Hermes pane needs the Hermes desktop app's plugin system
  (`~/.hermes/desktop-plugins/<id>/plugin.js`; folder name must match the
  plugin `id`).
- MIT licensed — see [LICENSE](LICENSE).