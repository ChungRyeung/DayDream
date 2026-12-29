//! Native version of the web launch page. Every operation goes through the
//! current revision's form. Editing or rendering never queries a provider.
use super::{
    App, RichText, ScrollArea, Ui, controls, egui, folders, prefs,
    skin::{self, mix, web},
    tr,
};
use egui::{Frame, Margin, Stroke, vec2};

fn bar(ui: &mut Ui, title: &str, extras: impl FnOnce(&mut Ui)) {
    let c = web(ui);
    Frame::NONE
        .inner_margin(Margin::symmetric(14, 0))
        .show(ui, |ui| {
            ui.set_min_width(ui.available_width());
            ui.allocate_ui_with_layout(
                vec2(ui.available_width(), 57.),
                egui::Layout::left_to_right(egui::Align::Center),
                |ui| {
                    ui.label(RichText::new(title).strong().size(16.));
                    ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), extras);
                },
            );
        });
    let (line, _) = ui.allocate_exact_size(vec2(ui.available_width(), 1.), egui::Sense::hover());
    ui.painter().rect_filled(line, 0., c.line);
}
fn section(ui: &mut Ui) {
    ui.add_space(8.);
    ui.separator();
    ui.add_space(5.);
}
fn paths(ui: &mut Ui, label: &str, text: &mut String) {
    ui.label(RichText::new(label).size(13.).strong());
    controls::textarea(
        ui,
        text,
        tr("한 줄에 한 경로", "One path per line"),
        true,
        3,
    );
}
impl App {
    pub(super) fn is_compose(&self) -> bool {
        self.form.title == "새 실행"
            && self.form.fields.len() == 10
            && self.form.actions.len() >= 10
    }
    fn rail(&mut self, ui: &mut Ui) {
        ScrollArea::vertical().id_salt("rail").show(ui, |ui| {
            ui.vertical_centered(|ui| {
                ui.add_space(12.);
                skin::logo(ui, 32.);
                ui.add_space(8.);
                for (i, ko, en) in [
                    (23, "새 실행", "New run"),
                    (6, "라이브 스튜디오", "Live studio"),
                    (7, "캔버스", "Canvas"),
                    (20, "프로젝트", "Projects"),
                    (5, "보관함", "Library"),
                    (18, "사용량", "Usage"),
                    (15, "스킬", "Skills"),
                    (16, "개인 봇", "Bots"),
                    (17, "휴대폰 연결", "Mobile"),
                    (11, "도움말", "Help"),
                ] {
                    if skin::rail_icon(ui, i, tr(ko, en)).clicked() {
                        self.nav(i);
                    }
                }
                ui.menu_button("•••", |ui| self.options(ui));
            });
        });
    }
    fn history(&mut self, ui: &mut Ui) {
        let c = web(ui);
        bar(ui, tr("실행", "Runs"), |ui| {
            if ui
                .button("↻")
                .on_hover_text(tr("실행 목록 갱신", "Refresh runs"))
                .clicked()
            {
                self.act(5)
            }
        });
        Frame::NONE
            .inner_margin(Margin::symmetric(11, 8))
            .show(ui, |ui| {
                let response = controls::input(
                    ui,
                    &mut self.values[9],
                    tr("실행 찾기", "Search runs"),
                    false,
                );
                if response.lost_focus() && ui.input(|i| i.key_pressed(egui::Key::Enter)) {
                    self.act(5);
                }
                if ui
                    .add(
                        egui::Button::new(
                            RichText::new(tr("새 실행     ·     초안", "New run     ·     Draft"))
                                .strong(),
                        )
                        .min_size(vec2(ui.available_width(), 39.))
                        .fill(c.raised)
                        .stroke(Stroke::new(1_f32, c.rule)),
                    )
                    .clicked()
                {
                    self.home_runs = false;
                }
                ui.add_space(5.);
                ui.small(tr("최근 실행", "Recent runs"));
                let query = self.values[9].trim().to_lowercase();
                let mut pick = None;
                ScrollArea::vertical().id_salt("run-index").show(ui, |ui| {
                    let mut count = 0;
                    for (label, id) in &self.form.fields[8].choices {
                        if id.is_empty() || id == "-" || !label.to_lowercase().contains(&query) {
                            continue;
                        }
                        count += 1;
                        let active = &self.values[8] == id;
                        let selected = ui.add(
                            egui::Button::new(RichText::new(label).size(13.))
                                .min_size(vec2(ui.available_width(), 39.))
                                .stroke(Stroke::NONE)
                                .fill(if active { c.raised } else { c.panel })
                                .wrap(),
                        );
                        if selected.clicked() {
                            pick = Some(id.clone());
                        }
                    }
                    if count == 0 {
                        ui.add_space(16.);
                        ui.vertical_centered(|ui| {
                            ui.weak(tr(
                                "최근 실행을 불러와 확인하세요.",
                                "Load recent runs to see them here.",
                            ));
                            if ui.button(tr("목록 불러오기", "Load runs")).clicked() {
                                self.act(5);
                            }
                        });
                    }
                });
                if let Some(id) = pick {
                    self.values[8] = id;
                    self.act(4);
                }
            });
    }
    fn assignments(&mut self, ui: &mut Ui) {
        let c = web(ui);
        bar(ui, tr("역할 배정", "Assign roles"), |ui| {
            if ui.button(tr("캔버스", "Canvas")).clicked() {
                self.act(0);
            }
        });
        ScrollArea::vertical().id_salt("role-index").show(ui, |ui| {
            Frame::NONE.inner_margin(16).show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.strong(tr("실행 범위", "Run scope"));
                self.choice(ui, 5);
                ui.strong(tr("모델 허용 범위", "Model access"));
                self.choice(ui, 6);
                section(ui);
                let roles = &self.form.fields[7].choices;
                let mut edit = None;
                for (i, (label, id)) in roles.iter().enumerate() {
                    if id.is_empty() || id == "-" {
                        ui.weak(label);
                        continue;
                    }
                    let active = *id == self.values[7];
                    let tone = [c.live, c.ok, c.violet, mix(c.violet, c.bad, 54)][i % 4];
                    let result = skin::card(ui, 12)
                        .stroke(Stroke::new(1_f32, if active { c.primary } else { c.line }))
                        .show(ui, |ui| {
                            ui.set_min_width(ui.available_width());
                            let (role, model) =
                                label.split_once(" · ").unwrap_or((label.as_str(), ""));
                            ui.horizontal(|ui| {
                                ui.colored_label(tone, "●");
                                ui.add(
                                    egui::Label::new(RichText::new(prefs::label(role)).strong())
                                        .truncate(),
                                );
                            });
                            if !model.is_empty() {
                                ui.label(RichText::new(model).size(13.).color(c.secondary));
                            }
                            if ui
                                .button(tr("역할 및 모델 편집 →", "Edit role and model →"))
                                .clicked()
                            {
                                edit = Some(id.clone());
                            }
                        });
                    let r = ui.interact(
                        result.response.rect,
                        ui.id().with(("role", id)),
                        egui::Sense::click(),
                    );
                    if r.clicked() {
                        edit = Some(id.clone());
                    }
                }
                if let Some(id) = edit {
                    self.values[7] = id;
                    self.act(3);
                }
                if ui.button(tr("전체 캔버스 보기", "Resume canvas")).clicked() {
                    self.act(8);
                }
            });
        });
    }
    fn launch(&mut self, ui: &mut Ui) {
        let c = web(ui);
        ui.horizontal_wrapped(|ui| {
            if ui.button(tr("첫 실행 안내", "Quick start")).clicked() {
                self.nav(11)
            }
            if ui.button(tr("프로젝트 결정·업무", "Projects")).clicked() {
                self.nav(20)
            }
            if ui
                .button(tr("사용량 대시보드", "Usage dashboard"))
                .clicked()
            {
                self.nav(18)
            }
        });
        if !self.form.text.is_empty() {
            ui.label(RichText::new(&self.form.text).color(c.secondary).size(13.));
        }
        ui.add_space(7.);
        ui.horizontal_wrapped(|ui| {
            ui.strong(tr("작업 방식", "Workflow"));
            if ui.button(tr("비용 계획", "Budget")).clicked() {
                self.act(6);
            }
        });
        ui.horizontal_wrapped(|ui| {
            for (ko, en, id) in [
                ("현재 초안", "Current draft", "current"),
                ("구현 + 테스트", "Code + test", "web/fix-and-test"),
                ("후보 비교", "Compare", "web/best-of-n"),
                ("파일 리뷰", "Review", "web/local-to-review"),
                ("계획 + 구현", "Plan + code", "web/plan-and-code"),
                ("로컬 팀", "Local team", "local"),
            ] {
                if self.form.fields[0].choices.iter().any(|(_, k)| k == id)
                    && skin::tab(ui, tr(ko, en), self.values[0] == id).clicked()
                {
                    self.values[0] = id.into();
                }
            }
        });
        self.choice(ui, 0);
        if self.values[0] != "current" {
            ui.horizontal_wrapped(|ui| {
                if skin::primary(ui, tr("선택한 방식 적용", "Apply workflow")).clicked() {
                    self.act(7);
                }
                ui.colored_label(
                    c.ask,
                    tr("적용 후 역할이 갱신됩니다.", "Apply to update the roles."),
                );
            });
        }
        section(ui);
        ui.horizontal_wrapped(|ui| {
            ui.strong(tr("작업 폴더", "Workspace"));
            if ui.button(tr("찾기…", "Browse…")).clicked() {
                self.browser = Some(folders::Browser::open(1, &self.values[1]));
            }
            if ui.button(tr("파일 선택", "Select files")).clicked() {
                self.act(2);
            }
        });
        controls::input(ui, &mut self.values[1], "/home/…", true);
        ui.columns(2, |cols| {
            paths(
                &mut cols[0],
                tr("코드 파일", "Source files"),
                &mut self.values[2],
            );
            paths(
                &mut cols[1],
                tr("테스트 파일", "Test files"),
                &mut self.values[3],
            );
        });
        section(ui);
        ui.strong(tr("작업 지시", "Instructions"));
        controls::textarea(
            ui,
            &mut self.values[4],
            tr(
                "수정할 부분과 기대하는 결과를 설명하세요.",
                "Describe what to change and the result you expect.",
            ),
            false,
            4,
        );
    }
    fn launch_footer(&mut self, ui: &mut Ui) {
        ui.separator();
        ui.allocate_ui_with_layout(
            vec2(ui.available_width(), 34.),
            egui::Layout::right_to_left(egui::Align::Center).with_main_wrap(true),
            |ui| {
                if skin::primary(ui, tr("전송 전 검토  →", "Review before sending  →")).clicked()
                {
                    self.act(1);
                }
                if ui.button(tr("캔버스에서 편집", "Edit on canvas")).clicked() {
                    self.act(0);
                }
                if ui.button(tr("초안 저장", "Save draft")).clicked() {
                    self.act(9);
                }
            },
        );
        ui.small(tr(
            "검토 후 직접 실행하기 전까지 모델을 호출하지 않습니다.",
            "Models are called only after you review and start the run.",
        ));
    }
    pub(super) fn compose(&mut self, ctx: &egui::Context, enabled: bool) {
        let w = ctx.screen_rect().width();
        let compact = w < 1150.;
        let with_runs = !compact || self.home_runs;
        let role_w = if compact {
            266.
        } else {
            (w * 0.286).clamp(284., 440.)
        };
        egui::SidePanel::left("home-navigation")
            .exact_width(56.)
            .frame(Frame::NONE.fill(ctx.style().visuals.extreme_bg_color))
            .show(ctx, |ui| {
                let c = web(ui);
                ui.painter().rect_filled(ui.max_rect(), 0., c.nav);
                if !enabled {
                    ui.disable()
                }
                self.rail(ui);
            });
        if with_runs {
            egui::SidePanel::left("home-runs")
                .exact_width(if w < 1320. { 213. } else { 256. })
                .frame(Frame::NONE.fill(ctx.style().visuals.window_fill))
                .show(ctx, |ui| {
                    if !enabled {
                        ui.disable()
                    }
                    self.history(ui);
                });
        }
        if self.home_roles && !(compact && with_runs) {
            egui::SidePanel::right("home-roles")
                .exact_width(role_w)
                .frame(Frame::NONE.fill(ctx.style().visuals.window_fill))
                .show(ctx, |ui| {
                    if !enabled {
                        ui.disable()
                    }
                    self.assignments(ui);
                });
        }
        egui::CentralPanel::default()
            .frame(Frame::NONE.fill(ctx.style().visuals.panel_fill))
            .show(ctx, |ui| {
                if !enabled {
                    ui.disable()
                }
                bar(ui, tr("새 실행", "New run"), |ui| {
                    if ui
                        .selectable_label(
                            self.home_roles && !(compact && with_runs),
                            tr("역할 배정", "Roles"),
                        )
                        .clicked()
                    {
                        if compact && self.home_runs {
                            self.home_runs = false;
                            self.home_roles = true
                        } else {
                            self.home_roles = !self.home_roles
                        }
                    }
                    if compact
                        && ui
                            .selectable_label(self.home_runs, tr("실행 목록", "Runs"))
                            .clicked()
                    {
                        self.home_runs = !self.home_runs;
                    }
                    if ui.button(tr("라이브 스튜디오", "Live studio")).clicked() {
                        self.nav(6);
                    }
                    if self.waiting {
                        ui.spinner();
                    }
                });
                let margin = ((ui.available_width() - 780.) / 2.).clamp(20., 120.) as i8;
                let foot = if ui.available_width() < 555. {
                    117.
                } else {
                    86.
                };
                ScrollArea::vertical()
                    .max_height((ui.available_height() - foot).max(120.))
                    .id_salt("new-run")
                    .auto_shrink([false; 2])
                    .show(ui, |ui| {
                        Frame::NONE
                            .inner_margin(Margin::symmetric(margin, 22))
                            .show(ui, |ui| {
                                let c = web(ui);
                                ui.set_min_width(ui.available_width());
                                ui.label(
                                    RichText::new("DayDream")
                                        .color(c.primary)
                                        .size(15.)
                                        .strong(),
                                );
                                ui.label(
                                    RichText::new(tr(
                                        "어떤 작업을 맡길까요?",
                                        "What would you like to work on?",
                                    ))
                                    .size((w * 0.0172).clamp(21., 28.))
                                    .strong(),
                                );
                                self.launch(ui);
                            });
                    });
                Frame::NONE
                    .inner_margin(Margin::symmetric(margin, 0))
                    .show(ui, |ui| {
                        ui.set_min_width(ui.available_width());
                        self.launch_footer(ui);
                    });
            });
    }
}
