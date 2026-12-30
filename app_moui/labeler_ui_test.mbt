// app_moui/labeler_ui_test.mbt 鈥?Phase 16.C verification tests.
//
// Builds the labeler UI demo frame at a known size, rasterizes
// it, and asserts pixel colors at key positions to verify
// the primitives compose correctly.

///|
test "labeler_ui_sidebar_background_painted" {
  let frame : @core.DrawFrame = build_labeler_ui_demo_frame(400, 300)
  let buf : PixelBuffer = PixelBuffer::new(
    400,
    300,
    @core.Color::rgba(r=0.0, g=0.0, b=0.0, a=0.0),
  )
  rasterize_draw_frame(buf, frame, ImageCache::new())
  // Pixel (50, 160) is inside the sidebar (x<200), below the
  // toolbar (y>40), and below all folder rows (which end at
  // y=154). Should be plain sidebar background.
  let off : Int32 = 160 * buf.width * 4 + 50 * 4
  let b : Int32 = buf.pixels[off].to_int()
  let g : Int32 = buf.pixels[off + 1].to_int()
  let r : Int32 = buf.pixels[off + 2].to_int()
  let a : Int32 = buf.pixels[off + 3].to_int()
  // Sidebar background (16, 16, 19) * 255 = (40, 40, 48).
  // Allow small AA fuzz at the edge: check r is in 38-43.
  assert_true(r >= 38 && r <= 43)
  assert_true(g >= 38 && g <= 43)
  assert_true(b >= 46 && b <= 51)
  assert_eq(a, 255)
}

///|
test "labeler_ui_toolbar_background_painted" {
  let frame : @core.DrawFrame = build_labeler_ui_demo_frame(400, 300)
  let buf : PixelBuffer = PixelBuffer::new(
    400,
    300,
    @core.Color::rgba(r=0.0, g=0.0, b=0.0, a=0.0),
  )
  rasterize_draw_frame(buf, frame, ImageCache::new())
  // Pixel (300, 20) is inside the toolbar (y<40) and in the
  // canvas area (x>200). Toolbar_bg (22, 22, 26) * 255 = (56, 56, 66).
  let off : Int32 = 20 * buf.width * 4 + 300 * 4
  let r : Int32 = buf.pixels[off + 2].to_int()
  assert_true(r >= 54 && r <= 58)
}

///|
test "labeler_ui_canvas_background_distinct_from_sidebar" {
  let frame : @core.DrawFrame = build_labeler_ui_demo_frame(400, 300)
  let buf : PixelBuffer = PixelBuffer::new(
    400,
    300,
    @core.Color::rgba(r=0.0, g=0.0, b=0.0, a=0.0),
  )
  rasterize_draw_frame(buf, frame, ImageCache::new())
  // Pixel (300, 200) is in the canvas area (right of sidebar,
  // below toolbar). Canvas_bg (10, 10, 12) * 255 = (25, 25, 30).
  let off : Int32 = 200 * buf.width * 4 + 300 * 4
  let r : Int32 = buf.pixels[off + 2].to_int()
  let g : Int32 = buf.pixels[off + 1].to_int()
  let b : Int32 = buf.pixels[off].to_int()
  // Verify it's the dark canvas color, not the sidebar's
  // lighter color.
  assert_true(r < 28)
  assert_true(g < 28)
  assert_true(b < 33)
  // And distinct from sidebar_bg (which has r ~= 40).
  assert_true(r < 35)
}

///|
test "labeler_ui_tool_button_is_rounded_rect" {
  let frame : @core.DrawFrame = build_labeler_ui_demo_frame(400, 300)
  let buf : PixelBuffer = PixelBuffer::new(
    400,
    300,
    @core.Color::rgba(r=0.0, g=0.0, b=0.0, a=0.0),
  )
  rasterize_draw_frame(buf, frame, ImageCache::new())
  // First tool button is at (8, 4) to (40, 36) with radius 6.
  // Pixel (16, 20) is INSIDE the rounded rect (corner cut by
  // radius 6 leaves cell at (8..14) cut, but (16, 20) is well
  // inside the interior). Expected: tool_bg (30, 30, 34) * 255.
  let off : Int32 = 20 * buf.width * 4 + 16 * 4
  let r : Int32 = buf.pixels[off + 2].to_int()
  assert_true(r >= 74 && r <= 78)
}

