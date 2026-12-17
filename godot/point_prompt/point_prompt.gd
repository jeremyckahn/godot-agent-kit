extends Node3D
## Point-and-prompt: aim-based selection, a dev-mode highlight, a crosshair
## and an agent HUD — a drop-in experience for ANY Godot project.
##
## Setup (see docs/new-project.md):
##   A. Autoload (zero scene edits): project.godot -> [autoload]
##        PointPrompt="*res://addons/godot_agent_kit/point_prompt/point_prompt.gd"
##      The bridge finds PointPrompt via the "point_prompt" group (and
##      PointPrompt finds the bridge via "godot_agent_api"), so no paths
##      need wiring. Exports stay at defaults — instantiate PointPrompt in
##      your scene instead if you want to customize them.
##   B. In-scene: copy this folder into your project, add a Node3D named
##      PointPrompt with this script as a direct child of the scene root,
##      and point the bridge's `player_path` export at it.
##
## PointPrompt exposes the duck-typed contract the bridge expects from a
## player (.selected, .dev_mode, .toggle_dev(), .selection_info()).
##
## Aim modes:
##   CENTER — ray through screen center from the camera (FPS-style; draws a
##            crosshair; deterministic, so it works headless for testing)
##   MOUSE  — ray through the mouse position (point-and-click style; the OS
##            cursor is the pointer, so no crosshair)
##
## Dev mode (F1, or the bridge's /input toggle_dev) gates the highlight
## volume and the HUD. Selection tracking itself always runs, so the agent's
## /state feed works in any mode. Movement stays with your own controller —
## this node only handles aiming/selection/HUD.

enum AimMode { CENTER, MOUSE }

@export var aim_mode: AimMode = AimMode.CENTER
@export var camera_path: NodePath = NodePath("")  ## empty = viewport's current Camera3D
@export var api_path: NodePath = NodePath("../AgentAPI")
@export var show_crosshair := true        ## CENTER mode only
@export var build_dev_ui := true
@export var highlight_color := Color(1.0, 0.8, 0.1)
@export var highlight_alpha := 0.45
@export var reach := 200.0
@export var collision_mask := 1           ## raycast layer mask
@export var dev_ui_title := "DEVELOPER MODE"
@export var dev_ui_hint := "Describe a change in the agent chat, or point at an object and ask."
@export var path_trim_prefix := ""        ## e.g. "/root/Main/" — tidies selection_info paths

var selected: Node = null
var dev_mode := false

var _cam: Camera3D
var _api: Node
var _crosshair: Control
var _dev_ui: CanvasLayer
var _hl_mat: StandardMaterial3D
var _hl_vol: MeshInstance3D
var _hl_t := 0.0

func _ready() -> void:
	add_to_group("point_prompt")  # discovery for the bridge (_provider)
	_api = get_node_or_null(api_path)
	if _api == null:
		# autoload placements: the bridge may be an autoload found via group,
		# or simply not wired up — _process retries until it shows up
		_api = get_tree().get_first_node_in_group("godot_agent_api")
	if _api != null and _api.get("dev_mode") != null:
		_api.dev_mode = dev_mode
	if build_dev_ui:
		var dir: String = get_script().resource_path.get_base_dir()
		_dev_ui = load(dir.path_join("dev_ui.gd")).new()
		_dev_ui.visible = false  # creator owns initial visibility (see dev_ui.gd)
		_dev_ui.provider = self
		_dev_ui.api = _api
		_dev_ui.title_text = dev_ui_title
		_dev_ui.hint_text = dev_ui_hint
		# root Window, NOT the scene: runtime visuals must never leak into
		# the project file when the bridge persists the scene. Deferred:
		# root is busy setting up children during scene setup.
		get_tree().root.add_child.call_deferred(_dev_ui)
	if show_crosshair and aim_mode == AimMode.CENTER:
		var dir2: String = get_script().resource_path.get_base_dir()
		var layer := CanvasLayer.new()
		layer.layer = 10  # above the HUD and everything else
		_crosshair = load(dir2.path_join("crosshair.gd")).new()
		layer.add_child(_crosshair)
		# root Window — never persisted; deferred (root busy during setup)
		get_tree().root.add_child.call_deferred(layer)

func _unhandled_input(event: InputEvent) -> void:
	if event is InputEventKey and event.pressed and not event.echo:
		if event.keycode == KEY_F1:
			toggle_dev()

func toggle_dev() -> void:
	dev_mode = not dev_mode
	if _dev_ui:
		_dev_ui.visible = dev_mode
	if _api != null and _api.get("dev_mode") != null:
		_api.dev_mode = dev_mode
	# the highlight is a dev-mode affordance
	if dev_mode:
		_refresh_selection_visual()
	else:
		_clear_selection_visual()
	print("PointPrompt: dev mode %s" % ("on" if dev_mode else "off"))

func _physics_process(_delta: float) -> void:
	_update_aim()

