# Wiring the kit into a new Godot project

## Fastest path: autoload (zero scene edits)

1. Copy `godot/agent_api.gd` + `godot/point_prompt/` into your project as
   `addons/godot_agent_kit/`.
2. `project.godot` → add:

   ```ini
   [autoload]

   AgentAPI="*res://addons/godot_agent_kit/agent_api.gd"
   PointPrompt="*res://addons/godot_agent_kit/point_prompt/point_prompt.gd"
   ```

3. Run the game. That's it — the bridge binds `:18765`, PointPrompt provides
   selection / dev mode / HUD / highlight, and the two discover each other
   via node groups (`godot_agent_api` / `point_prompt`), so there is nothing
   to wire. Autoloads `_ready` before the main scene exists; the bridge
   resolves the scene root lazily and everything works once the scene loads.
   PointPrompt's `@export`s stay at defaults in this mode (autoload entries
   can't carry property overrides) — for custom ports, aim modes, or colors,
   use the in-scene placement below.

### One-prompt setup (agent checklist)

When a user says "set up godot-agent-kit for \<project\>" — or clicks the
pane's **⚙ Set up with Hermes** button (shown when the bridge is offline) —
do all of this in one go:

1. Find the project (ask if ambiguous; `project.godot` marks it).
2. Copy the addon in + add the `[autoload]` lines above — or do the in-scene
   wiring below when the user wants custom exports.
3. Supervisor: copy `supervisor/` in, write `supervisor.json` (`command` =
   godot binary + `--path <proj>`, `port`, `health_port` = bridge port,
   `log_file`, `env_set DISPLAY` / `env_unset WAYLAND_DISPLAY,XDG_SESSION_TYPE`,
   `token_file`), start it as a persistent background daemon. At startup the
   supervisor writes `.godot-agent-kit.json` to the project root (the
   auto-binding marker — name, ports, token-file reference; gitignore it).
   Add `.godot-agent-kit.json` to the project's `.gitignore`.
4. Pane: ONE dynamic pane serves all projects — ensure
   `~/.hermes/desktop-plugins/godot-agent-kit/plugin.js` exists (copy
   `hermes-plugin/plugin.js`; `ID` must match the folder name). It has no
   per-project constants: it looks up the focused session's workspace in the
   kit registry and binds to that project's marker automatically.
5. Registry: ensure the kit registry daemon is running —
   `python3 registry/registry.py` (fixed port 18780, once per boot). Without
   it the pane can't look anything up ("Kit registry offline" card).
6. Start the game (supervisor `/start`), verify `GET :<bridge-port>/state`
   responds with the project's objects, and report.

## 1. The bridge (required)