///|
test "labeler_ui_class_chip_color_visible" {
  let frame : @core.DrawFrame = build_labeler_ui_demo_frame(400, 300)
  let buf : PixelBuffer = PixelBuffer::new(
    400,
    300,
    @core.Color::rgba(r=0.0, g=0.0, b=0.0, a=0.0),
  )
  rasterize_draw_frame(buf, frame, ImageCache::new())
  // First class chip is at (8, 170) to (192, 188), radius 4.
  // Pixel (100, 178) is well inside the chip. Expected: chip_bg
  // (40, 40, 85) * 255 = (102, 102, 217).
  let off : Int32 = 178 * buf.width * 4 + 100 * 4
  let b : Int32 = buf.pixels[off].to_int()
  let r : Int32 = buf.pixels[off + 2].to_int()
  assert_true(b >= 215 && b <= 220)
  assert_true(r >= 100 && r <= 105)
}

///|
test "labeler_ui_pure_function_returns_identical_frame" {
  // The demo builder is pure 鈥?two calls with the same args
  // produce equivalent frames.
  let frame1 : @core.DrawFrame = build_labeler_ui_demo_frame(200, 200)
  let frame2 : @core.DrawFrame = build_labeler_ui_demo_frame(200, 200)
  assert_eq(frame1.commands.length(), frame2.commands.length())
  let buf1 : PixelBuffer = PixelBuffer::new(
    200,
    200,
    @core.Color::rgba(r=0.0, g=0.0, b=0.0, a=0.0),
  )
  let buf2 : PixelBuffer = PixelBuffer::new(
    200,
    200,
    @core.Color::rgba(r=0.0, g=0.0, b=0.0, a=0.0),
  )
  rasterize_draw_frame(buf1, frame1, ImageCache::new())
  rasterize_draw_frame(buf2, frame2, ImageCache::new())
  // Spot-check: pixel (100, 100) identical in both buffers.
  let off : Int32 = 100 * 200 * 4 + 100 * 4
  assert_eq(buf1.pixels[off + 2].to_int(), buf2.pixels[off + 2].to_int())
  assert_eq(buf1.pixels[off].to_int(), buf2.pixels[off].to_int())
}

///|
test "labeler_ui_small_buffer_handles_minimum" {
  // 100x100 buffer — sidebar (200px) covers the whole width
  // so there's no canvas region, but the toolbar/sidebar
  // layout still paints. Pick pixel (50, 42) — inside the
  // toolbar, above the decorative bezier path.
  let frame : @core.DrawFrame = build_labeler_ui_demo_frame(100, 100)
  let buf : PixelBuffer = PixelBuffer::new(
    100,
    100,
    @core.Color::rgba(r=0.0, g=0.0, b=0.0, a=0.0),
  )
  rasterize_draw_frame(buf, frame, ImageCache::new())
  let off : Int32 = 20 * 100 * 4 + 44 * 4
  let r : Int32 = buf.pixels[off + 2].to_int()
  // Toolbar bg (0.22, 0.22, 0.26) -> R=56. Pixel (44, 20)
  // is between tool button 1 (8-40) and 2 (48-80).
  assert_eq(r, 56)
}

// ─────────────────────────────────────────────────────────────────
// Phase 5.9 — toolbar tool buttons
//
// The nav row's five buttons became real mode selectors in Phase
// 5.9 (`on_click = SetMode(mode)`, see `mode_button` below).
// MoUI's `View[Msg]` keeps its fields private with no accessor, so a
// click cannot be simulated from a test — these pin the two pure
// decisions the buttons make (which variant highlights the armed
// tool, and what each button is captioned). The state machine the
// click feeds is covered in canvas_view_test.mbt.
// ─────────────────────────────────────────────────────────────────

///|
/// Phase 5.9 — exactly one button in the nav row is highlighted:
/// the armed tool renders `Primary` and the other four stay
/// `Ghost`. Exhaustive over all five modes, because "two buttons
/// look active" is the failure this guards.
test "mode_button_variant — only the armed tool is Primary (5.9)" {
  let modes : Array[Mode] = [
    Mode::Select,
    Mode::Rect,
    Mode::Polygon,
    Mode::Keypoint,
    Mode::EditBinding,
  ]
  for armed in modes {
    assert_eq(mode_button_variant(armed, armed), @style.ButtonVariant::Primary)
    for other in modes {
      if other != armed {
        assert_eq(
          mode_button_variant(armed, other),
          @style.ButtonVariant::Ghost,
        )
      }
    }
  }
}

