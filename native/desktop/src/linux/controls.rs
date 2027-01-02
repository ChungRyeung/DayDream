//! Web-sized input controls. Keep the controller's original value and choice
//! IDs intact, including paths, unknown models and confirmation prompts.
use super::{
    egui, prefs,
    skin::{mix, web},
    tr,
    work::Field,
};
use egui::{Frame, Margin, Response, RichText, ScrollArea, Stroke, StrokeKind, TextEdit, Ui, vec2};

fn ring(ui: &Ui, rect: egui::Rect, focus: bool) {
    let c = web(ui);
    if focus && ui.is_enabled() {
        ui.painter().rect_stroke(
            rect.expand(2.),
            9.,
            Stroke::new(2_f32, c.primary),
            StrokeKind::Outside,
        );
    }
}
fn style(ui: &mut Ui) {
    let c = web(ui);
    let v = &mut ui.visuals_mut().widgets;
    for (state, edge) in [
        (&mut v.inactive, c.outline),
        (&mut v.hovered, c.text),
        (&mut v.active, c.primary),
        (&mut v.open, c.primary),
    ] {
        state.bg_stroke = Stroke::new(1_f32, edge);
        state.fg_stroke = Stroke::new(1.2_f32, c.text);
        state.bg_fill = c.field;
        state.weak_bg_fill = c.field;
        state.corner_radius = 8.into();
    }
    ui.spacing_mut().interact_size.y = 38.;
}
pub(super) fn input(ui: &mut Ui, value: &mut String, hint: &str, mono: bool) -> Response {
    ui.scope(|ui| {
        style(ui);
        let c = web(ui);
        let r = ui.add(
            TextEdit::singleline(value)
                .desired_width(f32::INFINITY)
                .min_size(vec2(0., 38.))
                .vertical_align(egui::Align::Center)
                .font(if mono {
                    egui::FontId::monospace(13.)
                } else {
                    egui::FontId::proportional(13.)
                })
                .margin(Margin::symmetric(10, 8))
                .hint_text(RichText::new(hint).color(c.meta))
                .text_color(c.text),
        );
        ring(ui, r.rect, r.has_focus());
        r
    })
    .inner
}
pub(super) fn textarea(ui: &mut Ui, value: &mut String, hint: &str, mono: bool, rows: usize) {
    let c = web(ui);
    let key = ui.next_auto_id().with("textarea-height");
    let limit = (ui.ctx().screen_rect().height() * 0.38).max(70.);
    let h = ui
        .data(|d| d.get_temp::<f32>(key))
        .unwrap_or(21. * rows as f32 + 18.)
        .clamp(56., limit);
    let b = Frame::NONE
        .fill(c.field)
        .corner_radius(8)
        .inner_margin(Margin::symmetric(10, 8))
        .show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            ScrollArea::vertical()
                .id_salt(key)
                .min_scrolled_height(28.)
                .max_height(h - 16.)
                .drag_to_scroll(false)
                .auto_shrink([false, false])
                .show(ui, |ui| {
                    ui.add(
                        TextEdit::multiline(value)
                            .font(if mono {
                                egui::FontId::monospace(13.)
                            } else {
                                egui::FontId::proportional(13.)
                            })
                            .desired_width(f32::INFINITY)
                            .desired_rows(rows)
                            .min_size(vec2(0., h - 16.))
                            .frame(false)
                            .margin(0)
                            .hint_text(RichText::new(hint).color(c.meta))
                            .text_color(c.text),
                    )
                })
                .inner
        });
    let rect = b.response.rect;
    let p = ui.painter();
    let edge = if b.inner.has_focus() {
        c.primary
    } else if ui.rect_contains_pointer(rect) {
        c.text
    } else {
        c.outline
    };
    p.rect_stroke(rect, 8., Stroke::new(1_f32, edge), StrokeKind::Inside);
    ring(ui, rect, b.inner.has_focus());
    let end = rect.right_bottom() - vec2(4., 4.);
    for k in [4., 8.] {
        p.line_segment(
            [end - vec2(k, 0.), end - vec2(0., k)],
            Stroke::new(1_f32, c.meta),
        );
    }
    let resize = ui
        .interact(
            egui::Rect::from_min_max(end - vec2(12., 11.), end),
            key.with("grab"),
            egui::Sense::drag(),
        )
        .on_hover_cursor(egui::CursorIcon::ResizeVertical);
    if resize.dragged() {
        ui.data_mut(|d| d.insert_temp(key, (h + resize.drag_delta().y).clamp(56., limit)));
    }
}
fn matches(label: &str, filter: &str) -> bool {
    filter.is_empty()
        || label.to_lowercase().contains(filter)
        || prefs::label(label).to_lowercase().contains(filter)
}
pub(super) fn select(ui: &mut Ui, field: &Field, value: &mut String, index: usize, compact: bool) {
    let shown = field
        .choices
        .iter()
        .find(|(_, v)| v == value)
        .map(|(k, _)| k.as_str())
        .unwrap_or("");
    let width = ui.available_width();
    ui.push_id(("choice", index), |ui| {
        let c = web(ui);
        style(ui);
        ui.spacing_mut().button_padding = vec2(10., if compact { 5. } else { 8. });
        ui.spacing_mut().interact_size.y = if compact { 30. } else { 38. };
        let id = ui.id().with("query");
        let display = prefs::label(shown);
        let r = egui::ComboBox::from_id_salt(index)
            .width(width)
            .height(320.)
            .truncate()
            .close_behavior(egui::popup::PopupCloseBehavior::CloseOnClickOutside)
            .selected_text(RichText::new(display).size(13.).color(c.text))
            .show_ui(ui, |ui| {
                let w = (width - 14.)
                    .max(148.)
                    .min(ui.ctx().screen_rect().width() * 0.65);
                ui.set_width(w);
                ui.spacing_mut().item_spacing.y = 3.;
                ui.spacing_mut().interact_size.y = 30.;
                ui.spacing_mut().button_padding = vec2(8., 5.);
                ui.style_mut().wrap_mode = Some(egui::TextWrapMode::Wrap);
                let mut filter = String::new();
                if field.choices.len() > 8 {
                    filter = ui.data_mut(|d| d.get_temp::<String>(id).unwrap_or_default());
                    let res = input(ui, &mut filter, tr("목록 검색", "Filter options"), false);
                    if res.changed() {
                        ui.data_mut(|d| d.insert_temp(id, filter.clone()));
                    }
                    filter = filter.trim().to_lowercase();
                    ui.separator();
                }
                let mut count = 0;
                for (label, key) in &field.choices {
                    if !matches(label, &filter) {
                        continue;
                    }
                    count += 1;
                    let active = value == key;
                    let r = ui.add_sized(
                        [w, 32.],
                        egui::Button::new(
                            RichText::new(prefs::label(label))
                                .size(13.)
                                .color(if active { c.primary } else { c.text }),
                        )
                        .wrap()
                        .fill(if active {
                            mix(c.panel, c.primary, 14)
                        } else {
                            c.panel
                        })
                        .stroke(Stroke::NONE),
                    );
                    if r.hovered() || r.has_focus() {
                        ui.painter().rect_stroke(
                            r.rect,
                            7.,
                            Stroke::new(1_f32, c.primary),
                            StrokeKind::Inside,
                        );
                    }
                    if r.clicked() {
                        value.clone_from(key);
                        ui.memory_mut(|m| m.close_popup());
                    }
                }
                if count == 0 {
                    ui.weak(tr("검색 결과 없음", "No matches"));
                }
            });
        if r.inner.is_none() {
            ui.data_mut(|d| d.remove::<String>(id));
        }
        ring(ui, r.response.rect, r.response.has_focus());
        r.response.on_hover_text(display);
    });
}
pub(super) fn toggle(ui: &mut Ui, f: &Field, value: &mut String) -> bool {
    if f.choices.len() != 2 {
        return false;
    }
    let pair = f
        .choices
        .iter()
        .find(|(_, k)| k == "true")
        .zip(f.choices.iter().find(|(_, k)| k == "false"));
    let Some(((yes, _), (no, _))) = pair else {
        return false;
    };
    if !matches!(value.as_str(), "true" | "false") {
        return false;
    }
    let c = web(ui);
    let mut on = value == "true";
    ui.scope(|ui| {
        ui.spacing_mut().icon_width = 15.;
        ui.spacing_mut().icon_width_inner = 11.;
        if ui
            .checkbox(
                &mut on,
                RichText::new(prefs::label(yes)).size(13.).color(c.text),
            )
            .changed()
        {
            *value = on.to_string();
        }
        ui.colored_label(
            if on { c.ok } else { c.secondary },
            RichText::new(prefs::label(if on { yes } else { no })).size(12.),
        );
    });
    true
}
pub(super) fn modal(ctx: &egui::Context, key: &str) -> egui::Modal {
    let v = ctx.style().visuals.clone();
    egui::Modal::new(egui::Id::new(key))
        .frame(
            Frame::popup(&ctx.style())
                .fill(v.window_fill)
                .stroke(v.window_stroke)
                .corner_radius(16)
                .inner_margin(20),
        )
        .backdrop_color(egui::Color32::from_rgba_unmultiplied(8, 9, 11, 156))
}
