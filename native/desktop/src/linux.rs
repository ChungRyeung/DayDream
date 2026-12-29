//! Native Linux shell using the same in-process protocol as the Win32 renderer.
//! No web runtime. Only the controller thread performs blocking RPCs.
#![forbid(unsafe_code)]
mod board;
mod dashboard;
mod folders;
mod panes;
use crate::{
    prefs, standalone as studio,
    work::{self, Form, Keyboard},
};
use board::Board;
use dd_observer::stream::{Change, Mirror};
use eframe::egui::{self, Color32, RichText, ScrollArea, Ui};
use std::{
    sync::{atomic::Ordering, mpsc},
    time::Duration,
};

fn tr<'a>(ko: &'a str, en: &'a str) -> &'a str {
    if prefs::english() { en } else { ko }
}
fn theme(ctx: &egui::Context) {
    ctx.set_visuals(if prefs::light() {
        egui::Visuals::light()
    } else {
        egui::Visuals::dark()
    });
    ctx.style_mut(|s| {
        s.spacing.button_padding = egui::vec2(10., 6.);
        s.spacing.item_spacing = egui::vec2(7., 7.);
        s.visuals.selection.bg_fill = Color32::from_rgb(28, 112, 102);
        s.interaction.tooltip_delay = 0.4;
    });
}
fn fonts(ctx: &egui::Context) {
    use egui::{FontData, FontDefinitions, FontFamily};
    let mut fonts = FontDefinitions::default();
    for (name, i) in [
        ("/usr/share/fonts/truetype/nanum/NanumGothic.ttf", 0),
        ("/usr/share/fonts/nanum/NanumGothic.ttf", 0),
        ("/usr/share/fonts/truetype/noto/NotoSansKR-Regular.ttf", 0),
        ("/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc", 1),
        (
            "/usr/share/fonts/google-noto-sans-cjk-fonts/NotoSansCJK-Regular.ttc",
            1,
        ),
        ("/usr/share/fonts/noto-cjk/NotoSansCJK-Regular.ttc", 1),
        (
            "/usr/share/fonts/google-noto-cjk/NotoSansCJK-Regular.ttc",
            1,
        ),
        ("/usr/share/fonts/truetype/unfonts-core/UnDotum.ttf", 0),
        ("/usr/share/fonts/truetype/nanum/NanumBarunGothic.ttf", 0),
    ] {
        let Ok(bytes) = std::fs::read(name) else {
            continue;
        };
        let mut data = FontData::from_owned(bytes);
        data.index = i;
        fonts.font_data.insert("ko".into(), data.into());
        for f in [FontFamily::Proportional, FontFamily::Monospace] {
            fonts.families.get_mut(&f).unwrap().push("ko".into());
        }
        ctx.set_fonts(fonts);
        break;
    }
}
pub(super) fn start() {
    if std::env::args_os().nth(1).as_deref() == Some(std::ffi::OsStr::new("--standalone-check")) {
        match studio::check() {
            Ok(msg) => println!("{msg}"),
            Err(msg) => {
                eprintln!("{msg}");
                std::process::exit(2)
            }
        }
        return;
    }
    // ureq uses the explicitly selected rustls provider on Linux.
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    let mut viewport = egui::ViewportBuilder::default()
        .with_app_id("io.github.ChungRyeung.DayDream")
        .with_inner_size([1450., 910.])
        .with_min_inner_size([850., 560.]);
    if let Ok(icon) =
        eframe::icon_data::from_png_bytes(include_bytes!("../../../web/mobile/icon-192.png"))
    {
        viewport = viewport.with_icon(icon);
    }
    let opt = eframe::NativeOptions {
        viewport,
        ..Default::default()
    };
    if let Err(err) = eframe::run_native(
        "DayDream · Linux",
        opt,
        Box::new(|cc| Ok(Box::new(App::new(&cc.egui_ctx)))),
    ) {
        eprintln!("DayDream · Linux desktop unavailable: {err}");
        std::process::exit(2)
    }
}

