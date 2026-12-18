extends Node
## Agent Bridge — a live HTTP control API for a running Godot game.
## Part of godot-agent-kit; see the repo README and docs/architecture.md.
##
## Endpoints (bound to 127.0.0.1 only; responses carry CORS `*`):
##   GET  /state        player + crosshair selection + spawnable objects + fps/uptime/dev_mode
##   POST /command      add | delete | move | rotate | scale | color | list
##   POST /input        {"keys":{…}} / {"look_dx":N,"look_dy":N} / {"toggle_dev":true}
##   GET  /logs?n=60    in-game event ring buffer (200 entries, uptime-stamped)
##   GET  /             help
##
## Setup (two placements):
##   A. Autoload (zero scene edits — recommended):
##      1. Copy this file (and point_prompt/ if you want the aim experience)
##         into addons/godot_agent_kit/ in your project.
##      2. project.godot -> [autoload]:
##           AgentAPI="*res://addons/godot_agent_kit/agent_api.gd"
##           PointPrompt="*res://addons/godot_agent_kit/point_prompt/point_prompt.gd"
##         (PointPrompt optional.) The bridge joins the "godot_agent_api"
##         group and PointPrompt joins "point_prompt" — each discovers the
##         other, so no paths need wiring. Autoloads _ready BEFORE the main
##         scene exists, so the scene root and sibling-relative lookups
##         resolve lazily; everything works once the scene loads.
##   B. In-scene: copy the script in, add a plain `Node` directly under your
##      scene ROOT, attach it, tune @exports.
##   3. Recommended player contract (all optional; the bridge degrades gracefully):
##        var selected: Node3D            # whatever the crosshair/gameplay logic picks
##        func selection_info() -> Dictionary
##        func apply_look(dx: float, dy: float) -> void
##        func toggle_dev() -> void
##
## Commands (POST /command, JSON body):
##   {"action":"add","kind":"box|sphere|cylinder","name":"Foo","position":[x,y,z],
##    "color":"#rrggbb","scale":[x,y,z]}
##   {"action":"delete","path":"Created/Foo"}          # path relative to scene root;
##   {"action":"move","path":"…","position":[x,y,z]}   # only paths under
##   {"action":"rotate","path":"…","y_deg":45}         # deletable_prefixes may be
##   {"action":"scale","path":"…","scale":[x,y,z]}     # deleted (safety guard)
##   {"action":"color","path":"…","color":"#rrggbb"}
##   {"action":"list"}
##
## Persistence: every successful mutation command rewrites the project's main
## scene file in place (PackedScene.pack + ResourceSaver.save), so agent
## changes are real project edits — open the scene in the editor and they're
## there. Undo = your VCS (or the editor). Runtime-only visuals (crosshair,
## HUD, highlight volumes) must be parented under the root Window, never the
## scene, so they never leak into saved files. persist_enabled=false opts
## out. res:// must be writable (true when running from source; exported
## builds are read-only and saves will fail with a warning).
##
## Godot 4.8 note: HTTPServer was removed in 4.8; this file implements a tiny
## HTTP/1.1 responder on TCPServer instead (main-thread, non-blocking).

@export var port: int = 18765
@export var player_path: NodePath = NodePath("../Player")
@export var spawn_container: String = "Created"
@export var auto_create_container: bool = true
@export var deletable_prefixes: PackedStringArray = PackedStringArray(["Props/", "Created/"])
@export var state_object_roots: PackedStringArray = PackedStringArray(["Props", "Created"])
@export var persist_enabled: bool = true

var dev_mode := false
var last_result := {"ok": true, "note": "agent api ready"}
var player = null
var remote_keys := {}  # {"w": true, …} pushed via POST /input (your player polls this)
var _event_log: Array = []  # ring buffer, newest last (served by GET /logs)
var _log_seq := 0
var _boot_ms := 0
var _base := ""  # scene-root path (the bridge node's parent)
var _autoloaded := false  # parented to the root Window -> lazy scene resolution
var _persist_saves := 0
var _persist_last_error := ""

var _server := TCPServer.new()
var _clients: Array = []  # each: {"sock": StreamPeerTCP, "buf": String}