func _process(delta: float) -> void:
	if _api == null or not is_instance_valid(_api):
		var api2 = get_tree().get_first_node_in_group("godot_agent_api")
		if api2 != null:
			_api = api2
			if _api.get("dev_mode") != null:
				_api.dev_mode = dev_mode
			if _dev_ui != null:
				_dev_ui.api = _api
	if _hl_mat == null or _hl_vol == null or not is_instance_valid(_hl_vol):
		return
	_hl_t += delta
	# gentle breathing so the selection is impossible to miss, even at range
	var c := highlight_color
	c.a = clampf(highlight_alpha - 0.06 + 0.16 * (0.5 + 0.5 * sin(_hl_t * 4.0)), 0.0, 1.0)
	_hl_mat.albedo_color = c
	_refresh_selection_visual()  # stay glued while the agent moves objects

func _update_aim() -> void:
	var cam := _current_camera()
	if cam == null:
		_set_selected(null)
		return
	var from: Vector3
	var to: Vector3
	if aim_mode == AimMode.MOUSE:
		var mp := get_viewport().get_mouse_position()
		from = cam.project_ray_origin(mp)
		to = from + cam.project_ray_normal(mp) * reach
	else:
		from = cam.global_transform.origin
		to = from - cam.global_transform.basis.z * reach
	var world := get_world_3d()
	if world == null or world.direct_space_state == null:
		return  # autoload placement: main scene not loaded yet
	var q := PhysicsRayQueryParameters3D.create(from, to)
	q.collision_mask = collision_mask
	var hit := world.direct_space_state.intersect_ray(q)
	_set_selected(null if hit.is_empty() else hit.get("collider"))

func _current_camera() -> Camera3D:
	if _cam != null and is_instance_valid(_cam):
		return _cam
	_cam = get_viewport().get_camera_3d()
	return _cam

func _set_selected(node: Node) -> void:
	if selected == node:
		return
	_clear_selection_visual()
	selected = node
	if _crosshair:
		_crosshair.set_targeted(selected != null)
	if selected and dev_mode:
		_hl_t = 0.0
		_refresh_selection_visual()

func _clear_selection_visual() -> void:
	if _hl_vol and is_instance_valid(_hl_vol):
		_hl_vol.queue_free()
	_hl_vol = null

func _refresh_selection_visual() -> void:
	## Translucent pulsing volume around the target's bounds. Deliberately a
	## separate node: the target's own materials stay untouched (a
	## material_override would outrank surface overrides at render time, and
	## touching them would leak the highlight color into /state).
	if selected == null or not is_instance_valid(selected) or not (selected is Node3D):
		return
	var aabb := AABB()
	var found := false
	for mi in _all_meshes(selected):
		var a: AABB = _aabb_world(mi)
		aabb = a if not found else aabb.merge(a)
		found = true
	if not found:
		return
	var m := clampf(aabb.size.length() * 0.02, 0.02, 0.25)
	aabb = aabb.grow(m)
	if _hl_vol == null or not is_instance_valid(_hl_vol):
		_hl_vol = MeshInstance3D.new()
		_hl_vol.mesh = BoxMesh.new()
		_hl_mat = StandardMaterial3D.new()
		_hl_mat.shading_mode = BaseMaterial3D.SHADING_MODE_UNSHADED
		_hl_mat.transparency = BaseMaterial3D.TRANSPARENCY_ALPHA
		_hl_mat.albedo_color = Color(highlight_color.r, highlight_color.g,
				highlight_color.b, highlight_alpha)
		_hl_mat.cull_mode = BaseMaterial3D.CULL_DISABLED
		_hl_vol.material_override = _hl_mat
		# root Window, NOT the scene: never persisted with the project file
		get_tree().root.add_child(_hl_vol)
	_hl_vol.global_position = aabb.get_center()
	_hl_vol.scale = aabb.size

func _aabb_world(mi: MeshInstance3D) -> AABB:
	## Godot 4's AABB has no transform method; expand the 8 local corners.
	var local: AABB = mi.get_aabb()
	var xf: Transform3D = mi.global_transform
	var min_c := Vector3(INF, INF, INF)
	var max_c := Vector3(-INF, -INF, -INF)
	for sx in [0.0, 1.0]:
		for sy in [0.0, 1.0]:
			for sz in [0.0, 1.0]:
				var pt: Vector3 = xf * Vector3(
					local.position.x + local.size.x * float(sx),
					local.position.y + local.size.y * float(sy),
					local.position.z + local.size.z * float(sz))
				min_c = min_c.min(pt)
				max_c = max_c.max(pt)
	return AABB(min_c, max_c - min_c)

func _all_meshes(node: Node) -> Array:
	var out: Array = []
	if node is MeshInstance3D:
		out.append(node)
	for c in node.get_children():
		out.append_array(_all_meshes(c))
	return out

func selection_info() -> Dictionary:
	if selected == null or not is_instance_valid(selected) or not (selected is Node3D):
		return {}
	var p := String(selected.get_path())
	if path_trim_prefix != "" and p.begins_with(path_trim_prefix):
		p = p.trim_prefix(path_trim_prefix)
	return {
		"path": p,
		"type": selected.get_class(),
		"position": [selected.global_position.x, selected.global_position.y, selected.global_position.z],
		"scale": [selected.scale.x, selected.scale.y, selected.scale.z],
	}