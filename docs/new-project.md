# Wiring the kit into a new Godot project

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

## 2. Process control (optional)

```sh
cp supervisor/supervisor.example.json supervisor/supervisor.json
# edit: command (your godot binary + --path), cwd, ports, log_file
python3 supervisor/supervisor.py supervisor/supervisor.json &   # keep it running
TOK=$(cat supervisor/.supervisor-token)
curl -s -X POST -H "X-Supervisor-Token: $TOK" http://127.0.0.1:18766/start
```

The supervisor owns the game process: start/stop/restart, status, and a tail of
the game's stdout — independent of any agent session.

## 3. Control surface (optional)

**Hermes desktop pane:**

```sh
mkdir -p ~/.hermes/desktop-plugins/godot-agent
cp hermes-plugin/plugin.js ~/.hermes/desktop-plugins/godot-agent/plugin.js
```

Then edit `plugin.js`: change `const ID` (must match the folder name), paste
your supervisor token into `SUP_AUTH` (contents of `supervisor/.supervisor-token`),
adjust `API`/`SUP` ports and `PANE_TITLE` if you changed them, and set
`SHOW_PAD = false` if your game has no WASD player. The app hot-reloads on save.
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
  `selection_info()` (the contract above).
- **Godot window appears on the wrong desktop:** you launched Godot directly
  with a dead `DISPLAY` and an inherited `WAYLAND_DISPLAY` — Godot falls back to
  the live Wayland session. Launch through the supervisor (it unsets those vars)
  or on an isolated X display.
- **Pane buttons say "composer unavailable":** the Hermes chat surface isn't
  focused/mounted; direct supervisor calls still work — only the fallback needs
  the composer.