func _ready() -> void:
	_boot_ms = Time.get_ticks_msec()
	# GODOT_AGENT_API_PORT overrides the exported port: supervisors use it to
	# assign per-project ports without property overrides — autoload entries
	# can't carry them, so this is the only lever in autoload placement.
	var env_port := OS.get_environment("GODOT_AGENT_API_PORT")
	if env_port.is_valid_int():
		var pv := env_port.to_int()
		if pv > 0 and pv < 65536:
			port = pv
	var p := get_parent()
	if p != null and p is Window:
		# autoload placement: the main scene loads AFTER this _ready, so the
		# scene root and sibling-relative lookups resolve lazily (_process)
		_autoloaded = true
	else:
		_base = String(p.get_path()) if p != null else "/root"
		player = get_node_or_null(player_path)
	add_to_group("godot_agent_api")  # discovery for PointPrompt & friends
	var err := _server.listen(port, "127.0.0.1")
	if err != OK:
		push_error("AgentAPI: listen failed on port %d (err %d)" % [port, err])
	else:
		print("AgentAPI: listening on http://127.0.0.1:%d" % port)
		log_event("boot", {"port": port})

func note(msg: String) -> void:
	last_result = {"ok": true, "note": msg}

func log_event(kind: String, detail = {}) -> void:
	_log_seq += 1
	_event_log.append({"id": _log_seq, "up_s": round((Time.get_ticks_msec() - _boot_ms) / 100.0) / 10.0,
		"kind": kind, "detail": detail})
	if _event_log.size() > 200:
		_event_log.pop_front()

func _process(_delta: float) -> void:
	if _autoloaded:
		var cs := get_tree().current_scene
		if cs != null:
			if _base.is_empty():
				_base = String(cs.get_path())
			if player == null or not is_instance_valid(player):
				player = _resolve_rel(player_path)
	while _server.is_connection_available():
		var sock = _server.take_connection()
		if sock != null:
			_clients.append({"sock": sock, "buf": ""})
	for c in _clients.duplicate():
		_pump(c)

func _pump(c: Dictionary) -> void:
	var sock: StreamPeerTCP = c.sock
	if sock.get_status() != StreamPeerSocket.STATUS_CONNECTED:
		_clients.erase(c)
		return
	var avail := sock.get_available_bytes()
	if avail > 0:
		c.buf += sock.get_utf8_string(avail)
	var req = _try_parse(c.buf)
	if req == null:
		return  # request incomplete; wait for more bytes next frame
	_clients.erase(c)
	var resp := _handle(req.method, req.path, req.query, req.body)
	var raw = resp.body
	var body: PackedByteArray = raw if typeof(raw) == TYPE_PACKED_BYTE_ARRAY else String(raw).to_utf8_buffer()
	var head := "HTTP/1.1 200 OK\r\nContent-Type: %s\r\nAccess-Control-Allow-Origin: *\r\nCache-Control: no-store\r\nContent-Length: %d\r\nConnection: close\r\n\r\n" % [resp.type, body.size()]
	var out := head.to_utf8_buffer()
	out.append_array(body)
	sock.put_data(out)
	sock.disconnect_from_host()

func _try_parse(buf: String) -> Variant:
	var sep := buf.find("\r\n\r\n")
	if sep < 0:
		return null
	var head := buf.substr(0, sep)
	var rest := buf.substr(sep + 4)
	var lines := head.split("\r\n")
	if lines.is_empty():
		return null
	var parts := lines[0].split(" ")
	if parts.size() < 2:
		return null
	var clen := 0
	for l in lines.slice(1):
		if l.to_lower().begins_with("content-length:"):
			clen = int(l.split(":")[1].strip_edges())
	if rest.to_utf8_buffer().size() < clen:
		return null
	var qpos := parts[1].find("?")
	var path := parts[1]
	var query := ""
	if qpos >= 0:
		path = parts[1].substr(0, qpos)
		query = parts[1].substr(qpos + 1)
	return {"method": parts[0], "path": path, "query": query, "body": rest.substr(0, clen)}