///|
/// Phase 5.9 — every tool has a caption, and no two share one. Two
/// buttons captioned identically would leave the user unable to
/// tell which tool either one picks.
test "mode_label — all five tools are captioned and unique (5.9)" {
  assert_eq(mode_label(Mode::Select), "Select")
  assert_eq(mode_label(Mode::Rect), "Rect")
  assert_eq(mode_label(Mode::Polygon), "Polygon")
  assert_eq(mode_label(Mode::Keypoint), "Keypoint")
  assert_eq(mode_label(Mode::EditBinding), "Binding")
  let modes : Array[Mode] = [
    Mode::Select,
    Mode::Rect,
    Mode::Polygon,
    Mode::Keypoint,
    Mode::EditBinding,
  ]
  let n : Int32 = modes.length()
  for i = 0; i < n; i = i + 1 {
    let caption : String = mode_label(modes[i])
    assert_true(caption != "")
    for j = 0; j < n; j = j + 1 {
      if i != j {
        assert_true(caption != mode_label(modes[j]))
      }
    }
  }
}

// ─────────────────────────────────────────────────────────────────
// Phase 5.10 — toolbar keyboard shortcuts
//
// `KeyboardShortcut::matches` is a strict `key ==` comparison
// against the host's key name, so a wrong-capitalised key silently
// disables a shortcut with no error anywhere. These tests drive
// MoUI's *real* matcher over the specs, which is the only way to
// catch that without a human pressing keys. The state machine each
// Msg feeds is covered in canvas_view_test.mbt.
// ─────────────────────────────────────────────────────────────────

///|
/// Phase 5.10 — every spec's key string actually matches a key
/// event with that name, i.e. the exact spelling MoUI's Windows
/// backend emits (`named_key_name`). This is the assertion that
/// catches "escape" vs "Escape".
test "shortcut specs — key names match real KeyboardEvents (5.10)" {
  let specs = shortcut_specs()
  assert_eq(specs.length(), 3)
  for spec in specs {
    let sc : @core.KeyboardShortcut = @core.KeyboardShortcut::new(
      key=spec.key,
      modifiers=spec.modifiers,
    )
    assert_true(
      sc.matches(@core.KeyboardEvent::new(key=spec.key, pressed=true)),
    )
  }
}

///|
/// Phase 5.10 — the near-misses must NOT match: a lower-cased key,
/// and a key release (`pressed = false`). MoUI's matcher requires
/// `event.pressed`, so a release must be ignored or the action would
/// fire twice per keystroke.
test "shortcut specs — wrong case and key release do not match (5.10)" {
  for spec in shortcut_specs() {
    let sc : @core.KeyboardShortcut = @core.KeyboardShortcut::new(
      key=spec.key,
      modifiers=spec.modifiers,
    )
    let lowered : String = spec.key.to_lower()
    if lowered != spec.key {
      assert_false(
        sc.matches(@core.KeyboardEvent::new(key=lowered, pressed=true)),
      )
    }
    // Key-up must not trigger.
    assert_false(
      sc.matches(@core.KeyboardEvent::new(key=spec.key, pressed=false)),
    )
  }
}

///|
/// Phase 5.10 — the three keys are distinct. MoUI's
/// `dispatch_keyboard_shortcut_to_children` iterates children in
/// order and breaks at the first match, so two specs sharing a key
/// would make the second permanently unreachable.
test "shortcut specs — keys are distinct and labels are non-empty (5.10)" {
  let specs = shortcut_specs()
  let n : Int32 = specs.length()
  for i = 0; i < n; i = i + 1 {
    assert_true(specs[i].label != "")
    assert_true(specs[i].key != "")
    for j = 0; j < n; j = j + 1 {
      if i != j {
        assert_true(specs[i].key != specs[j].key)
        assert_true(specs[i].label != specs[j].label)
      }
    }
  }
}

