//! Changes are staged in the dialog. Navigation discards staged preferences
//! and always goes through the same guard as the desktop shortcuts.
use super::{
    App, controls, egui, prefs,
    skin::{self, web},
    tr,
};
use egui::{Rect, RichText, Sense, Stroke, StrokeKind, Ui, vec2};
const LAYOUTS: [(u8, u8); 4] = [(64, 1), (35, 0), (48, 2), (48, 0)];
const SHORTCUTS: [(usize, &str, &str); 9] = [
    (23, "새 실행 · 홈", "New run · Home"),
    (24, "명령 팔레트  Ctrl+K", "Commands  Ctrl+K"),
    (
        21,
        "선택한 노드의 참여 CLI 열기",
        "Open selected participant",
    ),
    (15, "스킬 관리", "Skills"),
    (16, "개인 봇 · 자동화", "Bots and automation"),
    (17, "휴대폰 연결", "Phone pairing"),
    (18, "사용량 대시보드", "Usage dashboard"),
    (14, "현황 및 기기 관리", "Reports and devices"),
    (22, "버전 및 업데이트", "Version and updates"),
];
#[derive(Clone, Copy)]
pub(super) struct Options {
    english: bool,
    theme: usize,
    style: Option<usize>,
    changed: bool,
}
pub(super) fn layout() -> (u8, u8) {
    prefs::load("terminals")
        .and_then(|raw| serde_json::from_str::<serde_json::Value>(&raw).ok())
        .and_then(|v| {
            let split = u8::try_from(v["split"].as_u64()?).ok()?;
            let mode = u8::try_from(v["layout"].as_u64()?).ok()?;
            ((18..=78).contains(&split) && mode < 3).then_some((split, mode))
        })
        .unwrap_or(LAYOUTS[3])
}
fn select(ui: &mut Ui, text: &str, selected: bool, w: f32) -> bool {
    let c = web(ui);
    let button = ui.add(
        egui::Button::new(RichText::new(text).size(13.).color(if selected {
            c.primary
        } else {
            c.text
        }))
        .min_size(vec2(w, 36.))
        .fill(if selected { c.raised } else { c.panel })
        .stroke(Stroke::new(
            1_f32,
            if selected { c.primary } else { c.rule },
        )),
    );
    if selected {
        // A line mark also works on Linux machines without symbol fonts.
        let at = button.rect.left_center() + vec2(10., 0.);
        let brush = Stroke::new(1.6_f32, c.primary);
        ui.painter().line_segment([at, at + vec2(3., 3.)], brush);
        ui.painter()
            .line_segment([at + vec2(3., 3.), at + vec2(10., -5.)], brush);
    }
    button.clicked()
}
fn preset(ui: &mut Ui, index: usize, selected: bool, width: f32) -> bool {
    let c = web(ui);
    let (ko, en) = [
        ("캔버스 중심", "Canvas"),
        ("팀과 CLI", "Team and CLI"),
        ("리뷰와 기록", "Review"),
        ("기본 배치", "Default"),
    ][index];
    let label = tr(ko, en);
    let (area, r) = ui.allocate_exact_size(vec2(width, 56.), Sense::click());
    r.widget_info(|| egui::WidgetInfo::labeled(egui::WidgetType::Button, ui.is_enabled(), label));
    let p = ui.painter();
    p.rect(
        area,
        8.,
        if selected || r.hovered() {
            c.raised
        } else {
            c.panel
        },
        Stroke::new(
            1_f32,
            if selected || r.has_focus() {
                c.primary
            } else {
                c.rule
            },
        ),
        StrokeKind::Inside,
    );
    let pos = area.center_top() + vec2(-23., 8.);
    let (split, mode) = LAYOUTS[index];
    let x = f32::from(split) * 0.46;
    p.rect_filled(Rect::from_min_size(pos, vec2(x - 1., 18.)), 3., c.live);
    let rows = if mode == 2 { 1 } else { 2 };
    let cols = if mode == 1 { 1 } else { 2 };
    let size = vec2((46. - x) / cols as f32, 20. / rows as f32);
    for i in 0..cols {
        for j in 0..rows {
            p.rect_filled(
                Rect::from_min_size(
                    pos + vec2(x + 1., 0.) + size * vec2(i as f32, j as f32),
                    size - vec2(2., 2.),
                ),
                2.,
                c.primary,
            );
        }
    }
    p.text(
        area.center_top() + vec2(0., 41.),
        egui::Align2::CENTER_CENTER,
        label,
        egui::FontId::proportional(13.),
        if selected { c.primary } else { c.text },
    );
    r.on_hover_cursor(egui::CursorIcon::PointingHand).clicked()
}
impl App {
    pub(super) fn open_settings(&mut self) {
        self.terminal_focus = false;
        self.settings = Some(Options {
            english: prefs::english(),
            theme: if prefs::load("theme").as_deref() == Some("contrast") {
                2
            } else {
                usize::from(prefs::light())
            },
            style: LAYOUTS.iter().position(|v| *v == self.view.layout()),
            changed: false,
        });
    }
    pub(super) fn settings_panel(&mut self, ctx: &egui::Context) {
        let Some(mut draft) = self.settings.take() else {
            return;
        };
        let mut apply = false;
        let mut cancel = false;
        let mut go = None;
        let dialog = controls::modal(ctx, "preferences").show(ctx, |ui| {
            ui.set_width(604.);
            let c = web(ui);
            ui.horizontal(|ui| {
                ui.label(
                    RichText::new(tr("환경 설정", "Preferences"))
                        .size(19.)
                        .strong(),
                );
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.colored_label(c.meta, "DayDream   /   PC");
                });
            });
            ui.separator();
            egui::ScrollArea::vertical()
                .max_height((ctx.screen_rect().height() - 164.).max(250.))
                .show(ui, |ui| {
                    ui.horizontal(|ui| {
                        ui.allocate_ui_with_layout(
                            vec2(190., 36.),
                            egui::Layout::left_to_right(egui::Align::Center),
                            |ui| {
                                ui.strong(tr("언어", "Language"));
                            },
                        );
                        if select(ui, "한국어", !draft.english, 192.) {
                            draft.english = false
                        }
                        if select(ui, "English", draft.english, 192.) {
                            draft.english = true
                        }
                    });
                    ui.horizontal(|ui| {
                        ui.allocate_ui_with_layout(
                            vec2(190., 36.),
                            egui::Layout::left_to_right(egui::Align::Center),
                            |ui| {
                                ui.strong(tr("화면 테마", "Theme"));
                            },
                        );
                        for (i, label) in [
                            tr("어둡게", "Dark"),
                            tr("밝게", "Light"),
                            tr("높은 대비", "High contrast"),
                        ]
                        .into_iter()
                        .enumerate()
                        {
                            if select(ui, label, draft.theme == i, 126.) {
                                draft.theme = i;
                            }
                        }
                    });
                    ui.separator();
                    ui.strong(tr("라이브 스튜디오 배치", "Live studio layout"));
                    ui.horizontal(|ui| {
                        for i in 0..4 {
                            if preset(ui, i, draft.style == Some(i), 143.) {
                                draft.style = Some(i);
                                draft.changed = true;
                            }
                        }
                    });
                    ui.separator();
                    ui.strong(tr("바로 가기", "Shortcuts"));
                    for row in SHORTCUTS.chunks(3) {
                        ui.horizontal(|ui| {
                            for &(id, ko, en) in row {
                                if ui
                                    .add_sized(
                                        [192., 38.],
                                        egui::Button::new(RichText::new(tr(ko, en)).size(13.))
                                            .wrap(),
                                    )
                                    .clicked()
                                {
                                    go = Some(id);
                                }
                            }
                        });
                    }
                });
            ui.separator();
            ui.horizontal(|ui| {
                ui.colored_label(
                    c.meta,
                    RichText::new(tr("이 PC에 저장됩니다.", "Saved on this computer.")).size(12.),
                );
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    apply = ui
                        .add_sized(
                            [104., 36.],
                            egui::Button::new(
                                RichText::new(tr("적용", "Apply")).color(c.ink).strong(),
                            )
                            .fill(c.primary),
                        )
                        .clicked();
                    cancel = ui
                        .add_sized([100., 36.], egui::Button::new(tr("취소", "Cancel")))
                        .clicked();
                });
            });
        });
        if cancel || dialog.should_close() {
            return;
        }
        if let Some(i) = go {
            self.nav(i);
            return;
        }
        if apply {
            prefs::set_english(draft.english);
            prefs::set_light(draft.theme == 1);
            if draft.theme == 2 {
                prefs::save("theme", "contrast");
            }
            skin::apply_theme(ctx, draft.theme == 2);
            if draft.changed
                && let Some(i) = draft.style
            {
                let (split, mode) = LAYOUTS[i];
                self.view.configure(split, mode);
                crate::layouts::resized(split, mode);
                let mut json = prefs::load("terminals")
                    .and_then(|s| {
                        serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&s).ok()
                    })
                    .unwrap_or_default();
                json.insert("split".into(), split.into());
                json.insert("layout".into(), mode.into());
                prefs::save("terminals", &serde_json::Value::Object(json).to_string());
            }
        } else {
            self.settings = Some(draft);
        }
    }
}