struct App {
    tx: mpsc::SyncSender<String>,
    rx: mpsc::Receiver<String>,
    state: String,
    form: Form,
    values: Vec<String>,
    board: Board,
    mirror: Mirror,
    live: bool,
    generation: u64,
    selected: usize,
    view: panes::Layout,
    keyboard: Keyboard,
    terminal_focus: bool,
    overlay: Option<String>,
    pending: Option<(String, String)>,
    waiting: bool,
    disconnected: bool,
    error: String,
    close: bool,
    exiting: bool,
    focus: bool,
    browser: Option<folders::Browser>,
}
impl App {
    fn new(ctx: &egui::Context) -> Self {
        theme(ctx);
        fonts(ctx);
        let wake = ctx.clone();
        let (tx, requests) = mpsc::sync_channel(128);
        let (frames, rx) = mpsc::sync_channel(96);
        std::thread::spawn(move || {
            studio::run(requests, &|s| {
                let done = frames.send(s).is_ok();
                wake.request_repaint();
                done
            });
            wake.request_repaint()
        });
        Self {
            tx,
            rx,
            state: String::new(),
            form: Form::default(),
            values: vec![],
            board: Board::default(),
            mirror: Mirror::default(),
            live: false,
            generation: 0,
            selected: 0,
            view: panes::Layout::default(),
            keyboard: Keyboard::default(),
            terminal_focus: false,
            overlay: None,
            pending: None,
            waiting: false,
            disconnected: false,
            error: String::new(),
            close: false,
            exiting: false,
            focus: false,
            browser: None,
        }
    }
    fn receive(&mut self, line: &str) -> Option<()> {
        if line == "H\t3" {
            self.tx.try_send("READY\t3".into()).ok()?;
        } else if let Some(raw) = line.strip_prefix("FORM\t") {
            let form = Form::parse(raw)?;
            if form.revision <= self.form.revision {
                return None;
            }
            self.values = form.fields.iter().map(|f| f.value.clone()).collect();
            self.form = form;
            self.browser = None;
            self.waiting = false;
            self.pending = None;
            self.keyboard = Keyboard::default();
            self.terminal_focus = false;
            self.overlay = None;
            self.error.clear();
            if self.form.title != "로컬 작업실" {
                self.focus = false
            }
            self.board.reset_input();
        } else if let Some(raw) = line.strip_prefix("STATE\t") {
            self.state = work::decode_string(raw)?;
        } else if let Some(raw) = line.strip_prefix("VIS\t") {
            let (rev, body) = raw.split_once('\t')?;
            if rev.parse::<u64>().ok()? != self.form.revision {
                return Some(());
            }
            self.live = false;
            if let Some(board) = body.strip_prefix("board\t") {
                self.board.load(board)?;
                self.overlay = None;
            } else {
                self.overlay = Some(raw.to_owned())
            }
        } else if let Some(raw) = line.strip_prefix("RESET\t") {
            self.generation = raw.parse().ok()?;
            self.mirror = Mirror::default();
            self.live = true;
            self.selected = 0;
            self.view.reset();
        } else if let Some(raw) = line.strip_prefix("ACK\t") {
            let (r, n) = raw.split_once('\t')?;
            if r.parse::<u64>().ok()? == self.form.revision
                && !self.keyboard.accept(n.parse().ok()?)
            {
                return None;
            }
        } else {
            match self.mirror.apply(line).ok()? {
                Change::Select(n) => {
                    self.live = true;
                    self.selected = n;
                }
                Change::Graph => self.live = true,
                _ => {}
            }
        }
        Some(())
    }
    fn send(&mut self, cmd: String) {
        if self.waiting || self.pending.is_some() || self.disconnected {
            return;
        }
        if self.tx.try_send(cmd).is_err() {
            self.error = "Busy · 요청을 보내지 못했습니다.".into();
            return;
        }
        self.waiting = true;
        self.terminal_focus = false;
    }
    fn nav(&mut self, i: usize) {
        if let Some(frame) = self.form.request(true, i, &[]) {
            self.send(frame)
        }
    }
    fn edit(&mut self, event: String) {
        self.send(format!("EDIT\t{}\t{event}", self.form.revision))
    }
    fn header(&mut self, ui: &mut Ui) {
        ui.horizontal_wrapped(|ui| {
            ui.heading("✦ DayDream");
            ui.separator();
            for (i, ko, en) in [
                (1, "새 흐름", "New"),
                (0, "열기", "Open"),
                (5, "보관함", "Library"),
                (4, "저장", "Save"),
                (10, "실행 검토", "Review run"),
                (6, "라이브 스튜디오", "Live studio"),
                (7, "캔버스", "Canvas"),
                (18, "사용량", "Usage"),
            ] {
                let mut button = egui::Button::new(tr(ko, en));
                if i == 10 {
                    button = button.fill(Color32::from_rgb(24, 117, 98));
                }
                if ui.add(button).clicked() {
                    self.nav(i)
                }
            }
            ui.menu_button("•••", |ui| {
                for (i, k, e) in [
                    (15, "스킬 관리", "Skills"),
                    (16, "개인 봇", "Bots"),
                    (17, "휴대폰 연결", "Mobile"),
                    (19, "하위 흐름", "Subflows"),
                    (20, "프로젝트", "Projects"),
                    (14, "보고서", "Reports"),
                    (22, "버전", "Version"),
                    (11, "도움말", "Help"),
                ] {
                    if ui.button(tr(k, e)).clicked() {
                        self.nav(i);
                        ui.close_menu()
                    }
                }
                if ui.button(tr("밝기 전환", "Switch theme")).clicked() {
                    prefs::set_light(!prefs::light());
                    theme(ui.ctx())
                }
                if ui.button(tr("English", "한국어")).clicked() {
                    prefs::set_english(!prefs::english());
                    ui.close_menu();
                }
            });
            if self.waiting {
                ui.spinner();
            }
        });
        if self.live {
            self.view.toolbar(ui);
        } else if self.overlay.is_none() {
            ui.horizontal_wrapped(|ui| {
                for (i, k, e) in [
                    (9, "+ 노드 추가", "Add node"),
                    (2, "파일 선택", "Files"),
                    (3, "실행 순서", "Order"),
                    (8, "노드 편집", "Edit"),
                    (21, "참여 CLI", "CLI"),
                ] {
                    if ui
                        .button(tr(k, e))
                        .on_hover_text(studio::NAV.get(i).copied().unwrap_or(k))
                        .clicked()
                    {
                        self.nav(i)
                    }
                }
                ui.menu_button(tr("빠른 추가", "Quick add"), |ui| {
                    for (i, v) in [
                        "요청",
                        "작업 폴더",
                        "구현",
                        "검사",
                        "승인",
                        "적용",
                        "조건",
                        "하위 흐름",
                        "계획",
                        "테스트",
                        "리뷰",
                        "질문",
                        "병합",
                        "재시도",
                        "설정",
                        "병렬",
                    ]
                    .iter()
                    .enumerate()
                    {
                        if ui.button(prefs::label(v)).clicked() {
                            self.edit(format!("quick\t0\t{}\t0\t-", i + 1));
                            ui.close_menu()
                        }
                    }
                });
                if let Some(event) = self.board.tools(ui) {
                    self.edit(event)
                }
                if ui
                    .selectable_label(self.focus, tr("집중 화면", "Focus"))
                    .clicked()
                {
                    self.focus = !self.focus
                }
            });
        }
    }
    fn inspector(&mut self, ui: &mut Ui) {
        ui.heading(prefs::label(&self.form.title));
        ui.separator();
        ScrollArea::vertical()
            .id_salt(("form", self.form.revision))
            .show(ui, |ui| {
                ui.add(egui::Label::new(&self.form.text).selectable(true).wrap());
                for (i, (f, value)) in self.form.fields.iter().zip(&mut self.values).enumerate() {
                    ui.push_id((self.form.revision, i), |ui| {
                        ui.strong(prefs::label(&f.label));
                        match f.kind {
                            'f' => {
                                ui.add(
                                    egui::TextEdit::singleline(value)
                                        .hint_text("/home/…")
                                        .desired_width(f32::INFINITY),
                                );
                                if ui.button(tr("찾기…", "Browse…")).clicked() {
                                    self.browser = Some(folders::Browser::open(i, value));
                                }
                            }
                            'c' => {
                                let shown = f
                                    .choices
                                    .iter()
                                    .find(|(_, v)| v == value)
                                    .map(|(k, _)| k.as_str())
                                    .unwrap_or("");
                                egui::ComboBox::from_id_salt(i)
                                    .width(ui.available_width())
                                    .selected_text(prefs::label(shown))
                                    .show_ui(ui, |ui| {
                                        for (k, v) in &f.choices {
                                            ui.selectable_value(value, v.clone(), prefs::label(k));
                                        }
                                    });
                            }
                            'r' => {
                                ui.add(
                                    egui::Label::new(RichText::new(value.as_str()).monospace())
                                        .selectable(true)
                                        .wrap(),
                                );
                            }
                            't' => {
                                if ui
                                    .selectable_label(
                                        self.terminal_focus,
                                        tr(
                                            "키보드 연결 · Esc로 해제",
                                            "Connect keyboard · Esc to stop",
                                        ),
                                    )
                                    .clicked()
                                {
                                    self.terminal_focus = !self.terminal_focus;
                                    ui.ctx().memory_mut(|m| m.stop_text_input());
                                }
                            }
                            'm' => {
                                ui.add(
                                    egui::TextEdit::multiline(value)
                                        .desired_rows(6)
                                        .desired_width(f32::INFINITY),
                                );
                            }
                            _ => {
                                ui.add(
                                    egui::TextEdit::singleline(value).desired_width(f32::INFINITY),
                                );
                            }
                        }
                    });
                }
                ui.separator();
                let mut click = None;
                ui.horizontal_wrapped(|ui| {
                    for (i, (name, _)) in self.form.actions.iter().enumerate() {
                        if ui.button(prefs::label(name)).clicked() {
                            click = Some(i)
                        }
                    }
                });
                if let Some(i) = click {
                    if let Some(request) = self.form.request(false, i, &self.values) {
                        let confirm = &self.form.actions[i].1;
                        if confirm.is_empty() {
                            self.send(request)
                        } else {
                            self.pending = Some((confirm.clone(), request));
                            self.terminal_focus = false;
                        }
                    } else {
                        self.error = "Invalid input · 입력 내용을 확인하세요.".into();
                    }
                }
            });
    }
}
impl eframe::App for App {
    fn update(&mut self, ctx: &egui::Context, _: &mut eframe::Frame) {
        for _ in 0..128 {
            match self.rx.try_recv() {
                Ok(line) => {
                    if self.receive(&line).is_none() {
                        self.disconnected = true;
                        break;
                    }
                }
                Err(mpsc::TryRecvError::Disconnected) => {
                    self.disconnected = true;
                    break;
                }
                Err(_) => break,
            }
        }
        if ctx.input(|i| i.viewport().close_requested())
            && !self.exiting
            && studio::DIRTY.load(Ordering::Acquire)
        {
            ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
            self.close = true;
            self.terminal_focus = false
        }
        if self.disconnected {
            self.error = "Controller disconnected · 작업실 연결 종료".into();
        }
        let enabled = !self.disconnected
            && !self.waiting
            && !self.close
            && self.pending.is_none()
            && self.browser.is_none();
        if enabled && self.live && ctx.input(|i| i.key_pressed(egui::Key::F9)) {
            self.view.tree = !self.view.tree;
        }
        if enabled && self.live && ctx.input(|i| i.key_pressed(egui::Key::F11)) {
            self.view.detached = !self.view.detached;
        }
        if !self.close
            && let Some(browser) = self.browser.as_mut()
            && browser.show(ctx, &mut self.values)
        {
            self.browser = None;
        }
        if self.live && self.view.detached {
            self.view.window(ctx, &self.mirror, self.selected);
        }
        if enabled && self.terminal_focus {
            self.keys(ctx);
        }
        egui::TopBottomPanel::top("nav").show(ctx, |ui| {
            ui.add_enabled_ui(enabled, |ui| self.header(ui));
        });
        egui::TopBottomPanel::bottom("status").show(ctx, |ui| {
            ui.horizontal(|ui| {
                ui.label(&self.state);
                if !self.error.is_empty() {
                    ui.colored_label(Color32::LIGHT_RED, &self.error);
                }
                if self.terminal_focus {
                    ui.colored_label(
                        Color32::LIGHT_GREEN,
                        tr("직접 입력 중 · Esc 해제", "Keyboard connected · Esc"),
                    );
                }
            });
        });
        if !self.focus {
            egui::SidePanel::right("inspector")
                .default_width(340.)
                .width_range(270.0..=740.)
                .resizable(true)
                .show(ctx, |ui| {
                    ui.add_enabled_ui(enabled, |ui| self.inspector(ui));
                });
        }
        egui::CentralPanel::default().show(ctx, |ui| {
            if !enabled {
                ui.disable();
            }
            if self.live {
                if let Some(pick) = self.view.draw(ui, &self.mirror, self.selected) {
                    self.send(format!("PICK\t{}\t{pick}", self.generation));
                }
            } else if let Some(raw) = &self.overlay {
                if let Some(cmd) = dashboard::draw(ui, raw) {
                    self.send(cmd);
                }
            } else if let Some(event) = self.board.draw(ui) {
                self.edit(event)
            }
        });
        if self.close || self.pending.is_some() {
            egui::Window::new(tr("확인", "Confirm"))
                .collapsible(false)
                .resizable(false)
                .anchor(egui::Align2::CENTER_CENTER, egui::Vec2::ZERO)
                .show(ctx, |ui| {
                    ui.set_max_width(440.);
                    if self.close {
                        ui.label(tr(
                            "저장하지 않은 변경을 버리고 종료할까요?",
                            "Discard unsaved changes and close?",
                        ));
                    } else if let Some((question, _)) = &self.pending {
                        ui.label(prefs::label(question));
                    }
                    ui.horizontal(|ui| {
                        if ui.button(tr("취소", "Cancel")).clicked() {
                            self.close = false;
                            self.pending = None;
                        } else if ui.button(tr("확인", "Confirm")).clicked() {
                            if self.close {
                                self.exiting = true;
                                ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                            } else if let Some((_, request)) = self.pending.take() {
                                self.send(request)
                            }
                        }
                    });
                });
        }
        if self.waiting || self.live {
            ctx.request_repaint_after(Duration::from_millis(200));
        }
    }
}