func _handle(method: String, path: String, query: String, body: String) -> Dictionary:
	if method == "OPTIONS":
		return _json({})
	match [method, path]:
		["GET", "/state"]:
			return _json(_state())
		["GET", "/"]:
			return _json({"ok": true, "service": "godot-agent-kit bridge",
				"endpoints": ["/state", "/command", "/input", "/logs", "/persist"]})
		["POST", "/command"]:
			var cmd = JSON.parse_string(body)
			if typeof(cmd) != TYPE_DICTIONARY:
				return _json({"ok": false, "error": "body must be a JSON object"})
			var res := _execute(cmd)
			last_result = res
			if res.get("ok", false):
				_persist_save()
			log_event("command", {"action": String(cmd.get("action", "?")),
				"path": String(cmd.get("path", cmd.get("name", cmd.get("kind", "")))),
				"ok": res.get("ok", false), "error": String(res.get("error", ""))})
			return _json(res)
		["POST", "/input"]:
			var inp = JSON.parse_string(body)
			if typeof(inp) != TYPE_DICTIONARY:
				return _json({"ok": false, "error": "body must be a JSON object"})
			return _json(_apply_input(inp))
		["GET", "/logs"]:
			var n := 60
			for part in query.split("&"):
				if part.begins_with("n="):
					n = int(part.substr(2))
			var tail := _event_log.slice(maxi(0, _event_log.size() - n))
			return _json({"ok": true, "events": tail, "now": Time.get_ticks_msec()})
		["GET", "/persist"]:
			var main_scene := String(ProjectSettings.get_setting("application/run/main_scene", ""))
			return _json({"ok": true, "enabled": persist_enabled,
					"scene_file": ProjectSettings.globalize_path(main_scene),
					"saves": _persist_saves, "last_error": _persist_last_error,
					"note": "successful mutations rewrite the project scene file in place"})
		_:
			return _json({"ok": false, "error": "no such endpoint: %s %s" % [method, path]})

func _json(d: Dictionary) -> Dictionary:
	return {"status": 200, "type": "application/json", "body": JSON.stringify(d)}

## Scene root: the bridge's parent (in-scene placement) or the current scene
## (autoload placement — the main scene loads after the bridge's _ready).
func _scene_root() -> Node:
	if not _autoloaded:
		return get_parent()
	return get_tree().current_scene

## Resolve a bridge-relative NodePath. For autoloaded bridges, "../X" is
## reinterpreted as X under the scene root, so existing configs keep working.
func _resolve_rel(np: NodePath) -> Node:
	var p := String(np)
	if p.is_empty():
		return null
	if _autoloaded:
		var cs := get_tree().current_scene
		if cs == null:
			return null
		return cs.get_node_or_null(NodePath(p.trim_prefix("../")))
	return get_node_or_null(np)

## The node the bridge treats as the "player": the configured player when
## healthy, else a PointPrompt found via the "point_prompt" group (this is
## what makes zero-wiring autoload setups work).
func _provider():
	var p = player
	if p == null or not is_instance_valid(p) or not p.has_method("selection_info"):
		var pp = get_tree().get_first_node_in_group("point_prompt")
		if pp != null and pp.has_method("selection_info"):
			return pp
	return p

func _apply_input(inp: Dictionary) -> Dictionary:
	var keys = inp.get("keys")
	if typeof(keys) == TYPE_DICTIONARY and keys != remote_keys:
		remote_keys = keys
		log_event("keys", keys)
	var prov = _provider()
	var dx := float(inp.get("look_dx", 0.0))
	var dy := float(inp.get("look_dy", 0.0))
	if (dx != 0.0 or dy != 0.0) and prov != null and prov.has_method("apply_look"):
		prov.apply_look(dx, dy)
	if inp.get("toggle_dev", false) and prov != null and prov.has_method("toggle_dev"):
		prov.toggle_dev()
	return {"ok": true}

func _execute(cmd: Dictionary) -> Dictionary:
	var action := String(cmd.get("action", ""))
	match action:
		"add":
			return _cmd_add(cmd)
		"delete":
			return _cmd_delete(cmd)
		"move":
			return _cmd_move(cmd)
		"rotate":
			return _cmd_rotate(cmd)
		"scale":
			return _cmd_scale(cmd)
		"color":
			return _cmd_color(cmd)
		"list":
			return {"ok": true, "objects": _object_list()}
		_:
			return {"ok": false, "error": "unknown action '%s' (try: add, delete, move, rotate, scale, color, list)" % action}

## --- Project persistence -------------------------------------------------
## Rewrite the running scene back to its .tscn on disk after every successful
## mutation. pack() only serializes nodes with `owner` set (the editor does
## this when saving; runtime add_child leaves owner null), so assign owners
## first. Runtime-only visuals live under the root Window, outside the scene
## subtree, and are therefore never packed.

