# Architecture & protocol

## Components

### 1. In-game bridge (`godot/agent_api.gd`)

A single `Node` script — attached under your scene root, or (recommended)
registered as a Godot **autoload** for zero scene edits. An autoloaded
bridge resolves the scene root lazily (autoloads `_ready` before the main
scene exists) and discovers a `PointPrompt` via the `point_prompt` group —
and PointPrompt finds it via `godot_agent_api` — so autoload setups need no
path wiring at all. Implements a tiny
HTTP/1.1 responder over `TCPServer` (Godot 4.8 removed `HTTPServer`), polled
from `_process` — main-thread, non-blocking, one request/response per client,
`Connection: close`. Binds `127.0.0.1:<port>` (default 18765).

#### `GET /state`

```json
{
  "ok": true,
  "dev_mode": false,
  "fps": 117.0,
  "uptime_s": 42,
  "player": {"path": "Player", "position": [0.0, 0.0, 6.0], "yaw_deg": 0.0},
  "selection": {"path": "Props/RedBox", "type": "StaticBody3D",
                 "position": [3.0, 0.5, -2.0], "scale": [1, 1, 1], "color": "#d8332d"},
  "objects": [ …same shape as selection, for every child of state_object_roots… ]
}
```

`player`/`selection` appear only when your player node exists and implements
`selection_info()`; `objects` lists children of the configured roots
(default siblings `Props` and `Created`). Node paths are relative to the scene
root (the bridge's parent).

#### `POST /command`

| action | extra fields | effect |
|---|---|---|
| `add` | `kind` box\|sphere\|cylinder, `name`?, `position`?, `color`?, `scale`? | spawns a `StaticBody3D` (mesh + collision + material) in the spawn container (auto-created if missing) |
| `delete` | `path` | removes the node — **only** if its path starts with one of `deletable_prefixes` |
| `move` | `path`, `position` | sets `global_position` |
| `rotate` | `path`, `y_deg` | sets Y rotation |
| `scale` | `path`, `scale` | sets scale |
| `color` | `path`, `color` (#rrggbb) | sets/creates the mesh's `material_override` albedo |
| `list` | — | same as `objects` in `/state` |

Responses: `{"ok": true, …}` or `{"ok": false, "error": "…"}`. Every command is
recorded in the event log.

**Adding your own actions:** extend `_execute()`'s match in `agent_api.gd`
(e.g. `spawn_prefab`, `set_physics`, `teleport`). Keep the
`{"ok": bool, "error": str}` contract and call `log_event()` — the pane and
event log pick new actions up automatically.

#### `POST /input`

```json
{"keys": {"w": true, "a": false, "s": false, "d": false, "space": false, "shift": false}}
{"look_dx": 120, "look_dy": -30}
{"toggle_dev": true}
```

Keys are stored in `remote_keys` (poll it from your player's physics step to
move remotely). `look_dx/dy` and `toggle_dev` are forwarded to the player node
if it implements `apply_look(dx, dy)` / `toggle_dev()`. `toggle_dev` is a
**toggle**, not a setter — sending `false` is a no-op.

#### `GET /logs?n=60`

In-game event ring buffer (200 entries): `boot`, `command`, `dev_mode`, `keys`,
`persist_save` events with `up_s` (seconds since bridge start) timestamps. Add
your own with `log_event(kind, detail)` — e.g. from save/load, level changes,
errors.

#### `GET /persist`

```json
{"ok": true, "enabled": true,
 "scene_file": "/abs/path/to/project/scenes/main.tscn",
 "saves": 19, "last_error": "",
 "note": "successful mutations rewrite the project scene file in place"}
```

**Project persistence:** every successful mutation command
(`add`/`delete`/`move`/`rotate`/`scale`/`color`) rewrites the project's main
scene file in place, so agent changes are *real project edits* — open the
scene in the Godot editor and they're there. Mechanism: assign `owner` to all
descendants (`PackedScene.pack()` skips owner-less nodes — the editor does the
same when saving; runtime `add_child` leaves owner null), then
`PackedScene.pack(current_scene)` + `ResourceSaver.save()` to
`application/run/main_scene`. Caveats:

- **Undo = your VCS** (or the editor). Saves overwrite the scene file; there
  is no built-in history.
- Runtime-only visuals (crosshair, HUD, highlight volumes) must be parented
  under the **root Window** (`get_tree().root`), never under the scene, or
  they leak into saved files. When adding them from `_ready`, use
  `add_child.call_deferred` — the root is "busy setting up children" during
  scene setup and a direct `add_child` fails with an error. `point_prompt/`
  already follows both rules.
- `res://` must be writable (true when running from source; exported builds
  are read-only → saves fail into `last_error` with a warning, game keeps
  running).
- The scene file is rewritten in Godot's canonical format (sub-resource ids
  regenerated) — expect whole-file diffs in version control.
- `persist_enabled = false` opts out.

### 2. Supervisor (`supervisor/supervisor.py`)

Python 3 stdlib only. Owns one child process (detached, `start_new_session`),
serves token-gated JSON on `127.0.0.1:<port>`:

| endpoint | effect |
|---|---|
| `GET /status` | `{ok, running, pid, uptime_s}` |
| `POST /start` | launch child (idempotent; refuses if `health_port` busy) |
| `POST /stop` | SIGTERM → SIGKILL after `kill_grace_s` |
| `POST /restart` | stop + start |
| `GET /logs?n=` | last n lines of the child's stdout/stderr log |
| `GET /health` | `{ok: "supervisor", pid}` |

Auth: `X-Supervisor-Token: *** from `token_file` (random 32-hex, created
`0600` on first run, gitignored). Constant-time compare.

Config is plain JSON (`supervisor.example.json`): `name`, `command[]`, `cwd`,
`port`, `log_file`, `token_file`, `health_port` (optional busy-check),
`env_set`/`env_unset` (env overrides for the child), `kill_grace_s`.

**Godot-specific gotcha it defends against:** Godot silently falls back to the
live Wayland session when its X display is unreachable and `WAYLAND_DISPLAY` is
inherited — a game window can pop onto the user's real desktop. The config's
`env_unset: ["WAYLAND_DISPLAY", "XDG_SESSION_TYPE"]` + `env_set: {"DISPLAY": …}`
makes that impossible; `health_port` prevents double-instance port fights.

### 3. Control surfaces

- **Hermes pane** (`hermes-plugin/plugin.js`): React plugin for the Hermes
  desktop app. Polls bridge `/state` + `/logs` and supervisor `/status` +
  `/logs`; buttons call the supervisor directly (chat-bridge fallback when the
  supervisor is unreachable); free-text box sends `panel: …` prompts to the
  agent via `host.composer.submit`. Config constants at the top of the file
  (`API`, `SUP`, `SUP_AUTH`, `PANE_TITLE`, `SHOW_PAD`, `ID`).
- **Web panel** (`web/panel.html`): same readouts for any browser; process
  buttons route through the agent chat (Hermes `::preview` widget context) —
  use the plugin pane or curl for supervisor-direct control.
- **curl / any HTTP client**: everything above is plain localhost HTTP.

## Non-Godot adaptation

The pattern transfers to any app: expose a localhost JSON API for
*state / commands / input / events* inside the app (or out-of-process), and the
supervisor + a control surface work unchanged. The bridge's command vocabulary
(scene-node CRUD) is the Godot-specific part; swap `_execute()` for your
domain's verbs.