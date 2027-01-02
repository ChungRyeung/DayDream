//! V3 Windows inspector. Each form is replaced as a unit. No enabled
//! control or confirmation dialog survives a revision change.
use super::*;
use crate::work::{Form, Keyboard, decode_string};
use windows::Win32::Foundation::E_FAIL;
use windows::Win32::UI::Controls::{
    DRAWITEMSTRUCT, ODS_DISABLED, ODS_FOCUS, ODS_SELECTED, ODT_BUTTON,
};
use windows::Win32::UI::Shell::{
    FOS_DONTADDTORECENT, FOS_FORCEFILESYSTEM, FOS_PICKFOLDERS, FileOpenDialog, IFileOpenDialog,
    SIGDN_FILESYSPATH,
};
mod compose;
mod confirm;
mod controls;
mod dialog;
mod editor;
pub(super) mod fields;
mod icons;
mod settings;
mod shelf;
mod typing;
use controls::{create, edit, place, read, set};
pub(super) use typing::COMMIT;
mod buttons;
pub(super) use buttons::draw_button;
const NAV: [&str; 12] = [
    "실행 목록",
    "새 작업",
    "현황",
    "참여 CLI",
    "작업 개입",
    "변경 검토",
    "작업실",
    "캔버스",
    "집중",
    "독립 CLI",
    "사용량",
    "관리",
];
const EN: [&str; 12] = [
    "Runs",
    "New",
    "Status",
    "Live CLI",
    "Intervene",
    "Review",
    "Home",
    "Canvas",
    "Focus",
    "Solo CLI",
    "Usage",
    "Manage",
];
struct Row {
    label: HWND,
    input: HWND,
    browse: Option<HWND>,
}
pub(super) struct Desk {
    parent: HWND,
    nav: Vec<HWND>,
    status: HWND,
    monitor: HWND,
    theme: HWND,
    settings: HWND,
    home: HWND,
    links: Vec<(HWND, usize, usize)>,
    pub(super) usage_details: bool,
    shelf: Option<shelf::Shelf>,
    info: std::cell::Cell<[f32; 4]>,
    dismiss: HWND,
    back_home: bool,
    jump: HWND,
    focus: HWND,
    pub(super) folded: bool,
    section: HWND,
    paging: [HWND; 2],
    active_card: usize,
    card_page: std::cell::Cell<usize>,
    card_size: std::cell::Cell<usize>,
    bright: bool,
    title: HWND,
    body: HWND,
    rows: Vec<Row>,
    actions: Vec<HWND>,
    cards: Vec<(HWND, usize)>,
    canvas: bool,
    form: Form,
    pub(super) generation: u64,
    keyboard: Keyboard,
    waiting: bool,
    wide: bool,
    panel_width: f32,
    state: String,
}
enum Intent {
    Action(u64, String, String),
    Folder(u64, HWND),
    Capture(HWND),
    Palette,
    Settings,
    Shelf(HWND),
    CardPage(bool),
    Focus,
}
impl Desk {
    pub(super) fn new(parent: HWND) -> Result<Self> {
        let mut nav = Vec::new();
        let local = crate::standalone::active();
        let mut captions = if local { crate::standalone::NAV } else { NAV };
        if local && crate::standalone::native_core() {
            captions[6] = "실행 목록";
        }
        for caption in captions {
            nav.push(create(parent, 'b', caption)?)
        }
        if local && crate::standalone::native_core() {
            for caption in [
                "스킬 관리",
                "개인 봇",
                "휴대폰 연결",
                "플랜 사용량",
                "하위 흐름",
                "프로젝트",
            ] {
                nav.push(create(parent, 'b', caption)?)
            }
        }
        Ok(Self {
            parent,
            nav,
            status: create(parent, 's', "DayDream · 연결 중")?,
            theme: create(
                parent,
                'b',
                if crate::prefs::light() {
                    "어두운 배경"
                } else {
                    "밝은 배경"
                },
            )?,
            settings: create(parent, 'b', "환경 설정")?,
            home: create(parent, 'b', "새 실행")?,
            links: Vec::new(),
            usage_details: false,
            shelf: None,
            info: std::cell::Cell::new([0.; 4]),
            dismiss: create(parent, 'b', "관리 창 닫기")?,
            back_home: false,
            jump: create(parent, 'b', "참여 CLI")?,
            focus: create(parent, 'b', "집중 화면")?,
            folded: false,
            paging: [
                create(parent, 'b', "이전 카드")?,
                create(parent, 'b', "다음 카드")?,
            ],
            active_card: 0,
            card_page: std::cell::Cell::new(0),
            card_size: std::cell::Cell::new(1),
            section: create(parent, 's', "담당 에이전트")?,
            bright: crate::prefs::light(),
            monitor: create(
                parent,
                'b',
                if local && crate::standalone::native_core() {
                    "현황 · Alt+7"
                } else if local {
                    "도움 · Alt+7"
                } else {
                    "자원 · Alt+7"
                },
            )?,
            title: create(parent, 's', "")?,
            body: edit(parent, 'r', "")?,
            rows: vec![],
            cards: vec![],
            canvas: false,
            actions: vec![],
            form: Form::default(),
            generation: 0,
            keyboard: Keyboard::default(),
            waiting: false,
            wide: false,
            panel_width: crate::layouts::active().map_or(0.39, |v| v.panel as f32 / 100.),
            state: "워크플로우를 선택하거나 새 작업을 시작하세요.".into(),
        })
    }
    fn lock(&mut self, waiting: bool) {
        self.waiting = waiting;
        // SAFETY: all HWNDs are live child controls of the current UI thread.
        unsafe {
            for h in self
                .nav
                .iter()
                .chain(&self.actions)
                .chain(self.links.iter().map(|(h, _, _)| h))
                .chain([&self.home, &self.dismiss])
                .chain(&self.paging)
                .chain(self.cards.iter().map(|(h, _)| h))
                .chain(std::iter::once(&self.monitor))
                .chain(self.rows.iter().map(|r| &r.input))
            {
                let _ = EnableWindow(*h, !waiting);
            }
        }
        set(
            self.status,
            if waiting {
                "처리 중 · 결과를 기다리는 중입니다."
            } else {
                &self.state
            },
        );
    }
    pub(super) fn blocks_canvas(&self) -> bool {
        self.waiting || self.wide
    }
    pub(super) fn owns_input(&self, h: HWND) -> bool {
        self.rows.iter().any(|row| row.input == h) || crate::ime::composing(h)
    }
    fn discard_prompt(&self) -> &'static str {
        if self.composing() || self.form.title == "명령 팔레트" {
            return "";
        }
        let dirty = self.values().is_none_or(|values| {
            values.iter().zip(&self.form.fields).any(|(value, field)| {
                !matches!(field.kind, 'r' | 't') && value != &field.value.replace("\r\n", "\n")
            })
        });
        if !dirty {
            ""
        } else if crate::prefs::english() {
            "Discard the edited fields and continue?"
        } else {
            "입력한 변경을 버리고 이동할까요?"
        }
    }
    pub(super) fn nav(&mut self, index: usize) -> bool {
        if self.waiting {
            return true;
        }
        if !self.discard_prompt().is_empty() {
            // SAFETY: defer the modal until the mutable window borrow is
            // released. No pointer crosses the message queue.
            return unsafe {
                PostMessageW(
                    Some(self.parent),
                    CONFIRM_NAV,
                    WPARAM(index),
                    LPARAM(self.form.revision as isize),
                )
                .is_ok()
            };
        }
        let Some(frame) = self.nav_frame(index) else {
            set(self.status, "입력 길이와 선택 항목을 확인하세요.");
            return true;
        };
        self.lock(true);
        pipe::emit(&frame)
    }
    pub(super) fn edit_graph(&mut self, event: String) -> bool {
        if self.waiting {
            return true;
        }
        self.lock(true);
        pipe::emit(&format!("EDIT\t{}\t{event}", self.form.revision))
    }
    pub(super) fn select(&mut self, i: usize) -> bool {
        let ok = pipe::emit(&format!("PICK\t{}\t{i}", self.generation));
        // A pick outside the role pane preserves the open plan or review.
        if self.raw().is_some() {
            self.lock(true)
        }
        ok
    }
    fn populate(&mut self, form: Form) -> Result<()> {
        if form.revision <= self.form.revision {
            return Err(Error::new(E_FAIL, "Stale form"));
        }
        if self.composing() {
            self.back_home = true
        } else if !crate::work::manager(&self.form.title) {
            self.back_home = false
        }
        if let Some(shelf) = self.shelf.take() {
            shelf.destroy()?;
        }
        let collection = form.collection();
        // SAFETY: children of this live parent are created on its UI thread.
        unsafe {
            for (h, _, _) in self.links.drain(..) {
                DestroyWindow(h)?
            }
            for row in self.rows.drain(..) {
                for h in [Some(row.input), Some(row.label), row.browse]
                    .into_iter()
                    .flatten()
                {
                    DestroyWindow(h)?
                }
            }
            for (h, _) in self.cards.drain(..) {
                DestroyWindow(h)?
            }
            for h in self.actions.drain(..) {
                DestroyWindow(h)?
            }
        }
        if form.title != "로컬 작업실" && self.folded {
            self.folded = false;
            set(self.focus, "집중 화면");
        }
        set(self.title, crate::prefs::label(&form.title));
        set(self.body, &form.text);
        // No approval controls unless the entire page reached the EDIT.
        if read(self.body).as_deref() != Some(form.text.replace("\r\n", "\n").as_str()) {
            return Err(Error::new(E_FAIL, "Incomplete workbench page"));
        }
        if let Some(items) = collection {
            self.shelf = Some(shelf::Shelf::new(self.parent, items)?);
        }
        for f in &form.fields {
            let label = create(self.parent, 's', crate::prefs::label(&f.label))?;
            let input = if f.kind == 'c' {
                controls::combo(self.parent, f)?
            } else {
                let kind = if f.kind == 'm' && form.title == "새 실행" {
                    'u'
                } else {
                    f.kind
                };
                edit(self.parent, kind, &f.value)?
            };
            let browse = match f.kind {
                'f' => Some(create(self.parent, 'b', "찾기")?),
                'm' if f.label == "채택할 결과" || f.label == "리뷰 의견" => {
                    Some(create(self.parent, 'b', "화면 복사")?)
                }
                _ => None,
            };
            self.rows.push(Row {
                label,
                input,
                browse,
            })
        }
        for (label, _) in &form.actions {
            self.actions.push(create(self.parent, 'b', label)?)
        }
        if form.title != "사용량 대시보드" && !form.title.starts_with("사용량") {
            self.usage_details = false;
        }
        self.canvas = false;
        self.form = form;
        if self.composing() {
            self.compose_controls()?;
        } else if self.form.title == "명령 팔레트"
            && self.form.fields.len() == 2
            && self.form.actions.len() == 3
        {
            self.card_page.set(0);
            for (index, (name, _)) in self.form.fields[1].choices.iter().enumerate() {
                self.links.push((create(self.parent, 'b', name)?, 1, index));
            }
        }
        self.keyboard = Keyboard::default();
        self.lock(false);
        Ok(())
    }
    fn sync_cards(&mut self, overlay: &visual::Overlay) -> Result<()> {
        self.canvas = overlay.board_visible();
        if self.canvas && self.cards.is_empty() && self.form.title == "로컬 작업실" {
            for (index, name, role, summary, selected) in overlay.inspector_rows() {
                if selected {
                    self.active_card = self.cards.len();
                    self.card_page.set(usize::MAX);
                }
                let icon = if selected {
                    "●"
                } else {
                    match role.as_str() {
                        "workspace" => "▱",
                        "input" => "▤",
                        _ => "✧",
                    }
                };
                let label = format!(
                    "{}    {}\n{}",
                    icon,
                    name.replace(['\r', '\n'], " "),
                    summary.replace(['\r', '\n'], " ")
                );
                self.cards.push((create(self.parent, 'b', &label)?, index))
            }
        }
        Ok(())
    }
    pub(super) fn layout(&self, width: f32, height: f32, scale: f32, font: HFONT) -> f32 {
        palette::select(self.bright);
        if !self.dialog(width, height) {
            compose::hide(self.dismiss);
            if let Some(s) = &self.shelf {
                s.hide()
            }
        }
        if self.composing() {
            self.compose_layout(width, height, scale, font);
            return width;
        }
        if self.dialog(width, height) {
            self.dialog_layout(width, height, scale, font);
            return width;
        }
        for &(b, _, _) in &self.links {
            compose::hide(b)
        }
        if self.form.title == "사용량 대시보드"
            && width >= 940.
            && height >= 550.
            && !self.usage_details
            && !self.wide
        {
            self.hide_controls();
            return width;
        }
        if self.nav.len() == 18 && !self.wide && width >= 940. && height >= 550. && self.canvas {
            place(self.home, font, scale, [7., 11., 31., 31.]);
        } else {
            compose::hide(self.home)
        }
        let modern =
            self.canvas && self.nav.len() == 18 && !self.wide && width >= 940. && height >= 550.;
        let board = modern && self.form.title == "로컬 작업실" && self.rows.len() == 3;
        let usage = self.form.title.starts_with("사용량")
            && self.nav.len() == 18
            && !self.wide
            && width >= 940.;
        let live = !usage
            && !self.canvas
            && self.nav.len() == 18
            && !self.wide
            && self.generation > 0
            && width >= 960.
            && height >= 600.;
        let span = if board {
            if self.folded {
                0.
            } else {
                (width * 0.229).clamp(340., 386.)
            }
        } else if usage {
            (width * 0.239).clamp(368., 449.)
        } else if live {
            let ratio = crate::layouts::active()
                .map_or(self.panel_width - 0.135, |v| f32::from(v.panel) / 100.);
            (width * ratio)
                .clamp(if self.rows.len() >= 4 { 422. } else { 364. }, 740.)
                .min(width * 0.48)
        } else if modern {
            let desired =
                if self.rows.len() > 4 || (self.actions.len() > 6 && self.cards.is_empty()) {
                    391.
                } else {
                    354.
                };
            let ratio = crate::layouts::active()
                .map_or(self.panel_width - 0.16, |v| f32::from(v.panel) / 100.);
            (width * ratio).clamp(desired, 610.).min(width - 548.)
        } else if self.wide {
            (width - 12.).max(1.)
        } else {
            (width * self.panel_width)
                .clamp(420., 1100.)
                .min(width * 0.58)
        };
        let left = width - span;
        let x = left + 10.;
        let w = span - 20.;
        let small = height < 670.;
        let step = if small {
            28.
        } else if modern {
            36.
        } else {
            34.
        };
        let pos = |control, dx: f32, y: f32, dw: f32, h: f32| {
            place(control, font, scale, [x + dx, y, dw.max(2.), h.max(2.)])
        };
        let buttons = |set: &[HWND], start: f32, n: usize| {
            let col = w / n as f32;
            for (i, b) in set.iter().enumerate() {
                pos(
                    *b,
                    (i % n) as f32 * col,
                    start + (i / n) as f32 * step,
                    col - 3.,
                    step - 3.,
                )
            }
        };
        let top;
        // SAFETY: only hide controls owned by this desk on the window thread.
        let hide = |handle| unsafe {
            let _ = ShowWindow(handle, SW_HIDE);
        };
        hide(self.section);
        hide(self.jump);
        hide(self.settings);
        for h in self.paging {
            hide(h)
        }
        if !board {
            hide(self.focus);
            // SAFETY: restore normal scrolling for the same read-only control.
            unsafe {
                let _ = windows::Win32::UI::Controls::ShowScrollBar(self.body, SB_VERT, true);
            }
        }
        if modern {
            self.topbar(width, font, scale);
            if board {
                self.inspector(left, span, height, font, scale);
                return left;
            }
            for (i, b) in [self.nav[17], self.nav[7], self.nav[11], self.monitor]
                .into_iter()
                .enumerate()
            {
                pos(b, i as f32 * w * 0.25, 62., w * 0.25 - 5., 28.)
            }
            hide(self.nav[16]);
            buttons(&[self.nav[8], self.nav[2], self.nav[3]], 110., 3);
            top = 118. + step;
            pos(self.status, 1., top, w - 3., 20.);
        } else {
            hide(self.theme);
            if usage {
                for (i, b) in self.nav.iter().enumerate() {
                    if ![6, 7, 17].contains(&i) {
                        hide(*b)
                    }
                }
                buttons(
                    &[self.nav[7], self.nav[6], self.nav[17], self.settings],
                    11.,
                    4,
                );
                top = step + 14.;
                pos(self.monitor, w - 112., top - 3., 109., 24.);
                pos(self.status, 1., top, w - 118., 20.);
            } else if live {
                let showing = [6, 8, 7, 1, 17, 15, 12];
                for (i, b) in self.nav.iter().enumerate() {
                    if !showing.contains(&i) {
                        hide(*b)
                    }
                }
                buttons(
                    &[
                        self.nav[6],
                        self.nav[8],
                        self.nav[7],
                        self.nav[1],
                        self.nav[17],
                        self.nav[15],
                        self.nav[12],
                        self.settings,
                    ],
                    11.,
                    4,
                );
                top = 2. * step + 18.;
                pos(self.monitor, w - 112., top - 3., 109., 24.);
                pos(self.status, 1., top, w - 118., 20.);
            } else {
                for h in &self.nav[12..] {
                    hide(*h)
                }
                buttons(&self.nav[..12], 10., 4);
                top = 3. * step + 13.;
                pos(self.status, 0., top, w - 152., 22.);
                if self.nav.len() == 18 {
                    pos(self.settings, w - 148., top - 3., 33., 24.);
                }
                pos(self.monitor, w - 110., top - 3., 107., 24.);
            }
        }
        pos(self.title, 0., top + 25., w, 25.);
        let mut actions = Vec::new();
        for (&h, (caption, _)) in self.actions.iter().zip(&self.form.actions) {
            // On the board each global command is already a keyboard-accessible
            // control. Leave the footer for graph-specific commands.
            if modern
                && self.form.title == "로컬 작업실"
                && matches!(
                    caption.as_str(),
                    "파일 선택"
                        | "노드 편집"
                        | "실행 순서"
                        | "저장"
                        | "실행 준비"
                        | "폴더 열기"
                        | "실행 목록"
                        | "현황 · 기록"
                        | "노드 추가"
                )
            {
                hide(h)
            } else {
                actions.push(h)
            }
        }
        let a_cols = if actions.len() >= 5 || actions.len() == 3 {
            3
        } else {
            actions.len().clamp(1, 2)
        };
        let bottom = height - 9. - actions.len().div_ceil(a_cols) as f32 * step;
        buttons(&actions, bottom, a_cols);
        let body_top = top + 53.;
        let room = (bottom - body_top - 12.).max(64.);
        let label = (w * if self.rows.len() < 4 { 0.39 } else { 0.32 }).min(216.);
        let n = self.rows.len() as f32;
        let multi = self.form.fields.iter().filter(|f| f.kind == 'm').count() as f32;
        let row_h = step.min(((room - 64.) / n.max(1.)).max(21.));
        let extra = if multi > 0. {
            ((room - 76. - row_h * n) / multi).clamp(0., if n < 3. { 146. } else { 39. })
        } else {
            0.
        };
        let mut y = bottom - 4. - n * row_h - extra * multi;
        let first = modern
            && !self.cards.is_empty()
            && self
                .form
                .fields
                .first()
                .is_some_and(|f| f.label == "선택한 노드");
        let count = if modern {
            self.cards
                .len()
                .min(((y - body_top - 60.) / 47.).max(0.) as usize)
        } else {
            0
        };
        let card_h = ((y - body_top - 68.) / count.max(1) as f32).clamp(47., 73.);
        let pick_y = y - count as f32 * card_h;
        let cards_y = pick_y + if first { row_h } else { 0. };
        pos(self.body, 0., body_top, w - 3., pick_y - body_top - 9.);
        for (i, (card, _)) in self.cards.iter().enumerate() {
            if i < count {
                pos(*card, 0., cards_y + card_h * i as f32, w - 3., card_h - 6.)
            } else {
                hide(*card)
            }
        }
        for (index, (r, f)) in self.rows.iter().zip(&self.form.fields).enumerate() {
            if first && index == 0 {
                pos(r.label, 0., pick_y, label - 3., row_h - 3.);
                pos(r.input, label, pick_y, w - label - 3., 310.);
                y += row_h;
                continue;
            }
            let h = if f.kind == 'm' { row_h + extra } else { row_h };
            let space = if r.browse.is_some() {
                if f.kind == 'f' { 57. } else { 82. }
            } else {
                0.
            };
            pos(r.label, 0., y, label - 3., h - 3.);
            pos(
                r.input,
                label,
                y,
                w - label - space - 3.,
                if f.kind == 'c' { 310. } else { h - 4. },
            );
            if let Some(b) = r.browse {
                pos(b, w - space, y, space - 3., row_h - 3.)
            }
            y += h;
        }
        left
    }
    fn intent(&self, src: HWND) -> Option<Intent> {
        if self.waiting {
            return None;
        }
        let rev = self.form.revision;
        if src == self.dismiss {
            let nav = if self.form.title == "명령 팔레트" {
                24
            } else if self.back_home {
                23
            } else {
                7
            };
            let confirm = if self.form.title != "명령 팔레트"
                && self.rows.iter().zip(&self.form.fields).any(|(row, f)| {
                    matches!(f.kind, 'e' | 'm' | 'f')
                        && read(row.input).is_none_or(|s| s != f.value.replace("\r\n", "\n"))
                }) {
                if crate::prefs::english() {
                    "Discard unsaved changes in this panel?"
                } else {
                    "이 창에서 입력한 내용을 저장하지 않고 닫을까요?"
                }
            } else {
                ""
            };
            return Some(Intent::Action(rev, confirm.into(), self.nav_frame(nav)?));
        }
        if self.shelf.as_ref().is_some_and(|s| s.contains(src)) {
            return Some(Intent::Shelf(src));
        }
        if src == self.home {
            return Some(Intent::Action(
                rev,
                self.discard_prompt().into(),
                self.nav_frame(23)?,
            ));
        }
        if let Some((_, field, pick)) = self.links.iter().find(|(h, _, _)| *h == src) {
            let i = match field {
                1 if self.form.title == "명령 팔레트" => 0,
                10 => {
                    return Some(Intent::Action(
                        rev,
                        self.discard_prompt().into(),
                        self.nav_frame(24)?,
                    ));
                }
                7 => 3,
                8 => 4,
                0 => 7,
                _ => return None,
            };
            // SAFETY: indices are taken from the current revision's combo choices.
            unsafe {
                SendMessageW(
                    self.rows[*field].input,
                    CB_SETCURSEL,
                    Some(WPARAM(*pick)),
                    None,
                );
            }
            return self.intent(self.actions[i]);
        }
        if let Some((_, index)) = self.cards.iter().find(|(h, _)| *h == src) {
            return Some(Intent::Action(
                rev,
                String::new(),
                format!("EDIT\t{rev}\tedit\t{index}\t0\t0\t0"),
            ));
        }
        if let Some(i) = self.paging.iter().position(|h| *h == src) {
            return Some(Intent::CardPage(i == 1));
        }
        if src == self.focus {
            return Some(Intent::Focus);
        }
        if src == self.theme {
            return Some(Intent::Palette);
        }
        if src == self.settings {
            return Some(Intent::Settings);
        }
        if src == self.jump {
            let selected = controls::choice(self.rows.first()?.input, self.form.fields.first()?)?
                .parse::<usize>()
                .ok()?;
            return Some(Intent::Action(
                rev,
                String::new(),
                format!("EDIT\t{rev}\tparticipant\t{selected}\t0\t0\t0"),
            ));
        }
        if src == self.monitor {
            return Some(Intent::Action(
                rev,
                self.discard_prompt().into(),
                self.nav_frame(14)?,
            ));
        }
        if let Some(i) = self.nav.iter().position(|&b| b == src) {
            if i == 8 && self.canvas && self.form.title == "로컬 작업실" && self.rows.len() == 3
            {
                let pick = self
                    .form
                    .actions
                    .iter()
                    .position(|(s, _)| s == "선택 편집")?;
                return self.intent(self.actions[pick]);
            }
            return Some(Intent::Action(
                rev,
                self.discard_prompt().into(),
                self.nav_frame(if i >= 12 { i + 3 } else { i })?,
            ));
        }
        if let Some(i) = self.rows.iter().position(|r| r.browse == Some(src)) {
            let h = self.rows[i].input;
            return Some(if self.form.fields[i].kind == 'f' {
                Intent::Folder(rev, h)
            } else {
                Intent::Capture(h)
            });
        }
        let i = self.actions.iter().position(|&b| b == src)?;
        let values = self.values();
        let Some(frame) = values.and_then(|values| self.form.request(false, i, &values)) else {
            set(
                self.status,
                "선택 항목과 입력 길이(칸당 64 KiB)를 확인하세요.",
            );
            return None;
        };
        Some(Intent::Action(rev, self.form.actions[i].1.clone(), frame))
    }
    fn values(&self) -> Option<Vec<String>> {
        self.rows
            .iter()
            .zip(&self.form.fields)
            .map(|(r, f)| {
                if f.kind == 'c' {
                    controls::choice(r.input, f)
                } else {
                    read(r.input)
                }
            })
            .collect()
    }
    fn nav_frame(&self, index: usize) -> Option<String> {
        if self.composing() {
            self.form.request(true, index, &self.values()?)
        } else {
            self.form.request(true, index, &[])
        }
    }
}
fn folder(hwnd: HWND) -> Result<String> {
    // SAFETY: COM is initialized STA on the UI thread. The shell allocates
    // the returned string with the task allocator. Conversion precedes free.
    unsafe {
        let d: IFileOpenDialog = CoCreateInstance(&FileOpenDialog, None, CLSCTX_INPROC_SERVER)?;
        d.SetOptions(
            d.GetOptions()? | FOS_PICKFOLDERS | FOS_FORCEFILESYSTEM | FOS_DONTADDTORECENT,
        )?;
        d.Show(Some(hwnd))?;
        let p = d.GetResult()?.GetDisplayName(SIGDN_FILESYSPATH)?;
        let s = p.to_string();
        CoTaskMemFree(Some(p.0.cast()));
        Ok(s?)
    }
}
pub(super) const CONFIRM_NAV: u32 = 0x8000 + 127;
pub(super) fn deferred_nav(hwnd: HWND, index: usize, revision: u64) {
    let Some(Some(intent)) = with_window(|app| {
        let d = app.desk.as_ref()?;
        if d.form.revision != revision || d.waiting {
            return None;
        }
        Some(Intent::Action(
            revision,
            d.discard_prompt().into(),
            d.nav_frame(index)?,
        ))
    }) else {
        return;
    };
    execute_intent(hwnd, intent)
}
pub(super) fn press(hwnd: HWND, src: HWND) {
    let Some(Some(intent)) = with_window(|app| app.desk.as_ref()?.intent(src)) else {
        return;
    };
    let intent = if matches!(intent, Intent::Settings) {
        let Some(next) = settings::menu(hwnd, src) else {
            return;
        };
        next
    } else {
        intent
    };
    execute_intent(hwnd, intent)
}
fn execute_intent(hwnd: HWND, intent: Intent) {
    match intent {
        Intent::Settings => {}
        Intent::Shelf(button) => {
            with_window(|app| {
                if let Some(d) = &app.desk
                    && let Some(s) = &d.shelf
                {
                    s.pick(d, button);
                    d.refresh_shelf(app.view.width, app.view.height, app.scale(), app.font);
                    app.redraw(hwnd);
                }
            });
        }
        Intent::CardPage(next) => {
            with_window(|app| {
                if let Some(d) = &app.desk {
                    let pages = if d.form.title == "명령 팔레트" {
                        d.card_size.get().max(1)
                    } else {
                        d.cards.len().div_ceil(d.card_size.get().max(1)).max(1)
                    };
                    d.card_page.set(
                        (d.card_page.get().min(pages - 1) + if next { 1 } else { pages - 1 })
                            % pages,
                    );
                    let _ = app.layout(hwnd);
                    app.redraw(hwnd);
                }
            });
        }
        Intent::Focus => {
            with_window(|app| {
                if let Some(d) = app.desk.as_mut() {
                    if crate::standalone::native_core() {
                        if !d.nav(26) {
                            app.end_stream(hwnd, true);
                        }
                        return;
                    }
                    d.folded = !d.folded;
                    set(
                        d.focus,
                        if d.folded {
                            "패널 열기"
                        } else {
                            "집중 화면"
                        },
                    );
                    let _ = app.layout(hwnd);
                    app.overlay.fit(&app.view);
                    app.redraw(hwnd);
                }
            });
        }
        Intent::Palette => {
            with_window(|app| {
                if let Some(d) = app.desk.as_mut() {
                    d.bright = !d.bright;
                    crate::prefs::set_light(d.bright);
                    set(
                        d.theme,
                        if d.bright {
                            "어두운 배경"
                        } else {
                            "밝은 배경"
                        },
                    );
                    app.view.contrast = false;
                    let _ = app.layout(hwnd);
                    // SAFETY: redraw of the active workbench's own controls.
                    unsafe {
                        let _ =
                            RedrawWindow(Some(hwnd), None, None, RDW_INVALIDATE | RDW_ALLCHILDREN);
                    }
                }
            });
        }
        Intent::Folder(rev, input) => {
            if let Ok(path) = folder(hwnd) {
                with_window(|app| {
                    if app.desk.as_ref().is_some_and(|d| d.form.revision == rev) {
                        set(input, &path)
                    }
                });
            }
        }
        Intent::Capture(input) => {
            with_window(|app| {
                if let Some(l) = &app.view.live
                    && let Some(slot) = l.slot_for(app.view.selected)
                    && let Some(p) = l.mirror.pane(slot)
                {
                    set(input, p.terminal().lines().join("\n").trim());
                }
            });
        }
        Intent::Action(rev, confirm, frame) => {
            if !confirm.is_empty() && !confirm::ask(hwnd, crate::prefs::label(&confirm)) {
                return;
            }
            with_window(|app| {
                if let Some(d) = &mut app.desk
                    && d.form.revision == rev
                    && !d.waiting
                {
                    d.lock(true);
                    if !pipe::emit(&frame) {
                        app.end_stream(hwnd, true)
                    }
                }
            });
        }
    }
}
impl Window {
    pub(super) fn desk_message(&mut self, hwnd: HWND, line: &str) -> Option<()> {
        let d = self.desk.as_mut()?;
        if let Some(raw) = line.strip_prefix("LAYOUT\t") {
            let v: Vec<u32> = raw
                .split('\t')
                .map(str::parse)
                .collect::<std::result::Result<_, _>>()
                .ok()?;
            let [
                width @ 32..=56,
                split @ 28..=67,
                zoom @ 100..=200,
                en @ 0..=1,
                contrast @ 0..=1,
            ] = v[..]
            else {
                return None;
            };
            d.panel_width = width as f32 / 100.;
            self.view.split = split as f32 / 100.;
            self.view.zoom = zoom as f32 / 100.;
            self.view.english = en == 1;
            set(
                d.monitor,
                if en == 1 {
                    "Stats · Alt+7"
                } else {
                    "자원 · Alt+7"
                },
            );
            self.view.contrast = contrast == 1;
            for (h, caption) in d.nav.iter().zip(if self.view.english { EN } else { NAV }) {
                set(*h, caption)
            }
            self.layout(hwnd).ok()?;
            self.redraw(hwnd);
        } else if let Some(raw) = line.strip_prefix("VIS\t") {
            self.overlay.install(raw, d.form.revision)?;
            d.sync_cards(&self.overlay).ok()?;
            let search = if d.form.title == "명령 팔레트" {
                d.rows.first().map(|r| r.input)
            } else {
                None
            };
            self.layout(hwnd).ok()?;
            self.outline.close(&self.view);
            if let Some(input) = search {
                // SAFETY: focus the search box belonging to the new form, never a terminal.
                unsafe {
                    let _ = SetFocus(Some(input));
                }
            }
            self.redraw(hwnd)
        } else if let Some(raw) = line.strip_prefix("FORM\t") {
            let f = Form::parse(raw)?;
            self.overlay.clear();
            if let Some(v) = crate::layouts::changed() {
                self.view.split = v.split as f32 / 100.;
                d.panel_width = v.panel as f32 / 100.;
                if let Some(l) = &mut self.view.live {
                    l.set_tile_layout(v.mode);
                }
            } else if let Some(l) = &self.view.live
                && l.control
                && d.generation > 0
            {
                crate::layouts::remember(
                    (self.view.split * 100.).round() as u8,
                    l.tile_mode(),
                    crate::layouts::active()
                        .map_or(((d.panel_width - 0.135) * 100.).round() as u8, |v| v.panel),
                );
            }
            d.populate(f).ok()?;
            self.view.live.as_mut()?.typing = false;
            self.layout(hwnd).ok()?;
            self.redraw(hwnd);
        } else if let Some(raw) = line.strip_prefix("RESET\t") {
            let next = raw.parse().ok()?;
            if next <= d.generation {
                return None;
            }
            d.generation = next;
            d.canvas = false;
            self.outline.close(&self.view);
            self.view.observe();
            self.view.live.as_mut()?.control = true;
            self.redraw(hwnd);
        } else if let Some(raw) = line.strip_prefix("STATE\t") {
            d.state = decode_string(raw)?;
            if !d.waiting {
                set(d.status, &d.state)
            }
        } else {
            let raw = line.strip_prefix("ACK\t")?;
            let (rev, seq) = raw.split_once('\t')?;
            if rev.parse::<u64>().ok()? == d.form.revision && !d.keyboard.accept(seq.parse().ok()?)
            {
                return None;
            }
        }
        Some(())
    }
    pub(super) fn expand(&mut self, hwnd: HWND) {
        if let Some(d) = &mut self.desk {
            d.wide = !d.wide;
            let _ = self.layout(hwnd);
            self.redraw(hwnd)
        }
    }
}