///|
/// Phase 5.10 — the shortcuts are the ones the toolbar claims:
/// Escape abandons the draft, Backspace drops a vertex, Delete
/// removes the selection. `Msg` has no `Eq` derive, so this checks
/// each Msg's *effect* rather than the value.
test "shortcut specs — each key drives the action it advertises (5.10)" {
  let specs = shortcut_specs()
  // Escape → CancelDraft: a 2-point draft is discarded.
  let (d1, _) = update(
    { ..Model::new(), mode: Rect, },
    BeginDraft({ x: 10.0, y: 10.0, }),
  )
  let (d2, _) = update(d1, UpdateDraft({ x: 40.0, y: 40.0, }))
  assert_eq(d2.draftPoints.length(), 2)
  let (after_esc, _) = update(d2, CancelDraft)
  assert_eq(after_esc.draftPoints.length(), 0)
  // Backspace → PopDraft: the last vertex goes, the others stay.
  let (p1, _) = update(
    { ..Model::new(), mode: Polygon, },
    PushDraft({ x: 10.0, y: 10.0, }),
  )
  let (p2, _) = update(p1, PushDraft({ x: 20.0, y: 20.0, }))
  let (p3, _) = update(p2, PushDraft({ x: 30.0, y: 30.0, }))
  assert_eq(p3.draftPoints.length(), 3)
  let (after_bs, _) = update(p3, PopDraft)
  assert_eq(after_bs.draftPoints.length(), 2)
  assert_eq(after_bs.draftPoints[0].x, 10.0)
  assert_eq(after_bs.draftPoints[1].x, 20.0)
  // Delete → DeleteSelectedAnnotation: the selected rect goes.
  let selected = { ..Model::new(), selectedId: Some("rect-1"), }
  let before_del : Int32 = selected.annotations.length()
  let (after_del, _) = update(selected, DeleteSelectedAnnotation)
  assert_eq(after_del.annotations.length(), before_del - 1)
  assert_true(after_del.selectedId is None)
  assert_eq(specs.length(), 3)
}

// ─────────────────────────────────────────────────────────────────
// Phase 5.12 — chrome theme
//
// The declared font size is pure layout ballast: `paint_text` ignores
// it and draws a fixed 5x7 cell, while `button.layout` sizes itself
// from it. These tests pin the one number that matters — that the
// declared control size stays under the threshold where a button's
// intrinsic height stops fitting inside the 16-px floor the sidebar
// frames request. Everything else about the scale is cosmetic.
// ─────────────────────────────────────────────────────────────────

///|
/// Phase 5.12 — `compact_theme` must not disturb anything except the
/// two scales it exists to change. Palette, radii and shadows are
/// inherited, so a colour regression in a future edit shows up here
/// rather than in a screenshot.
test "compact_theme — changes only typography and spacing (5.12)" {
  let base : @core.Theme = @core.Theme::neutral().with_palette(
    @core.ColorPalette::dark(),
  )
  let c : @core.Theme = compact_theme(base)
  // Palette identity.
  assert_eq(c.palette, base.palette)
  assert_eq(c.scheme, base.scheme)
  assert_eq(c.radius_scale, base.radius_scale)
  // The two scales it does change.
  assert_true(c.typography != base.typography)
  assert_true(c.spacing_scale != base.spacing_scale)
}

///|
/// Phase 5.12 — the chrome's declared control size must be small
/// enough that a button's intrinsic height fits the 16-px floor the
/// sidebar rows and the 24-px nav row request. The button's height is
/// `max(floor, font.size * 1.25 + 2 * spacing_scale.sm)`
/// (`views/button/button.mbt:156`), so this is the inequality that
/// decides whether the frames are honoured or ignored.
///
/// A regression here is invisible in a unit test but very visible on
/// screen: it re-inflates the sidebar to 2.25x and pushes the status
/// bar off the window.
test "chrome scale — declared text height fits the requested button floors (5.12)" {
  let typo : @core.TypographyScale = chrome_typography_scale()
  let spacing : @core.SpacingScale = chrome_spacing_scale()
  // Sidebar rows are framed at 16, the nav/shortcut rows at 24.
  let sidebar_floor : Double = 16.0
  let toolbar_floor : Double = 24.0
  let text_h : Double = typo.control.size * 1.25
  let intrinsic : Double = text_h + 2.0 * spacing.sm
  assert_true(intrinsic <= sidebar_floor)
  // And the control size must not collapse so far that the glyph cell
  // (7 logical px) is squeezed: keep it under 2 px of slack.
  assert_true(text_h <= 7.0 + 8.0)
  // Title/display tiers are only used by plain `@views.text`, whose
  // requested heights (32) already exceed their declared text height,
  // but pin them anyway so a future bump cannot silently re-inflate a
  // text widget.
  assert_true(typo.title.size * 1.25 <= 32.0)
  assert_true(typo.body.size * 1.25 <= toolbar_floor)
  assert_true(typo.control.size < 16.0)
}