func _persist_save() -> void:
	if not persist_enabled:
		return
	var root := get_tree().current_scene
	if root == null:
		_persist_last_error = "no current scene"
		return
	var path := String(ProjectSettings.get_setting("application/run/main_scene", ""))
	if path.is_empty():
		_persist_last_error = "application/run/main_scene not set"
		return
	_set_owners(root, root)
	var ps := PackedScene.new()
	var err := ps.pack(root)
	if err != OK:
		_persist_last_error = "pack failed: %d" % err
		push_warning("AgentAPI: persist pack failed (%d)" % err)
		return
	err = ResourceSaver.save(ps, path)
	if err != OK:
		_persist_last_error = "save failed: %d (res:// read-only? exported build?)" % err
		push_warning("AgentAPI: persist save failed (%d)" % err)
		return
	_persist_saves += 1
	_persist_last_error = ""
	log_event("persist_save", {"path": path, "n": _persist_saves})

func _set_owners(node: Node, owner_node: Node) -> void:
	for c in node.get_children():
		c.owner = owner_node
		_set_owners(c, owner_node)

func _container() -> Node:
	var root := _scene_root()
	if root == null:
		return null
	var c := root.get_node_or_null(NodePath(spawn_container))
	if c == null and auto_create_container:
		c = Node3D.new()
		c.name = spawn_container
		root.add_child(c)
	return c

func _cmd_add(cmd: Dictionary) -> Dictionary:
	var kind := String(cmd.get("kind", "box")).to_lower()
	var container := _container()
	if container == null:
		return {"ok": false, "error": "spawn container '%s' missing and could not be created" % spawn_container}
	var node_name := String(cmd.get("name", ""))
	if node_name.is_empty():
		node_name = "%s%d" % [kind.capitalize(), container.get_child_count() + 1]
	if container.get_node_or_null(NodePath(node_name)) != null:
		return {"ok": false, "error": "a node named '%s' already exists" % node_name}
	var mat := StandardMaterial3D.new()
	var color_s := String(cmd.get("color", ""))
	if color_s.is_empty() or not Color.html_is_valid(color_s):
		mat.albedo_color = Color(0.8, 0.8, 0.85, 1.0)
	else:
		mat.albedo_color = Color(color_s)
	var body := StaticBody3D.new()
	body.name = node_name
	var mi := MeshInstance3D.new()
	mi.name = "Mesh"
	mi.material_override = mat
	var col := CollisionShape3D.new()
	col.name = "Collision"
	match kind:
		"box":
			var bm := BoxMesh.new()
			bm.size = Vector3(1, 1, 1)
			mi.mesh = bm
			var bs := BoxShape3D.new()
			bs.size = Vector3(1, 1, 1)
			col.shape = bs
		"sphere":
			var sm := SphereMesh.new()
			sm.radius = 0.5
			sm.height = 1.0
			mi.mesh = sm
			var sp := SphereShape3D.new()
			sp.radius = 0.5
			col.shape = sp
		"cylinder":
			var cm := CylinderMesh.new()
			cm.top_radius = 0.5
			cm.bottom_radius = 0.5
			cm.height = 1.0
			mi.mesh = cm
			var cs := CylinderShape3D.new()
			cs.radius = 0.5
			cs.height = 1.0
			col.shape = cs
		_:
			return {"ok": false, "error": "unknown kind '%s' (box|sphere|cylinder)" % kind}
	body.add_child(mi)
	body.add_child(col)
	container.add_child(body)
	var pos = _vec3(cmd.get("position"))
	if pos == null:
		pos = Vector3(0.0, 0.5, -1.0)
	body.global_position = pos
	var s = _vec3(cmd.get("scale"))
	if s != null:
		body.scale = s
	return {"ok": true, "created": _rel(body), "node": _describe(body)}

func _cmd_delete(cmd: Dictionary) -> Dictionary:
	var n := _resolve(cmd.get("path"))
	if n == null:
		return {"ok": false, "error": "node not found: %s" % String(cmd.get("path", ""))}
	var p := _rel(n)
	var allowed := false
	for pre in deletable_prefixes:
		if p.begins_with(String(pre)):
			allowed = true
			break
	if not allowed:
		return {"ok": false, "error": "refusing to delete '%s' (only these prefixes are deletable: %s)" % [p, ", ".join(deletable_prefixes)]}
	n.get_parent().remove_child(n)
	n.queue_free()
	return {"ok": true, "deleted": p}

func _cmd_move(cmd: Dictionary) -> Dictionary:
	var n := _resolve(cmd.get("path"))
	if n == null or not (n is Node3D):
		return {"ok": false, "error": "Node3D not found: %s" % String(cmd.get("path", ""))}
	var pos = _vec3(cmd.get("position"))
	if pos == null:
		return {"ok": false, "error": "move needs position [x,y,z]"}
	(n as Node3D).global_position = pos
	return {"ok": true, "node": _describe(n)}

