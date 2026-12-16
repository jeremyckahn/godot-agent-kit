extends Control
## Screen-center aim reticle ("the cursor"). High-contrast by design: a dark
## backing stroke under a bright core keeps it readable on any background,
## and the core/arm color switches to dev-yellow when something is targeted.

const ARM := 16.0     # length of each arm, px
const GAP := 7.0      # empty gap around the exact center, px
const WIDTH := 3.0    # bright core stroke width, px
const BACKING := 6.0  # dark backing stroke width (halo), px
const DOT := 2.0      # center dot radius, px

const IDLE_COLOR := Color(1.0, 1.0, 1.0, 0.95)
const TARGET_COLOR := Color(1.0, 0.8, 0.1, 0.98)

var _targeted := false

func _ready() -> void:
	mouse_filter = Control.MOUSE_FILTER_IGNORE
	# centered on screen regardless of window size (anchors + offsets)
	anchor_left = 0.5
	anchor_top = 0.5
	anchor_right = 0.5
	anchor_bottom = 0.5
	offset_left = -48.0
	offset_right = 48.0
	offset_top = -48.0
	offset_bottom = 48.0

func set_targeted(v: bool) -> void:
	if _targeted == v:
		return
	_targeted = v
	queue_redraw()

func _draw() -> void:
	var c := size / 2.0
	_seg(Vector2(c.x, c.y - GAP), Vector2(c.x, c.y - GAP - ARM))
	_seg(Vector2(c.x, c.y + GAP), Vector2(c.x, c.y + GAP + ARM))
	_seg(Vector2(c.x - GAP, c.y), Vector2(c.x - GAP - ARM, c.y))
	_seg(Vector2(c.x + GAP, c.y), Vector2(c.x + GAP + ARM, c.y))
	var core := TARGET_COLOR if _targeted else IDLE_COLOR
	draw_circle(c, DOT + 1.2, Color(0.0, 0.0, 0.0, 0.75))
	draw_circle(c, DOT, core)

func _seg(a: Vector2, b: Vector2) -> void:
	draw_line(a, b, Color(0.0, 0.0, 0.0, 0.75), BACKING)
	draw_line(a, b, TARGET_COLOR if _targeted else IDLE_COLOR, WIDTH)