extends CanvasLayer
## Agent HUD for dev mode: what you're pointing at + the last agent action.
## PointPrompt creates and configures this (sets .provider/.api/texts before
## add_child); usable standalone too.
##
## Every size goes through px()/fs(), which multiply by UI_SCALE — bump that
## one constant to rescale the whole HUD while staying vector-sharp (real
## font sizes and layout metrics, never a bitmap upscale).

const UI_SCALE := 2.0

var provider = null  ## node exposing selection_info() -> Dictionary
var api = null       ## AgentAPI bridge (optional; shows last_result)
var title_text := "DEVELOPER MODE"
var hint_text := "Describe a change in the agent chat, or point at an object and ask."

var _sel_label: Label
var _cmd_label: Label

func _ready() -> void:
	# NOTE: initial visibility is owned by the creator (PointPrompt sets
	# .visible at construction) — _ready must NOT clobber it, because the
	# creator parents this layer to the root Window deferred, so _ready
	# fires after the creator (and any early toggle_dev) has run.
	var sb := StyleBoxFlat.new()
	sb.bg_color = Color(0.07, 0.08, 0.1, 0.88)
	sb.corner_radius_top_left = px(10)
	sb.corner_radius_top_right = px(10)
	sb.corner_radius_bottom_left = px(10)
	sb.corner_radius_bottom_right = px(10)
	sb.content_margin_left = px(16)
	sb.content_margin_right = px(16)
	sb.content_margin_top = px(12)
	sb.content_margin_bottom = px(12)
	var panel := PanelContainer.new()
	panel.add_theme_stylebox_override("panel", sb)
	panel.anchor_left = 0.0
	panel.anchor_top = 1.0
	panel.anchor_right = 0.0
	panel.anchor_bottom = 1.0
	panel.offset_left = px(16)
	panel.offset_top = -px(170)
	panel.offset_right = px(500)
	panel.offset_bottom = -px(16)
	var vb := VBoxContainer.new()
	vb.add_theme_constant_override("separation", int(px(8)))
	panel.add_child(vb)
	var title := Label.new()
	title.text = title_text
	title.add_theme_color_override("font_color", Color(1.0, 0.85, 0.2))
	title.add_theme_font_size_override("font_size", fs(20))
	vb.add_child(title)
	var mode := Label.new()
	mode.text = hint_text
	mode.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	mode.add_theme_font_size_override("font_size", fs(13))
	vb.add_child(mode)
	_sel_label = Label.new()
	_sel_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_sel_label.add_theme_font_size_override("font_size", fs(15))
	vb.add_child(_sel_label)
	_cmd_label = Label.new()
	_cmd_label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	_cmd_label.add_theme_font_size_override("font_size", fs(12))
	_cmd_label.add_theme_color_override("font_color", Color(0.6, 0.9, 0.6))
	vb.add_child(_cmd_label)
	add_child(panel)

func _process(_delta: float) -> void:
	if not visible:
		return
	if provider != null and provider.has_method("selection_info"):
		var info: Dictionary = provider.selection_info()
		if info.is_empty():
			_sel_label.text = "pointing at: — (aim at an object)"
		else:
			_sel_label.text = "pointing at: %s  (%s)  pos %s" % [info.path, info.type, str(info.position)]
	if api != null:
		_cmd_label.text = "last agent action: %s" % JSON.stringify(api.last_result)

func px(v: float) -> float:
	return v * UI_SCALE

func fs(v: int) -> int:
	return int(round(v * UI_SCALE))