1. Copy `godot/agent_api.gd` into your project, e.g. `scripts/agent_api.gd`.
2. In your main scene, add a plain **`Node`** directly under the scene **root**
   (node paths in the API are relative to the root = the bridge's parent) and
   attach the script.
3. Tune the `@export` settings in the inspector:

   | export | default | meaning |
   |---|---|---|
   | `port` | `18765` | bridge port (127.0.0.1 only) |
   | `player_path` | `../Player` | node path to your player (sibling of the bridge) |
   | `spawn_container` | `Created` | sibling container for agent-spawned objects |
   | `auto_create_container` | `true` | create the container at boot if missing |
   | `deletable_prefixes` | `Props/`, `Created/` | path prefixes `delete` may touch |
   | `state_object_roots` | `Props`, `Created` | siblings listed in `/state` → `objects` |

4. Run the game. Verify:

   ```sh
   curl -s http://127.0.0.1:18765/state | python3 -m json.tool
   curl -s -X POST http://127.0.0.1:18765/command -d '{"action":"list"}'
   ```

5. (Optional) **Project persistence** is on by default: every successful
   mutation rewrites `application/run/main_scene` in place
   (`PackedScene.pack` + `ResourceSaver.save`), so agent changes are real
   project edits — open the scene in the editor and they're there. Undo via
   your VCS. Two rules if you add runtime-only visuals (HUD, crosshair,
   highlight volumes): parent them under `get_tree().root`, never the scene,
   or they leak into saved files; and use `add_child.call_deferred` when
   doing so from `_ready` (the root is busy during scene setup). The
   `point_prompt/` component already follows both. Set `persist_enabled =
   false` to opt out; exported builds (read-only `res://`) log save failures
   instead of crashing. Check status anytime: `curl -s :18765/persist`.

### Player contract (optional but recommended)

The bridge degrades gracefully without these, but you get selection reporting,
remote movement, and look control if your player script exposes:

```gdscript
var selected: Node3D = null          # whatever your selection logic sets

func selection_info() -> Dictionary: # reported in /state → selection
    if selected == null or not is_instance_valid(selected):
        return {}
    return {"path": String(selected.get_path()).trim_prefix("/root/YourScene/"),
            "type": selected.get_class(),
            "position": [selected.global_position.x, selected.global_position.y, selected.global_position.z],
            "scale": [selected.scale.x, selected.scale.y, selected.scale.z]}

func apply_look(dx: float, dy: float) -> void:   # remote mouse-look
    ...

func toggle_dev() -> void:                        # remote F1 equivalent
    ...
```

For remote movement, poll the bridge in your physics step:

```gdscript
var api = get_node_or_null("../AgentAPI")
var remote = api.remote_keys if api else {}
# treat remote["w"]/["a"]/["s"]/["d"]/["space"]/["shift"] like held keys
```

A worked reference implementation lives in the example project
(`godot/example.tscn` + the kit's original game project).

### Point-and-prompt experience (optional — works without a player)

`godot/point_prompt/` is a drop-in "aim at an object, describe the change"
experience for **any** Godot project, FPS or point-and-click:

1. Copy the `point_prompt/` folder anywhere under your project's `res://`.
2. Add a **`Node3D`** named `PointPrompt` as a direct child of the scene root
   (the highlight volume is parented there) with
   `point_prompt/point_prompt.gd` attached.
3. Point the bridge's `player_path` export at it (`../PointPrompt`) — it
   exposes the same duck-typed contract a player would (`.selected`,
   `.dev_mode`, `toggle_dev()`, `selection_info()`), so the bridge itself
   needs no changes.

What you get:

- **Selection raycast** every physics frame — `CENTER` mode (screen-center ray
  from the camera; FPS-style) or `MOUSE` mode (ray through the mouse position;
  point-and-click style). The camera is auto-detected or set via `camera_path`.
- **Crosshair** (`CENTER` mode): high-contrast reticle that turns dev-yellow
  when something is targeted (`show_crosshair` to disable).
- **Pulsing highlight volume** around the pointed-at object — **dev mode only**
  (F1 or `POST /input {"toggle_dev":true}`), per the usual dev-mode-gating
  rule. It's a separate node, so object materials — and therefore `/state`
  colors — are never touched.
- **Dev HUD** (2×-scaled via `UI_SCALE`, vector-sharp): what you're pointing
  at + the last agent action (`build_dev_ui`, `dev_ui_title`, `dev_ui_hint`).

Other exports: `highlight_color` / `highlight_alpha`, `reach`,
`collision_mask`, `path_trim_prefix` (tidies `selection_info` paths),
`api_path`. Movement stays with your own controller — PointPrompt only handles
aiming/selection/HUD. Projects with their own player can keep the player as
`player_path` and add PointPrompt alongside it, or implement the contract
above directly on the player and skip the folder.

The example project wires PointPrompt in `CENTER` mode (`godot/example.tscn`).
`godot/auto_shot.gd` (also in the example) adds visual-test scaffolding:
`-- --auto-shot [--auto-dev] [--shot-delay=N] [--shot-aim=Path/Under/Root]`
grabs one viewport screenshot (`$SHOT_OUT_DIR`, else the user data dir) and
quits — it finds whatever node exposes the player contract.

## 2. Process control (optional)

```sh
cp supervisor/supervisor.example.json supervisor/supervisor.json
# edit: command (your godot binary + --path), cwd, ports, log_file
python3 supervisor/supervisor.py supervisor/supervisor.json &   # keep it running
TOK=$(cat supervisor/.supervisor-token)
curl -s -X POST -H "X-Supervisor-Token: $TOK" http://127.0.0.1:18766/start
```

The supervisor owns the game process: start/stop/restart, status, and a tail of
the game's stdout — independent of any agent session. At startup it also writes
the project's **auto-binding marker** (`.godot-agent-kit.json` in the project
root: name, `bridge_port`, `supervisor_port`, `token_file` — no secret in the
marker itself) which the kit registry serves to panes. Give each project its
own bridge port via the supervisor's `env_set GODOT_AGENT_API_PORT` (the bridge
reads it at boot — autoload entries can't carry property overrides) so projects
can run side by side.

## 3. Control surface (optional)

**Hermes desktop pane (auto-binding — one pane for all projects):**

```sh
mkdir -p ~/.hermes/desktop-plugins/godot-agent-kit
cp hermes-plugin/plugin.js ~/.hermes/desktop-plugins/godot-agent-kit/plugin.js
python3 registry/registry.py &   # fixed port 18780, once per boot
```

No per-project constants, no token pasting. The pane reads the focused
session's workspace (`host.state.cwd` — note: the SDK exposes the PRIMARY
view's remembered workspace, which can lag tile switches) and asks the
registry (`GET /lookup?cwd=…`) for that project's binding — the marker its
supervisor wrote at startup, plus the supervisor token (the registry resolves
the marker's `token_file` and is origin-gated: non-loopback http(s) origins
get 403, so a drive-by page can't mint tokens). Found → the pane binds: live
stats, process control, and movement all target *that* project, and the
header shows its name.

No match (the common case in multi-tile windows, where the cwd signal points
at the primary view) → a **manual picker** over `GET /projects` (every
registered project on the machine, supervisors add themselves to a central
registry file at daemon start): one click binds, and the choice is remembered
per session (localStorage, keyed by the focused session's stored id). A bound
pane also offers "Bind to a different project…". When the SDK later exposes a
true focused-session cwd (e.g. `host.state.focusedCwd`), the pane prefers it
automatically — no pane change needed. Missing marker AND nothing registered →
a setup card offers a one-prompt setup for the session's workspace. Registry
down → an error card with the start command + retry. A failed refresh never
drops an existing binding. "Never drive the wrong project" holds: the pane
only ever talks to a project this machine registered, bound by you or by an
exact workspace match.

If the pane doesn't appear: Settings → Plugins → enable, or ⌘K → *Reload desktop
plugins*.

**Any browser:** open `web/panel.html` (edit its `API` constant) — live readouts
without Hermes; process buttons there route through the agent chat.

**curl:** everything is plain localhost HTTP — see docs/architecture.md.

## Troubleshooting

- **Bridge doesn't answer:** check the game's stdout for
  `AgentAPI: listen failed` (port busy → change `port`); the bridge binds
  127.0.0.1 only (no LAN access by design).
- **`/state` has no `player`:** `player_path` wrong, or the node lacks
  `selection_info()` (the contract above). Note: if a node's *script* fails to
  parse, Godot skips instantiating the node entirely — check the game's stdout
  for `Failed to load script`.
- **Godot window appears on the wrong desktop:** you launched Godot directly
  with a dead `DISPLAY` and an inherited `WAYLAND_DISPLAY` — Godot falls back to
  the live Wayland session. Launch through the supervisor (it unsets those vars)
  or on an isolated X display.
- **Pane buttons say "composer unavailable":** the Hermes chat surface isn't
  focused/mounted; direct supervisor calls still work — only the fallback needs
  the composer.