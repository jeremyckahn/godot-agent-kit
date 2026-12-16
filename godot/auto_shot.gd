extends Node
## Test scaffolding. Launch with user args
##   `-- --auto-shot [--auto-dev] [--shot-delay=N] [--shot-aim=Path/Under/Root]`
## to grab one viewport screenshot and quit. Inert during normal play.
##
## --auto-dev toggles dev mode on whatever node exposes the player contract
## (toggle_dev + selection_info) — PointPrompt or your own controller.
## --shot-aim moves the current camera 2.6 m in front of a scene node and
## frames it (handy for close-up highlight shots).
##
## Output dir: $SHOT_OUT_DIR if set, else <user data dir>/shots.

const TAG := "AUTO_SHOT"

func _ready() -> void:
	var args := OS.get_cmdline_user_args()
	if not args.has("--auto-shot"):
		return
	var provider = _find_provider()
	if provider != null and args.has("--auto-dev") and provider.has_method("toggle_dev"):
		provider.toggle_dev()
	var delay := 1.2
	var aim_path := ""
	for a in args:
		if String(a).begins_with("--shot-delay="):
			delay = float(String(a).substr(13))
		if String(a).begins_with("--shot-aim="):
			aim_path = String(String(a).substr(11))
	await get_tree().create_timer(delay).timeout
	if aim_path != "":
		_aim_at(aim_path)
		await get_tree().create_timer(0.4).timeout  # selection + pulse settle
	var img := get_viewport().get_texture().get_image()
	var out_dir := OS.get_environment("SHOT_OUT_DIR")
	if out_dir == "":
		out_dir = OS.get_user_data_dir().path_join("shots")
		DirAccess.make_dir_recursive_absolute(out_dir)
	var path := out_dir.path_join("shot_dev.png" if args.has("--auto-dev") else "shot.png")
	var err := img.save_png(path)
	print("%s SAVED %s (err=%d)" % [TAG, path, err])
	get_tree().quit()

## First node in the tree exposing the player/PointPrompt contract.
func _find_provider() -> Node:
	var scene := get_tree().current_scene
	if scene == null:
		return null
	var stack: Array = [scene]
	while not stack.is_empty():
		var n: Node = stack.pop_back()
		if n.has_method("toggle_dev") and n.has_method("selection_info"):
			return n
		for c in n.get_children():
			stack.append(c)
	return null

## Stand the current camera 2.6 m in front of `rel_path` (relative to the
## scene root) and look at it, so shots can frame a specific object.
func _aim_at(rel_path: String) -> void:
	var scene := get_tree().current_scene
	var target := scene.get_node_or_null(NodePath(rel_path)) as Node3D
	if target == null:
		push_warning("%s: cannot find '%s'" % [TAG, rel_path])
		return
	var cam := get_viewport().get_camera_3d()
	if cam == null:
		push_warning("%s: no current camera" % TAG)
		return
	var eye: Vector3 = target.global_position + Vector3(0.0, 0.4, 2.6)
	cam.global_position = eye
	cam.look_at_from_position(eye, target.global_position, Vector3.UP)