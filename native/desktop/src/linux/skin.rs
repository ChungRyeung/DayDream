//! DayDream's desktop surfaces share the color roles and sizing of web/styles.css.
//! Keep the canvas, forms, popovers, charts and terminal chrome in one theme.
use super::{egui, prefs};
use egui::{
    Align2, Color32, FontId, Frame, Pos2, Rect, RichText, Sense, Stroke, StrokeKind, Ui, vec2,
};

#[derive(Clone, Copy)]
pub(super) struct Palette {
    pub base: Color32,
    pub panel: Color32,
    pub raised: Color32,
    pub nav: Color32,
    pub field: Color32,
    pub line: Color32,
    pub rule: Color32,
    pub outline: Color32,
    pub text: Color32,
    pub secondary: Color32,
    pub meta: Color32,
    pub bad: Color32,
    pub ok: Color32,
    pub ask: Color32,
    pub live: Color32,
    pub violet: Color32,
    pub primary: Color32,
    pub ink: Color32,
}
pub(super) fn rgb(c: u32) -> Color32 {
    let [_, r, g, b] = c.to_be_bytes();
    Color32::from_rgb(r, g, b)
}
pub(super) fn mix(base: Color32, accent: Color32, t: u8) -> Color32 {
    let blend = |a: u8, b: u8| {
        ((u16::from(a) * u16::from(100 - t) + u16::from(b) * u16::from(t)) / 100) as u8
    };
    Color32::from_rgb(
        blend(base.r(), accent.r()),
        blend(base.g(), accent.g()),
        blend(base.b(), accent.b()),
    )
}
fn palette(dark: bool) -> Palette {
    let tone = |day, night| rgb(if dark { night } else { day });
    Palette {
        base: tone(0xffffff, 0x17181a),
        panel: tone(0xf8f8f9, 0x1e1f22),
        raised: tone(0xeff0f3, 0x26282b),
        nav: tone(0xf3f4f5, 0x151618),
        field: tone(0xffffff, 0x1a1b1e),
        line: tone(0xe0e1e5, 0x34363b),
        rule: tone(0xced0d5, 0x44464d),
        outline: tone(0x777880, 0x7d8087),
        text: tone(0x18181b, 0xecedef),
        secondary: tone(0x45454c, 0xbcbfc5),
        meta: tone(0x5e5e66, 0xa0a4ab),
        bad: tone(0xb42318, 0xff8f87),
        ok: tone(0x106344, 0x80dcbc),
        ask: tone(0x925307, 0xefbf78),
        live: tone(0x285da5, 0x98bdf5),
        violet: tone(0x734bb2, 0xc6a6fe),
        primary: tone(0x14614b, 0xa5e4cf),
        ink: tone(0xffffff, 0x112720),
    }
}
pub(super) fn web(ui: &Ui) -> Palette {
    if ui.visuals().window_fill == Color32::BLACK {
        contrast()
    } else {
        palette(ui.visuals().dark_mode)
    }
}
fn contrast() -> Palette {
    Palette {
        base: Color32::BLACK,
        panel: Color32::BLACK,
        nav: Color32::BLACK,
        field: Color32::BLACK,
        raised: rgb(0x222222),
        text: Color32::WHITE,
        secondary: Color32::WHITE,
        meta: rgb(0xe8e8e8),
        line: rgb(0x969696),
        rule: rgb(0xcfcfcf),
        outline: Color32::WHITE,
        primary: rgb(0x99ffe1),
        ink: Color32::BLACK,
        ..palette(true)
    }
}
pub(super) fn theme(ctx: &egui::Context) {
    apply_theme(ctx, prefs::load("theme").as_deref() == Some("contrast"))
}
pub(super) fn apply_theme(ctx: &egui::Context, high: bool) {
    use egui::{CornerRadius, TextStyle};
    let dark = high || !prefs::light();
    let c = if high { contrast() } else { palette(dark) };
    let mut v = if dark {
        egui::Visuals::dark()
    } else {
        egui::Visuals::light()
    };
    v.panel_fill = c.base;
    v.window_fill = c.panel;
    v.window_stroke = Stroke::new(1_f32, c.rule);
    v.window_corner_radius = CornerRadius::same(12);
    v.menu_corner_radius = CornerRadius::same(9);
    v.extreme_bg_color = c.field;
    v.code_bg_color = c.nav;
    v.faint_bg_color = mix(c.base, c.raised, 55);
    v.selection.bg_fill = mix(c.panel, c.primary, 20);
    v.selection.stroke = Stroke::new(1_f32, c.primary);
    v.hyperlink_color = c.live;
    v.warn_fg_color = c.ask;
    v.error_fg_color = c.bad;
    let w = &mut v.widgets;
    for (state, fill, line, fg) in [
        (&mut w.noninteractive, c.panel, c.line, c.text),
        (&mut w.inactive, c.raised, c.rule, c.secondary),
        (&mut w.hovered, mix(c.raised, c.text, 7), c.outline, c.text),
        (
            &mut w.active,
            mix(c.raised, c.primary, 14),
            c.primary,
            c.primary,
        ),
        (&mut w.open, mix(c.panel, c.primary, 12), c.primary, c.text),
    ] {
        state.bg_fill = fill;
        state.weak_bg_fill = fill;
        state.bg_stroke = Stroke::new(1_f32, line);
        state.fg_stroke = Stroke::new(1.4_f32, fg);
        state.corner_radius = CornerRadius::same(7);
        state.expansion = 0.;
    }
    ctx.set_visuals(v);
    ctx.style_mut(|s| {
        s.text_styles
            .insert(TextStyle::Heading, FontId::proportional(16.));
        s.text_styles
            .insert(TextStyle::Body, FontId::proportional(14.));
        s.text_styles
            .insert(TextStyle::Button, FontId::proportional(13.));
        s.text_styles
            .insert(TextStyle::Small, FontId::proportional(12.));
        s.text_styles
            .insert(TextStyle::Monospace, FontId::monospace(13.));
        s.spacing.button_padding = vec2(9., 5.);
        s.spacing.item_spacing = vec2(7., 8.);
        s.spacing.interact_size.y = 30.;
        s.spacing.text_edit_width = 190.;
        s.spacing.combo_width = 96.;
        s.spacing.window_margin = egui::Margin::same(16);
        s.interaction.tooltip_delay = 0.35;
    });
}
pub(super) fn card(ui: &Ui, margin: i8) -> Frame {
    let c = web(ui);
    Frame::NONE
        .fill(mix(c.panel, c.raised, 35))
        .inner_margin(margin)
        .stroke(Stroke::new(1_f32, c.line))
        .corner_radius(12)
}
pub(super) fn primary(ui: &mut Ui, label: &str) -> egui::Response {
    let c = web(ui);
    ui.add(
        egui::Button::new(RichText::new(label).color(c.ink).strong())
            .fill(c.primary)
            .stroke(Stroke::NONE)
            .min_size(vec2(0., 32.)),
    )
}
pub(super) fn tab(ui: &mut Ui, label: &str, on: bool) -> egui::Response {
    let c = web(ui);
    let tone = if on { c.primary } else { c.secondary };
    ui.add(
        egui::Button::new(RichText::new(label).color(tone).size(12.).strong())
            .selected(on)
            .min_size(vec2(0., 28.)),
    )
}
pub(super) fn logo(ui: &mut Ui, size: f32) {
    let (r, _) = ui.allocate_exact_size(vec2(size, size), Sense::hover());
    let p = ui.painter();
    let ink = rgb(0x222529);
    let paper = rgb(0xf0f1ed);
    p.rect_filled(r, size * 0.23, ink);
    let at = |x: f32, y: f32| r.min + size * vec2(x, y);
    p.rect_filled(Rect::from_min_max(at(0.23, 0.18), at(0.5, 0.82)), 0., paper);
    p.circle_filled(r.center(), size * 0.32, paper);
    for dx in [-1., 1.] {
        for dy in [-1., 1.] {
            p.add(egui::Shape::convex_polygon(
                vec![
                    r.center(),
                    at(0.5 + 0.23 * dx, 0.5),
                    at(0.5 + 0.062 * dx, 0.5 + 0.062 * dy),
                    at(0.5, 0.5 + 0.23 * dy),
                ],
                ink,
                Stroke::NONE,
            ));
        }
    }
}
/// Draw line icons at a fixed size without depending on an installed symbol font.
pub(super) fn rail_icon(ui: &mut Ui, nav: usize, label: &str) -> egui::Response {
    let c = web(ui);
    let (r, resp) = ui.allocate_exact_size(vec2(37., 37.), Sense::click());
    resp.widget_info(|| {
        egui::WidgetInfo::labeled(egui::WidgetType::Button, ui.is_enabled(), label)
    });
    let p = ui.painter();
    let active = nav == 23;
    let tone = if active { c.text } else { c.secondary };
    if active || resp.hovered() || resp.has_focus() {
        p.rect(
            r,
            10.,
            c.raised,
            Stroke::new(1_f32, if resp.has_focus() { c.primary } else { c.rule }),
            StrokeKind::Inside,
        );
    }
    let pt = |x: i32, y: i32| r.center() + vec2((x - 10) as f32, (y - 10) as f32);
    let stroke = Stroke::new(1.45_f32, tone);
    let line = |x, y, a, b| {
        p.line_segment([pt(x, y), pt(a, b)], stroke);
    };
    let outline = |x, y, a, b| {
        p.rect_stroke(
            Rect::from_min_max(pt(x, y), pt(a, b)),
            2.,
            stroke,
            StrokeKind::Middle,
        );
    };
    match nav {
        23 => {
            line(3, 10, 17, 10);
            line(10, 3, 10, 17);
        }
        7 => {
            outline(1, 2, 7, 8);
            outline(13, 2, 19, 8);
            outline(7, 13, 13, 19);
            line(4, 8, 4, 10);
            line(4, 10, 16, 10);
            line(16, 10, 16, 8);
            line(10, 10, 10, 13);
        }
        6 => {
            outline(1, 3, 19, 17);
            line(5, 7, 8, 10);
            line(8, 10, 5, 13);
            line(11, 13, 15, 13);
        }
        20 => {
            for x in [2, 12] {
                for y in [2, 12] {
                    outline(x, y, x + 6, y + 6);
                }
            }
        }
        18 => {
            line(2, 2, 2, 18);
            line(2, 18, 18, 18);
            for (x, y) in [(6, 9), (11, 3), (16, 7)] {
                line(x, y, x, 14);
            }
        }
        15 => {
            for y in [5, 10, 15] {
                line(1, y, 10, y + 4);
                line(10, y + 4, 19, y);
            }
            line(1, 5, 10, 1);
            line(10, 1, 19, 5);
        }
        16 => {
            outline(2, 6, 18, 18);
            line(10, 2, 10, 6);
            line(6, 10, 6, 13);
            line(14, 10, 14, 13);
        }
        17 => {
            outline(5, 1, 15, 19);
            line(9, 16, 11, 16);
        }
        5 => {
            outline(1, 3, 19, 7);
            outline(3, 7, 17, 17);
            line(8, 11, 12, 11);
        }
        _ => {
            p.circle_stroke(r.center(), 8.5, stroke);
            p.text(
                r.center(),
                Align2::CENTER_CENTER,
                "?",
                FontId::proportional(14.),
                tone,
            );
        }
    }
    resp.on_hover_text(label)
        .on_hover_cursor(egui::CursorIcon::PointingHand)
}
pub(super) fn line_text(p: &egui::Painter, rect: Rect, text: &str, font: FontId, color: Color32) {
    if rect.width() <= 2. {
        return;
    }
    let galley = p.layout_job(egui::text::LayoutJob {
        wrap: egui::text::TextWrapping {
            max_width: rect.width(),
            max_rows: 1,
            break_anywhere: true,
            ..Default::default()
        },
        ..egui::text::LayoutJob::simple_singleline(text.replace(['\n', '\r'], " "), font, color)
    });
    p.galley(
        Pos2::new(rect.left(), rect.center().y - galley.size().y / 2.),
        galley,
        color,
    );
}
