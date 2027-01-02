//! Native Linux shell using the same in-process protocol as the Win32 renderer.
//! No web runtime. Only the controller thread performs blocking RPCs.
#![forbid(unsafe_code)]
mod board;
mod compose;
mod controls;
mod dashboard;
mod folders;
mod panes;
mod settings;
mod skin;
use crate::{
    prefs, standalone as studio,
    work::{self, Form, Keyboard},
};
use board::Board;
use dd_observer::stream::{Change, Mirror};
use eframe::egui::{self, RichText, ScrollArea, Ui};
use skin::{theme, web};
use std::{
    sync::{atomic::Ordering, mpsc},
    time::Duration,
};

fn tr<'a>(ko: &'a str, en: &'a str) -> &'a str {
    if prefs::english() { en } else { ko }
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
    settings: Option<settings::Options>,
    collection: Option<work::Collection>,
    command_focus: bool,
    from_home: bool,
    home_runs: bool,
    home_roles: bool,
    usage_details: bool,
    wide: bool,
}
impl App {
    fn new(ctx: &egui::Context) -> Self {
        theme(ctx);
        fonts(ctx);
        let wake = ctx.clone();
        let (tx, requests) = mpsc::sync_channel(128);
        let (frames, rx) = mpsc::sync_channel(96);
        let mut view = panes::Layout::default();
        view.reset();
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
            view,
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
            settings: None,
            collection: None,
            command_focus: false,
            from_home: false,
            home_runs: false,
            home_roles: true,
            usage_details: false,
            wide: false,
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
            if self.is_compose() {
                self.from_home = true;
            }
            if form.title == "로컬 작업실" {
                self.from_home = false
            }
            self.command_focus = form.title == "명령 팔레트";
            self.collection = form.collection();
            if let Some(l) = crate::layouts::changed() {
                self.view.configure(l.split, l.mode);
            }
            self.form = form;
            if self.is_compose() {
                self.live = false;
                self.view.detached = false;
            }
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
        let fields = if self.is_compose() {
            self.values.as_slice()
        } else {
            &[]
        };
        if let Some(frame) = self.form.request(true, i, fields) {
            if !self.is_compose() && self.unsaved_fields() {
                self.pending = Some((
                    tr(
                        "입력한 변경을 버리고 이동할까요?",
                        "Discard the edited fields and continue?",
                    )
                    .into(),
                    frame,
                ));
            } else {
                self.send(frame)
            }
        } else {
            self.error = tr(
                "입력한 값과 길이를 확인하세요.",
                "Check field values and length.",
            )
            .into();
        }
    }
    fn act(&mut self, i: usize) {
        if let Some(request) = self.form.request(false, i, &self.values) {
            let confirm = &self.form.actions[i].1;
            if confirm.is_empty() {
                self.send(request)
            } else {
                self.pending = Some((confirm.clone(), request));
                self.terminal_focus = false;
            }
        } else {
            self.error = tr("입력 내용을 확인하세요.", "Check the input values.").into();
        }
    }
    fn edit(&mut self, event: String) {
        self.send(format!("EDIT\t{}\t{event}", self.form.revision))
    }
    fn options(&mut self, ui: &mut Ui) {
        if ui.button(tr("환경 설정", "Preferences")).clicked() {
            self.open_settings();
            ui.close_menu();
        }
        ui.separator();
        for (i, k, e) in [
            (23, "새 실행", "New run"),
            (24, "명령 팔레트  Ctrl+K", "Commands  Ctrl+K"),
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
            theme(ui.ctx());
            ui.close_menu()
        }
        if ui.button(tr("English", "한국어")).clicked() {
            prefs::set_english(!prefs::english());
            ui.close_menu()
        }
    }
    fn header(&mut self, ui: &mut Ui) {
        let width = ui.available_width();
        let c = web(ui);
        let usage = self.usage();
        ui.allocate_ui_with_layout(
            egui::vec2(width, 52.),
            egui::Layout::left_to_right(egui::Align::Center),
            |ui| {
                ui.add_space(10.);
                skin::logo(ui, 29.);
                if ui
                    .add(
                        egui::Button::new(
                            RichText::new("DayDream").size(15.).strong().color(c.text),
                        )
                        .frame(false),
                    )
                    .on_hover_text(tr("새 실행", "New run"))
                    .clicked()
                {
                    self.nav(23);
                }
                ui.colored_label(c.rule, RichText::new("/").size(19.));
                let title = if self.live {
                    self.mirror.graph().title.as_str()
                } else if self.overlay.is_some() {
                    prefs::label(&self.form.title)
                } else {
                    self.board.title.as_str()
                };
                let space = if usage {
                    width - 560.
                } else if width > 1250. {
                    width - 1140.
                } else {
                    width - 782.
                };
                ui.add_sized(
                    [space.clamp(58., 310.), 32.],
                    egui::Label::new(RichText::new(title).size(14.).strong()).truncate(),
                )
                .on_hover_text(title);
                if self.waiting {
                    ui.spinner();
                }
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    ui.add_space(10.);
                    ui.menu_button("•••", |ui| self.options(ui));
                    if usage && ui.button(tr("세부 정보", "Details")).clicked() {
                        self.usage_details = !self.usage_details
                    }
                    for (i, ko, en) in [
                        (18, "사용량", "Usage"),
                        (17, "휴대폰 연결", "Mobile"),
                        (16, "개인 봇", "Bots"),
                        (15, "스킬 관리", "Skills"),
                        (7, "캔버스", "Canvas"),
                        (6, "라이브 스튜디오", "Live studio"),
                        (10, "▷  실행 검토", "▷  Review run"),
                        (4, "저장", "Save"),
                        (5, "보관함", "Library"),
                        (0, "열기", "Open"),
                        (1, "＋ 새 흐름", "+ New"),
                    ] {
                        if (i == 7 && !self.live && self.overlay.is_none())
                            || (i == 18 && usage)
                            || (matches!(i, 15..=17) && width < 1250.)
                            || ((usage || self.live) && matches!(i, 0 | 1 | 4 | 5 | 10))
                            || (width < 1030. && matches!(i, 1 | 5))
                        {
                            continue;
                        }
                        let r = if i == 10 {
                            skin::primary(ui, tr(ko, en))
                        } else {
                            ui.button(tr(ko, en))
                        };
                        if r.clicked() {
                            self.nav(i)
                        }
                    }
                });
            },
        );
        if !self.sheet() && (self.live || self.overlay.is_none()) {
            egui::Frame::NONE
                .fill(c.panel)
                .inner_margin(egui::Margin::symmetric(13, 6))
                .show(ui, |ui| {
                    ui.set_min_width(ui.available_width());
                    if self.live {
                        self.view.toolbar(ui, self.mirror.graph().run == "studio")
                    } else {
                        self.canvas_tools(ui)
                    }
                });
        }
    }
    fn canvas_tools(&mut self, ui: &mut Ui) {
        let c = web(ui);
        let width = ui.available_width();
        ui.horizontal_wrapped(|ui| {
            if ui
                .button(RichText::new(tr("＋ 노드 추가", "+ Add node")).color(c.primary))
                .clicked()
            {
                self.nav(9);
            }
            ui.menu_button(tr("고급 노드", "More nodes"), |ui| {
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
                    let response = ui.add(
                        egui::Button::new(prefs::label(v)).sense(egui::Sense::click_and_drag()),
                    );
                    if response.drag_started() {
                        self.board.start_drop(i + 1);
                        ui.close_menu();
                    }
                    if response.clicked() {
                        self.edit(format!("quick\t0\t{}\t0\t-", i + 1));
                        ui.close_menu();
                    }
                }
            });
            if width >= 1210. {
                for (i, ko, en) in [
                    (1, "요청", "Input"),
                    (2, "작업 폴더", "Folder"),
                    (3, "에이전트", "Agent"),
                    (4, "검사", "Check"),
                    (5, "승인", "Approval"),
                    (6, "적용", "Apply"),
                ] {
                    let response = ui.add(
                        egui::Button::new(tr(ko, en))
                            .frame(false)
                            .sense(egui::Sense::click_and_drag()),
                    );
                    if response.drag_started() {
                        self.board.start_drop(i)
                    }
                    if response.clicked() {
                        self.edit(format!("quick\t0\t{i}\t0\t-"))
                    }
                }
            }
            ui.separator();
            if let Some(event) = self.board.tools(ui) {
                self.edit(event)
            }
            for (i, k, e) in [
                (20, "프로젝트", "Projects"),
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
            if skin::tab(ui, tr("집중 화면", "Focus"), self.form.title == "집중 화면")
                .on_hover_text("Alt+5")
                .clicked()
            {
                self.nav(26)
            }
        });
    }
    fn usage(&self) -> bool {
        !self.live
            && self.form.title == "사용량 대시보드"
            && self
                .overlay
                .as_deref()
                .is_some_and(|s| s.split('\t').nth(1) == Some("usage"))
    }
    fn choice(&mut self, ui: &mut Ui, i: usize) {
        controls::select(
            ui,
            &self.form.fields[i],
            &mut self.values[i],
            i,
            self.form.title == "사용량 대시보드",
        );
    }
    fn usage_controls(&mut self, ui: &mut Ui) {
        let c = web(ui);
        egui::Frame::NONE
            .fill(c.panel)
            .inner_margin(egui::Margin::symmetric(14, 8))
            .show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.horizontal_wrapped(|ui| {
                    for i in 0..self.form.fields.len() {
                        if self.form.fields[i].kind == 'c' {
                            ui.allocate_ui(egui::vec2(133., 30.), |ui| self.choice(ui, i));
                        }
                    }
                    self.form_actions(ui);
                });
            });
    }
    fn form_actions(&mut self, ui: &mut Ui) {
        let mut click = None;
        for (i, (name, confirm)) in self.form.actions.iter().enumerate() {
            let label = prefs::label(name);
            let response = if matches!(
                name.as_str(),
                "변경 반영"
                    | "실행 검토"
                    | "폴더 열기"
                    | "조회 · 갱신"
                    | "적용"
                    | "실행 열기"
                    | "초안 저장"
                    | "실행 시작"
                    | "새로 만들기"
            ) {
                skin::primary(ui, label)
            } else if !confirm.is_empty() {
                ui.button(RichText::new(label).color(web(ui).ask))
            } else {
                ui.button(label)
            };
            if response.clicked() {
                click = Some(i)
            }
        }
        if let Some(i) = click {
            self.act(i)
        }
    }
    fn cards(&mut self, ui: &mut Ui) {
        let c = web(ui);
        ui.horizontal_wrapped(|ui| {
            if skin::tab(ui, tr("노드 설정", "Node settings"), true).clicked() {
                self.nav(8);
            }
            for (label, ko, en) in [
                ("포트 연결", "배선", "Wiring"),
                ("실행 계획 확인", "실행 계획", "Run plan"),
                ("선택 비교", "선택 비교", "Compare"),
            ] {
                if let Some(i) = self.form.actions.iter().position(|(k, _)| k == label)
                    && skin::tab(ui, tr(ko, en), false).clicked()
                {
                    self.act(i);
                }
            }
        });
        ui.separator();
        if let Some((i, event)) = self.board.inspector(ui) {
            if let Some(pick) = self.values.first_mut() {
                *pick = i.to_string();
            }
            self.edit(format!("{event}\t{i}\t0\t0\t-"));
        }
        ui.colored_label(c.secondary, RichText::new(&self.form.text).size(12.));
        ui.separator();
    }
    fn unsaved_fields(&self) -> bool {
        self.form
            .fields
            .iter()
            .zip(&self.values)
            .enumerate()
            .any(|(i, (f, v))| {
                !matches!(f.kind, 'r' | 't')
                    && *v != f.value
                    && (!self.is_compose() || i < 7)
                    && self.form.title != "명령 팔레트"
            })
    }
    fn sheet(&self) -> bool {
        if self.live || self.overlay.is_some() {
            return false;
        }
        work::manager(&self.form.title)
    }
    fn command_panel(&mut self, ui: &mut Ui) {
        let c = web(ui);
        ui.horizontal(|ui| {
            ui.heading(tr("명령 팔레트", "Command palette"));
            ui.small("Ctrl + K");
            ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                if ui.button(tr("닫기", "Close")).clicked() {
                    self.nav(24);
                }
            });
        });
        ui.separator();
        let Some(query) = self.values.first_mut() else {
            return;
        };
        let edit = controls::input(ui, query, tr("명령 찾기", "Search commands"), false);
        if self.command_focus {
            edit.request_focus();
            self.command_focus = false;
        }
        let filter = query.trim().to_lowercase();
        let mut selection = None;
        let mut search = false;
        let enter = ui.is_enabled() && ui.input(|i| i.key_pressed(egui::Key::Enter));
        ScrollArea::vertical()
            .id_salt(("commands", self.form.revision))
            .show(ui, |ui| {
                let mut found = 0;
                if let Some(field) = self.form.fields.get(1) {
                    for (title, id) in &field.choices {
                        if !studio::command_matches(id, &filter) {
                            continue;
                        }
                        let (b, r) = ui.allocate_exact_size(
                            egui::vec2(ui.available_width(), 33.),
                            egui::Sense::click(),
                        );
                        let p = ui.painter_at(b);
                        if found == 0 || r.hovered() {
                            p.rect_filled(b, 6., c.raised);
                        }
                        skin::line_text(
                            &p,
                            b.shrink2(egui::vec2(10., 0.)),
                            title,
                            egui::FontId::proportional(14.),
                            if found == 0 { c.primary } else { c.text },
                        );
                        if r.clicked() || enter && found == 0 {
                            selection = Some(id.clone());
                        }
                        r.on_hover_cursor(egui::CursorIcon::PointingHand);
                        found += 1;
                    }
                }
                if found == 0 {
                    ui.weak(tr("검색 결과 없음", "No matches"));
                    search = ui
                        .button(tr(
                            "전체 명령에서 한영 검색",
                            "Search all commands in both languages",
                        ))
                        .clicked()
                        || enter;
                }
            });
        if let Some(id) = selection {
            self.values[1] = id;
            self.act(0);
        } else if search
            && let Some(i) = self
                .form
                .actions
                .iter()
                .position(|(name, _)| name == "검색")
        {
            self.act(i);
        }
    }
    fn manager(&mut self, ui: &mut Ui) {
        let c = web(ui);
        let full = ui.max_rect();
        if !self.board.title.is_empty() {
            ui.scope_builder(egui::UiBuilder::new().max_rect(full).disabled(), |ui| {
                self.board.draw(ui);
            });
        }
        ui.painter().rect_filled(
            full,
            0.,
            egui::Color32::from_rgba_unmultiplied(8, 9, 11, 156),
        );
        let quick = self.form.title == "명령 팔레트";
        let max = if quick {
            egui::vec2(635., 540.)
        } else if self.wide {
            egui::vec2(1100., 910.)
        } else {
            match self.form.title.as_str() {
                s if s.starts_with("스킬") || s.contains("자료") || s.contains("플러그인") => {
                    egui::vec2(1000., 804.)
                }
                s if s.contains("봇") || s.contains("자동화") => egui::vec2(1040., 820.),
                _ if self.collection.is_some()
                    || self.form.fields.len() >= 5
                    || self.form.actions.len() > 7 =>
                {
                    egui::vec2(962., 786.)
                }
                _ => egui::vec2(660., (full.height() * 0.9).min(774.)),
            }
        };
        let frame = egui::Rect::from_center_size(full.center(), full.shrink(21.).size().min(max));
        ui.painter().rect(
            frame,
            15.,
            c.panel,
            egui::Stroke::new(1_f32, c.rule),
            egui::StrokeKind::Inside,
        );
        let mut dialog = ui.new_child(
            egui::UiBuilder::new()
                .id_salt("workspace-sheet")
                .max_rect(frame.shrink(18.))
                .layout(egui::Layout::top_down(egui::Align::Min)),
        );
        dialog.set_clip_rect(frame.intersect(ui.clip_rect()));
        if quick {
            self.command_panel(&mut dialog);
        } else {
            self.inspector(&mut dialog);
        }
    }
    // Lists only select a value. Even when there is just one match, the
    // controller's own action and confirmation remain separate.
    fn picker(&mut self, ui: &mut Ui, index: usize) {
        let c = web(ui);
        let f = &self.form.fields[index];
        let current = &mut self.values[index];
        let key = ui.id().with(("picker-filter", self.form.revision, index));
        let mut query = ui.data(|d| d.get_temp::<String>(key).unwrap_or_default());
        let Some(items) = self.collection.as_ref().map(|a| a.items.as_slice()) else {
            return;
        };
        egui::Frame::NONE
            .fill(c.nav)
            .stroke(egui::Stroke::new(1_f32, c.line))
            .corner_radius(10)
            .inner_margin(12)
            .show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.set_min_height(ui.available_height());
                ui.horizontal(|ui| {
                    ui.strong(prefs::label(&f.label));
                    ui.colored_label(c.meta, items.len().to_string());
                });
                if controls::input(ui, &mut query, tr("목록 검색", "Search list"), false).changed()
                {
                    ui.data_mut(|d| d.insert_temp(key, query.clone()));
                }
                let term = query.trim().to_lowercase();
                ScrollArea::vertical()
                    .id_salt(("picker", self.form.revision))
                    .show(ui, |ui| {
                        ui.spacing_mut().item_spacing.y = 4.;
                        let mut visible = 0;
                        for (label, id) in items {
                            let display = prefs::label(label);
                            if !display.to_lowercase().contains(&term)
                                && !label.to_lowercase().contains(&term)
                            {
                                continue;
                            }
                            visible += 1;
                            let selected = current == id;
                            let (name, desc) = display.split_once(" · ").unwrap_or((display, ""));
                            let button =
                                ui.add(
                                    egui::Button::new(
                                        RichText::new(if desc.is_empty() {
                                            name.to_owned()
                                        } else {
                                            format!("{name} · {desc}")
                                        })
                                        .size(13.)
                                        .color(if selected { c.primary } else { c.secondary }),
                                    )
                                    .min_size(egui::vec2(
                                        ui.available_width(),
                                        if desc.is_empty() { 38. } else { 54. },
                                    ))
                                    .truncate()
                                    .fill(if selected { c.raised } else { c.nav })
                                    .stroke(egui::Stroke::new(
                                        1_f32,
                                        if selected { c.rule } else { c.nav },
                                    )),
                                );
                            if button.clicked() {
                                current.clone_from(id);
                            }
                            if button.hovered() || button.has_focus() {
                                ui.painter().rect_stroke(
                                    button.rect,
                                    8.,
                                    egui::Stroke::new(1_f32, c.primary),
                                    egui::StrokeKind::Inside,
                                );
                            }
                            button.on_hover_text(display);
                        }
                        if visible == 0 {
                            ui.weak(if term.is_empty() {
                                tr("아직 등록된 항목이 없습니다.", "No entries yet.")
                            } else {
                                tr("검색 결과 없음", "No results")
                            });
                        }
                    });
            });
    }
    fn details(&mut self, ui: &mut Ui, skip: Option<usize>, cards: bool) {
        let c = web(ui);
        ScrollArea::vertical()
            .id_salt(("form", &self.form.title))
            .auto_shrink([false, false])
            .show(ui, |ui| {
                ui.spacing_mut().item_spacing.y = 11.;
                if cards {
                    self.cards(ui)
                } else if !self.form.text.is_empty() {
                    let raw = [
                        "코드",
                        "읽기 전용",
                        "작업 사본",
                        "출력",
                        "내용 확인",
                        "변경 검토",
                        "제안",
                        "미리보기",
                        "자료 검토",
                        "전송 전",
                    ]
                    .iter()
                    .any(|s| self.form.title.contains(s));
                    let caption = &self.form.text;
                    let format = |ui: &mut Ui, text: &str| {
                        let mut value = RichText::new(text).size(13.).color(c.secondary);
                        if raw {
                            value = value.monospace();
                        }
                        ui.add(egui::Label::new(value).selectable(true).wrap());
                    };
                    if raw || caption.len() > 6000 || caption.split("\n\n").count() > 8 {
                        skin::card(ui, 14).fill(c.base).show(ui, |ui| {
                            ui.set_min_width(ui.available_width());
                            format(ui, caption)
                        });
                    } else {
                        for block in caption.split("\n\n").filter(|p| !p.is_empty()) {
                            skin::card(ui, 12).fill(c.base).show(ui, |ui| {
                                ui.set_min_width(ui.available_width());
                                format(ui, block);
                            });
                        }
                    }
                }
                let mut i = 0;
                while i < self.form.fields.len() {
                    if skip == Some(i) {
                        i += 1;
                        continue;
                    }
                    let pair = ui.available_width() >= 535.
                        && skip != Some(i + 1)
                        && self.form.fields.get(i..i + 2).is_some_and(|rows| {
                            rows.iter().all(|f| {
                                matches!(f.kind, 'c' | 'e') && f.label.chars().count() <= 23
                            })
                        });
                    if pair {
                        ui.columns(2, |cols| {
                            self.field(&mut cols[0], i);
                            self.field(&mut cols[1], i + 1);
                        });
                        i += 2;
                    } else {
                        self.field(ui, i);
                        i += 1
                    }
                }
            });
    }
    fn field(&mut self, ui: &mut Ui, i: usize) {
        let c = web(ui);
        let f = &self.form.fields[i];
        let value = &mut self.values[i];
        ui.push_id((self.form.title.as_str(), self.form.revision, i), |ui| {
            ui.set_min_width(ui.available_width());
            ui.spacing_mut().item_spacing.y = 6.;
            ui.label(
                RichText::new(prefs::label(&f.label))
                    .size(13.)
                    .strong()
                    .color(c.secondary),
            );
            match f.kind {
                'f' => {
                    ui.horizontal(|ui| {
                        let width = (ui.available_width() - 104.).max(72.);
                        ui.allocate_ui(egui::vec2(width, 38.), |ui| {
                            controls::input(ui, value, "/home/…", true);
                        });
                        if ui
                            .add_sized([94., 38.], egui::Button::new(tr("찾기…", "Browse…")))
                            .clicked()
                        {
                            self.browser = Some(folders::Browser::open(i, value));
                        }
                    });
                }
                'c' => {
                    if !controls::toggle(ui, f, value) {
                        controls::select(ui, f, value, i, false);
                    }
                }
                'r' => {
                    skin::card(ui, 12).fill(c.field).show(ui, |ui| {
                        ui.set_min_width(ui.available_width());
                        ui.add(
                            egui::Label::new(RichText::new(value.as_str()).monospace())
                                .selectable(true)
                                .wrap(),
                        );
                    });
                }
                't' => {
                    if skin::tab(
                        ui,
                        tr("키보드 연결 · Esc로 해제", "Connect keyboard · Esc to stop"),
                        self.terminal_focus,
                    )
                    .clicked()
                    {
                        self.terminal_focus = !self.terminal_focus;
                        ui.ctx().memory_mut(|m| m.stop_text_input());
                    }
                }
                'm' => {
                    let code = self.form.title.contains("코드")
                        || self.form.title.contains("사본")
                        || f.label.contains("파일")
                        || f.label.contains("경로");
                    controls::textarea(
                        ui,
                        value,
                        prefs::label(&f.label),
                        code,
                        if code { 7 } else { 4 },
                    );
                }
                _ => {
                    let mono = [
                        "ID",
                        "HTTPS",
                        "URL",
                        "경로",
                        "파일",
                        "Cron",
                        "시간대",
                        "모델",
                    ]
                    .iter()
                    .any(|s| f.label.contains(s));
                    controls::input(ui, value, prefs::label(&f.label), mono);
                }
            }
        });
    }
    fn inspector(&mut self, ui: &mut Ui) {
        let c = web(ui);
        let cards = self.form.title == "로컬 작업실" && !self.live && self.overlay.is_none();
        let sheet = self.sheet();
        if !cards {
            let (ko, en) = work::section(&self.form.title);
            ui.horizontal_wrapped(|ui| {
                let buttons = if sheet { 115. } else { 46. };
                ui.allocate_ui_with_layout(
                    egui::vec2((ui.available_width() - buttons).max(123.), 44.),
                    egui::Layout::top_down(egui::Align::Min),
                    |ui| {
                        ui.spacing_mut().item_spacing.y = 2.;
                        ui.colored_label(c.meta, RichText::new(tr(ko, en)).size(12.));
                        ui.label(
                            RichText::new(prefs::label(&self.form.title))
                                .size(16.)
                                .strong(),
                        );
                    },
                );
                if ui
                    .small_button(if self.wide { "−" } else { "+" })
                    .on_hover_text(tr("패널 확대  F10", "Expand panel  F10"))
                    .clicked()
                {
                    self.wide = !self.wide;
                }
                if sheet && ui.button(tr("닫기", "Close")).clicked() {
                    self.nav(if self.from_home { 23 } else { 7 });
                }
            });
            ui.separator();
        }
        let width = ui.available_width();
        let height = ui.available_height();
        let predicted_rows = (self.form.actions.len() as f32 / (width / 126.).floor().max(1.))
            .ceil()
            .max(1.);
        let footer = (predicted_rows * 40. + 15.).min(height * 0.35);
        let body = (height - footer - 18.).max(92.);
        let picker = if sheet && width > 655. {
            self.collection.as_ref().map(|a| a.field)
        } else {
            None
        };
        if let Some(idx) = picker {
            let side = if self.form.title.contains("봇") {
                240.
            } else {
                288.
            };
            ui.allocate_ui_with_layout(
                egui::vec2(width, body),
                egui::Layout::left_to_right(egui::Align::Min),
                |ui| {
                    ui.allocate_ui_with_layout(
                        egui::vec2(side, body),
                        egui::Layout::top_down(egui::Align::Min),
                        |ui| self.picker(ui, idx),
                    );
                    let skip = (self.form.fields[idx].kind == 'c').then_some(idx);
                    ui.allocate_ui_with_layout(
                        egui::vec2(ui.available_width(), body),
                        egui::Layout::top_down(egui::Align::Min),
                        |ui| self.details(ui, skip, cards),
                    );
                },
            );
        } else {
            ui.allocate_ui(egui::vec2(width, body), |ui| self.details(ui, None, cards));
        }
        ui.separator();
        ScrollArea::vertical()
            .id_salt(("footer", &self.form.title))
            .min_scrolled_height(25.)
            .max_height(ui.available_height().max(25.))
            .show(ui, |ui| ui.horizontal_wrapped(|ui| self.form_actions(ui)));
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
            && (studio::DIRTY.load(Ordering::Acquire) || self.unsaved_fields())
        {
            ctx.send_viewport_cmd(egui::ViewportCommand::CancelClose);
            self.close = true;
            self.terminal_focus = false
        }
        if self.disconnected {
            self.error = "Controller disconnected · 작업실 연결 종료".into();
        }
        let enabled = !self.disconnected
            && self.settings.is_none()
            && !self.waiting
            && !self.close
            && self.pending.is_none()
            && self.browser.is_none();
        let allow_command = !ctx.wants_keyboard_input();
        if enabled
            && !self.terminal_focus
            && ctx.input_mut(|i| {
                (!i.modifiers.alt
                    && allow_command
                    && i.consume_key(egui::Modifiers::CTRL, egui::Key::K))
                    || self.form.title == "명령 팔레트"
                        && i.consume_key(egui::Modifiers::NONE, egui::Key::Escape)
            })
        {
            self.nav(24);
        }
        if enabled
            && self.sheet()
            && !ctx.wants_keyboard_input()
            && !ctx.memory(|m| m.any_popup_open())
            && ctx.input_mut(|i| i.consume_key(egui::Modifiers::NONE, egui::Key::Escape))
        {
            self.nav(if self.from_home { 23 } else { 7 });
        }
        if enabled && !self.terminal_focus && !ctx.wants_keyboard_input() {
            if !self.is_compose()
                && ctx.input(|i| !i.modifiers.shift && i.key_pressed(egui::Key::F10))
            {
                self.wide = !self.wide;
            }
            if let Some(index) = ctx.input(|i| {
                [
                    egui::Key::Num1,
                    egui::Key::Num2,
                    egui::Key::Num3,
                    egui::Key::Num4,
                    egui::Key::Num5,
                    egui::Key::Num6,
                    egui::Key::Num7,
                ]
                .into_iter()
                .zip(crate::work::ALT_NAV)
                .find_map(|(key, id)| (i.modifiers.alt && i.key_pressed(key)).then_some(id))
            }) {
                self.nav(index);
            }
            if !self.live
                && !self.is_compose()
                && self.overlay.is_none()
                && self.form.title == "로컬 작업실"
            {
                if ctx.input(|i| i.key_pressed(egui::Key::F) && i.modifiers.is_none()) {
                    self.board.fit();
                }
                if let Some(op) = self.board.keyboard(ctx) {
                    self.edit(op);
                }
                if let Some(op) = ctx.input(|i| {
                    [
                        (egui::Key::S, "save"),
                        (
                            egui::Key::Z,
                            if i.modifiers.shift { "redo" } else { "undo" },
                        ),
                        (egui::Key::Y, "redo"),
                        (egui::Key::D, "clone"),
                        (egui::Key::A, "all"),
                    ]
                    .into_iter()
                    .find_map(|(key, op)| (i.modifiers.ctrl && i.key_pressed(key)).then_some(op))
                }) {
                    self.edit(format!("{op}\t0\t0\t0\t-"));
                }
            }
        }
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
        if self.is_compose() {
            self.compose(ctx, enabled);
            if self.disconnected || !self.error.is_empty() {
                egui::Window::new(tr("알림", "Notice"))
                    .resizable(false)
                    .show(ctx, |ui| {
                        ui.colored_label(web(ui).bad, &self.error);
                    });
            }
        } else {
            let usage = self.usage();
            let wide = self.wide;
            egui::TopBottomPanel::top("nav")
                .frame(egui::Frame::NONE.fill(ctx.style().visuals.panel_fill))
                .show(ctx, |ui| {
                    ui.spacing_mut().item_spacing.y = 0.;
                    ui.add_enabled_ui(enabled, |ui| {
                        self.header(ui);
                        if usage && !self.usage_details {
                            self.usage_controls(ui);
                        }
                    });
                });
            egui::TopBottomPanel::bottom("status")
                .frame(
                    egui::Frame::NONE
                        .fill(ctx.style().visuals.window_fill)
                        .inner_margin(egui::Margin::symmetric(14, 6)),
                )
                .show(ctx, |ui| {
                    let c = web(ui);
                    ui.horizontal_wrapped(|ui| {
                        if !self.live && self.overlay.is_none() {
                            self.board.legend(ui);
                        }
                        ui.colored_label(c.meta, RichText::new(&self.state).size(12.));
                        if !self.error.is_empty() {
                            ui.colored_label(c.bad, &self.error);
                        }
                        if self.terminal_focus {
                            ui.colored_label(
                                c.primary,
                                tr("직접 입력 중 · Esc 해제", "Keyboard connected · Esc"),
                            );
                        }
                    });
                });
            if !self.sheet() && !self.focus && (!usage || self.usage_details) {
                let w = ctx.screen_rect().width();
                let min = if wide { (w * 0.58).min(640.) } else { 268. };
                let max = if wide {
                    (w * 0.8).max(min)
                } else {
                    (w * 0.48).min(740.)
                };
                let layout = crate::layouts::active();
                let side = egui::SidePanel::right(egui::Id::new((
                    "inspector",
                    wide,
                    layout.map(|l| l.panel),
                )))
                .default_width(if wide {
                    min
                } else {
                    layout.map_or_else(
                        || (w * 0.26).clamp(285., 410.),
                        |l| w * l.panel as f32 / 100.,
                    )
                })
                .width_range(min..=max)
                .frame(
                    egui::Frame::NONE
                        .fill(ctx.style().visuals.window_fill)
                        .inner_margin(13),
                )
                .resizable(true)
                .show(ctx, |ui| {
                    ui.add_enabled_ui(enabled, |ui| self.inspector(ui));
                });
                if !wide && self.live {
                    let (ratio, mode) = self.view.layout();
                    crate::layouts::remember(
                        ratio,
                        mode,
                        (100. * side.response.rect.width() / w.max(1.)).round() as u8,
                    );
                }
            }
            egui::CentralPanel::default()
                .frame(
                    egui::Frame::NONE
                        .fill(ctx.style().visuals.panel_fill)
                        .inner_margin(if self.overlay.is_some() { 14 } else { 0 }),
                )
                .show(ctx, |ui| {
                    if !enabled {
                        ui.disable();
                    }
                    if self.sheet() {
                        self.manager(ui);
                    } else if self.live {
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
        }
        if !self.close && self.pending.is_none() && self.settings.is_some() {
            self.settings_panel(ctx);
        }
        if self.close || self.pending.is_some() {
            let dialog = controls::modal(ctx, "confirm").show(ctx, |ui| {
                ui.set_width(440.);
                ui.heading(tr("확인", "Confirm"));
                ui.separator();
                if self.close {
                    ui.label(tr(
                        "저장하지 않은 변경을 버리고 종료할까요?",
                        "Discard unsaved changes and close?",
                    ));
                } else if let Some((question, _)) = &self.pending {
                    ui.label(prefs::label(question));
                }
                ui.separator();
                ui.with_layout(egui::Layout::right_to_left(egui::Align::Center), |ui| {
                    if skin::primary(ui, tr("확인", "Confirm")).clicked() {
                        if self.close {
                            self.exiting = true;
                            ctx.send_viewport_cmd(egui::ViewportCommand::Close);
                        } else if let Some((_, request)) = self.pending.take() {
                            self.send(request)
                        }
                    }
                    if ui.button(tr("취소", "Cancel")).clicked() {
                        self.close = false;
                        self.pending = None;
                    }
                });
            });
            if dialog.should_close() {
                if self.close {
                    self.close = false;
                } else {
                    self.pending = None;
                }
            }
        }
        if self.waiting || self.live {
            ctx.request_repaint_after(Duration::from_millis(200));
        }
    }
}