func _cmd_rotate(cmd: Dictionary) -> Dictionary:
	var n := _resolve(cmd.get("path"))
	if n == null or not (n is Node3D):
		return {"ok": false, "error": "Node3D not found: %s" % String(cmd.get("path", ""))}
	(n as Node3D).rotation_degrees = Vector3(0.0, float(cmd.get("y_deg", 0.0)), 0.0)
	return {"ok": true, "node": _describe(n)}

func _cmd_scale(cmd: Dictionary) -> Dictionary:
	var n := _resolve(cmd.get("path"))
	if n == null or not (n is Node3D):
		return {"ok": false, "error": "Node3D not found: %s" % String(cmd.get("path", ""))}
	var s = _vec3(cmd.get("scale"))
	if s == null:
		return {"ok": false, "error": "scale needs [x,y,z]"}
	(n as Node3D).scale = s
	return {"ok": true, "node": _describe(n)}

func _cmd_color(cmd: Dictionary) -> Dictionary:
	var n := _resolve(cmd.get("path"))
	if n == null:
		return {"ok": false, "error": "node not found: %s" % String(cmd.get("path", ""))}
	var mi := _find_mesh(n)
	if mi == null:
		return {"ok": false, "error": "no mesh under '%s'" % _rel(n)}
	var cs := String(cmd.get("color", ""))
	if not Color.html_is_valid(cs):
		return {"ok": false, "error": "invalid color '%s' (use #rrggbb)" % cs}
	var mat: StandardMaterial3D = mi.material_override if mi.material_override is StandardMaterial3D else null
	if mat == null:
		mat = StandardMaterial3D.new()
		mi.material_override = mat
	mat.albedo_color = Color(cs)
	return {"ok": true, "node": _describe(n)}

func _state() -> Dictionary:
	var s := {"ok": true, "dev_mode": dev_mode, "selection": {},
		"fps": Engine.get_frames_per_second(),
		"uptime_s": int((Time.get_ticks_msec() - _boot_ms) / 1000),
		"objects": _object_list()}
	var prov = _provider()
	if prov != null and is_instance_valid(prov) and prov.has_method("selection_info"):
		s.player = {
			"path": _rel(prov),
			"position": _vec(prov.global_position),
			"yaw_deg": rad_to_deg(prov.rotation.y),
		}
		var sel = prov.selected
		if sel != null and is_instance_valid(sel):
			s.selection = _describe(sel)
	return s

func _resolve(path) -> Node:
	var s := String(path).trim_prefix("/")
	if s.is_empty():
		return null
	return get_node_or_null(NodePath(_base + "/" + s))

func _rel(n: Node) -> String:
	return String(n.get_path()).trim_prefix(_base + "/")

func _describe(n: Node) -> Dictionary:
	var d := {"path": _rel(n), "type": n.get_class()}
	if n is Node3D:
		d.position = _vec((n as Node3D).global_position)
		d.scale = _vec((n as Node3D).scale)
	var mi := _find_mesh(n)
	if mi:
		var mat: Material = mi.material_override
		if mat == null:
			mat = mi.get_surface_override_material(0)
		if mat == null and mi.mesh != null:
			mat = mi.mesh.surface_get_material(0)
		if mat is StandardMaterial3D:
			var c: Color = mat.albedo_color
			d.color = "#%02x%02x%02x" % [int(c.r * 255), int(c.g * 255), int(c.b * 255)]
	return d

func _object_list() -> Array:
	var out: Array = []
	var root := _scene_root()
	if root == null:
		return out
	for cname in state_object_roots:
		var c := root.get_node_or_null(NodePath(String(cname)))
		if c == null:
			continue
		for child in c.get_children():
			out.append(_describe(child))
	return out

func _vec(v: Vector3) -> Array:
	return [v.x, v.y, v.z]

func _vec3(v) -> Variant:
	if typeof(v) != TYPE_ARRAY or v.size() != 3:
		return null
	return Vector3(float(v[0]), float(v[1]), float(v[2]))

func _find_mesh(node: Node) -> MeshInstance3D:
	if node is MeshInstance3D:
		return node
	for c in node.get_children():
		var m := _find_mesh(c)
		if m != null:
			return m
	return null