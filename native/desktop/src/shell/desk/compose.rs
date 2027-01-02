//! Win32 controls over a Direct2D shell. The form and every click share one
//! revision. These controls never issue a provider call or approve a patch.
use super::*;
const BASE: u32 = 0x17181a;
const NAV: u32 = 0x151618;
const PANEL: u32 = 0x1e1f22;
const LINE: u32 = 0x34363b;
const FG: u32 = 0xecedef;
const META: u32 = 0xa0a4ab;
const PRIMARY: u32 = 0xa5e4cf;
const RAIL: [usize; 10] = [0, 7, 6, 15, 17, 11, 5, 12, 13, 14];
#[test]
fn responsive_form_stays_clear_of_the_footer() {
    for w in [850., 1024., 1040., 1200., 1390., 1920.] {
        for h in [520., 575., 602., 625., 681., 682., 749., 750., 830., 900.] {
            let grid = Grid::new(w, h);
            let (x, y, a, b) = grid.pair(3);
            let (_, top, _, height) = grid.pair(4);
            assert!(x + a <= grid.right && y + b <= top - 24., "{w}x{h}");
            assert!(top + height <= grid.bottom, "{w}x{h}");
        }
    }
}
pub(super) fn hide(h: HWND) {
    // SAFETY: called on the UI thread with one of the desk's live children.
    unsafe {
        if IsWindowVisible(h).as_bool() {
            let _ = ShowWindow(h, SW_HIDE);
        }
    }
}
fn tr<'a>(ko: &'a str, en: &'a str) -> &'a str {
    if crate::prefs::english() { en } else { ko }
}
struct Grid {
    left: f32,
    right: f32,
    x: f32,
    w: f32,
    h: f32,
    mode: f32,
    folder: f32,
    goal: f32,
    bottom: f32,
    card_h: f32,
    chips: bool,
    tall: bool,
}
impl Grid {
    fn new(w: f32, h: f32) -> Self {
        let (left, pane) = if w >= 1390. {
            (312., 440.)
        } else if w >= 1200. {
            (285., 365.)
        } else if w >= 1040. {
            (256., 320.)
        } else {
            (230., 270.)
        };
        let right = w - pane;
        let pad = (w * 0.022).clamp(17., 40.);
        let page = (right - left).min(820.);
        let x = left + pad + (right - left - page) * 0.5;
        let body = page - 2. * pad;
        let tall = h >= 750.;
        let chips = h >= 682. && body >= 389.;
        let mode = if tall {
            185.
        } else if h >= 602. {
            148.
        } else {
            113.
        };
        let folder = mode + if chips { 126. } else { 84. };
        let bottom = h - 61.;
        let goal = folder
            + if tall {
                199.
            } else if h >= 625. {
                167.
            } else {
                144.
            };
        Self {
            left,
            right,
            x,
            w: body,
            h,
            mode,
            folder,
            goal,
            bottom,
            card_h: ((h - 313.) / 4.).clamp(46., 86.),
            chips,
            tall,
        }
    }
    fn pair(&self, i: usize) -> (f32, f32, f32, f32) {
        let half = (self.w - 10.) * 0.5;
        if i == 4 {
            (
                self.x,
                self.goal + 26.,
                self.w,
                (self.bottom - self.goal - 39.).clamp(42., 157.),
            )
        } else {
            (
                self.x + if i == 3 { half + 10. } else { 0. },
                self.folder + if self.tall { 102. } else { 90. },
                half,
                if self.tall {
                    62.
                } else if self.h >= 625. {
                    52.
                } else {
                    38.
                },
            )
        }
    }
    fn role_y(&self) -> f32 {
        if self.h >= 660. { 199. } else { 176. }
    }
}
impl Desk {
    pub(in crate::shell) fn composing(&self) -> bool {
        self.nav.len() == 18
            && self.form.title == "새 실행"
            && self.form.fields.len() == 10
            && self.form.actions.len() == 10
    }
    pub(in crate::shell) fn edited_form(&self) -> bool {
        self.composing()
            && self.values().is_none_or(|v| {
                v[..7]
                    .iter()
                    .zip(&self.form.fields)
                    .any(|(x, f)| x != &f.value)
            })
    }
    pub(super) fn compose_controls(&mut self) -> Result<()> {
        self.links.push((
            create(self.parent, 'b', tr("명령  Ctrl+K", "Ctrl+K"))?,
            10,
            0,
        ));
        for (field, max) in [(0, 4), (7, 5), (8, 10)] {
            for (i, (text, value)) in self.form.fields[field]
                .choices
                .iter()
                .enumerate()
                .take(if field == 0 { 7 } else { max })
            {
                if value.is_empty() {
                    continue;
                }
                let label = if field == 0 {
                    match value.as_str() {
                        "team" => "세 AI 협업",
                        "local" => "로컬 모델 팀",
                        "branch" => "조건 분기",
                        "compete" => "후보 비교",
                        _ => continue,
                    }
                    .to_string()
                } else {
                    let (a, b) = text.split_once(" · ").unwrap_or((text, ""));
                    let (a, b) = if field == 8 {
                        (b.rsplit_once(" · ").map_or(b, |(t, _)| t), a)
                    } else {
                        (a, b)
                    };
                    format!(
                        "{}    {}\n{}",
                        if field == 8 { "◷" } else { "✧" },
                        a.replace(['\r', '\n'], " "),
                        b.replace(['\r', '\n'], " ")
                    )
                };
                self.links
                    .push((create(self.parent, 'b', &label)?, field, i));
            }
        }
        for (i, ko, en) in [
            (1, "선택한 프로젝트 폴더", "Project directory"),
            (9, "실행 찾기", "Search runs"),
        ] {
            let cue = windows::core::HSTRING::from(tr(ko, en));
            // SAFETY: the control copies the hint synchronously.
            unsafe {
                SendMessageW(
                    self.rows[i].input,
                    EM_SETCUEBANNER,
                    Some(WPARAM(1)),
                    Some(LPARAM(cue.as_ptr() as isize)),
                );
            }
        }
        Ok(())
    }
    pub(super) fn hide_controls(&self) {
        for h in [
            self.status,
            self.monitor,
            self.title,
            self.body,
            self.theme,
            self.home,
            self.settings,
            self.jump,
            self.focus,
            self.section,
        ]
        .into_iter()
        .chain(self.paging)
        .chain(self.nav.iter().copied())
        .chain(self.actions.iter().copied())
        .chain(self.cards.iter().map(|f| f.0))
        .chain(self.links.iter().map(|f| f.0))
        .chain(self.rows.iter().flat_map(|r| {
            [Some(r.input), Some(r.label), r.browse]
                .into_iter()
                .flatten()
        })) {
            hide(h);
        }
    }
    pub(super) fn compose_layout(&self, w: f32, h: f32, scale: f32, font: HFONT) {
        let g = Grid::new(w, h);
        let pos =
            |hw, x, y, ww: f32, hh: f32| place(hw, font, scale, [x, y, ww.max(2.), hh.max(2.)]);
        let btn = |i: usize, x, y, ww, hh| pos(self.actions[i], x, y, ww, hh);
        let field = |i: usize, x: f32, y: f32, ww: f32, hh: f32| {
            let r = &self.rows[i];
            hide(r.label);
            if self.form.fields[i].kind == 'c' {
                fields::resize(r.input, scale, hh - 5.);
                pos(r.input, x, y, ww, 300.);
            } else {
                pos(r.input, x, y, ww, hh)
            }
        };
        for b in [
            self.section,
            self.title,
            self.monitor,
            self.jump,
            self.focus,
            self.status,
            self.paging[0],
            self.paging[1],
        ] {
            hide(b)
        }
        for (i, b) in self.nav.iter().enumerate() {
            if !RAIL.contains(&i) {
                hide(*b)
            }
        }
        pos(self.home, 10., 11., 36., 36.);
        let step = ((h - 77.) / 12.).clamp(29., 43.);
        for (k, &i) in RAIL.iter().enumerate() {
            let y = if k < 7 {
                59. + step * k as f32
            } else {
                h - 10. - step * (12 - k) as f32
            };
            pos(self.nav[i], 9., y, 38., (step - 3.).min(36.));
        }
        pos(
            self.theme,
            9.,
            h - 10. - 2. * step,
            38.,
            (step - 3.).min(36.),
        );
        pos(self.settings, 9., h - 10. - step, 38., (step - 3.).min(36.));
        let side = g.left - 80.;
        btn(5, g.left - 84., 14., 72., 30.);
        field(9, 68., 88., side, 30.);
        btn(8, 68., 128., side, 35.);
        field(8, 68., 173., side, 31.);
        btn(4, 68., h - 54., side, 34.);
        let (x, ww) = (g.x, g.w);
        btn(9, g.right - 113., 13., 95., 32.);
        btn(6, x + ww - 94., g.mode - 3., 94., 26.);
        field(0, x, g.mode + 29., ww - 100., 31.);
        btn(7, x + ww - 94., g.mode + 29., 94., 31.);
        let fy = g.folder;
        btn(2, x + ww - 94., fy - 3., 94., 26.);
        field(1, x, fy + 27., ww - 72., 33.);
        if let Some(b) = self.rows[1].browse {
            pos(b, x + ww - 66., fy + 27., 66., 33.)
        }
        for i in 2..=4 {
            let (a, b, c, d) = g.pair(i);
            field(i, a, b, c, d);
        }
        btn(0, x + ww - 221., g.bottom + 6., 100., 36.);
        btn(1, x + ww - 114., g.bottom + 6., 114., 36.);
        let r = g.right + 16.;
        let rw = w - r - 16.;
        field(6, r, if h >= 660. { 100. } else { 82. }, rw, 31.);
        field(7, r, g.role_y() - 45., rw - 95., 32.);
        btn(3, r + rw - 89., g.role_y() - 45., 89., 32.);
        field(5, r, h - 71., rw, 32.);
        if !self.form.text.is_empty() {
            pos(self.body, r, h - 145., rw, 48.)
        } else {
            hide(self.body)
        }
        let mut n = 0;
        for &(b, field, index) in &self.links {
            match field {
                10 => pos(b, g.right - 219., 13., 99., 32.),
                0 if g.chips => {
                    let chip = (ww - 18.) / 4.;
                    pos(b, x + n as f32 * (chip + 6.), g.mode + 69., chip, 30.);
                    n += 1;
                }
                7 if g.role_y() + (index + 1) as f32 * g.card_h
                    <= h - if self.form.text.is_empty() {
                        105.
                    } else {
                        149.
                    } =>
                {
                    pos(
                        b,
                        r,
                        g.role_y() + index as f32 * g.card_h,
                        rw,
                        g.card_h - 7.,
                    );
                }
                8 if 217. + (index + 1) as f32 * 61. < h - 63. => {
                    pos(b, 68., 217. + index as f32 * 61., side, 55.);
                }
                _ => hide(b),
            }
        }
    }
    pub(in crate::shell) fn compose_paint(&self, p: &Painter, w: f32, h: f32) -> Result<()> {
        let g = Grid::new(w, h);
        p.begin(BASE);
        p.rect(0., 0., 56., h, NAV);
        p.rect(56., 0., g.left - 56., h, PANEL);
        p.rect(g.right, 0., w - g.right, h, PANEL);
        for x in [55., g.left - 1., g.right] {
            p.rect(x, 0., 1., h, LINE);
        }
        p.rect(56., 57., w - 56., 1., LINE);
        let txt =
            |s: &str, x, y, ww, hh, size, bold, c| p.text(s, x, y, ww, hh, size, bold, false, c);
        txt("실행", 73., 0., 100., 58., 16., true, FG);
        txt("실행 찾기", 69., 61., g.left - 85., 25., 12., true, META);
        let hovered = self
            .nav
            .iter()
            .chain([&self.theme, &self.settings, &self.home])
            .find(|&&h| fields::hovered(h))
            .and_then(|h| read(*h));
        txt(
            hovered.as_deref().unwrap_or("새 실행"),
            g.left + 20.,
            0.,
            g.right - g.left - 246.,
            58.,
            16.,
            true,
            FG,
        );
        let r = g.right + 16.;
        let rw = w - r - 16.;
        txt("역할 배정", r, 0., rw - 42., 58., 16., true, FG);
        let num = |i: usize| {
            self.form.fields[i]
                .choices
                .iter()
                .filter(|(_, id)| !id.is_empty())
                .count()
        };
        p.rounded(w - 53., 17., 35., 24., 12., 0x34363b);
        txt(
            &num(7).to_string(),
            w - 41.,
            17.,
            24.,
            24.,
            13.,
            true,
            PRIMARY,
        );
        if num(8) == 0 {
            txt(
                tr("새 작업을 시작하면", "Your runs will"),
                71.,
                244.,
                g.left - 85.,
                22.,
                13.,
                false,
                META,
            );
            txt(
                tr("여기에 기록이 쌓입니다.", "appear here."),
                71.,
                266.,
                g.left - 85.,
                22.,
                13.,
                false,
                META,
            );
        }
        if h >= 660. {
            txt("모델 허용 범위", r, 69., rw, 24., 13., true, FG)
        }
        txt("실행 범위", r, h - 102., rw, 26., 13., true, FG);
        txt(
            tr(
                "실행 전에 권한과 전송 내용을 검토합니다.",
                "Review access and inputs before running.",
            ),
            r,
            h - 34.,
            rw,
            23.,
            12.,
            false,
            META,
        );
        let (x, ww) = (g.x, g.w);
        if h >= 602. {
            txt(
                "DayDream",
                x,
                if g.tall { 85. } else { 68. },
                ww,
                22.,
                15.,
                true,
                PRIMARY,
            )
        }
        txt(
            tr("어떤 작업을 맡길까요?", "What would you like to build?"),
            x,
            if g.tall {
                112.
            } else if h >= 602. {
                94.
            } else {
                64.
            },
            ww,
            38.,
            (w * 0.0172).clamp(21., 28.),
            true,
            FG,
        );
        txt("작업 방식", x, g.mode, ww - 96., 23., 14., true, FG);
        p.rect(x, g.folder - 12., ww, 1., LINE);
        txt("작업 폴더", x, g.folder, ww - 96., 23., 14., true, FG);
        for (i, field) in self.form.fields.iter().enumerate().take(5).skip(2) {
            let (a, b, c, _) = g.pair(i);
            txt(&field.label, a, b - 25., c, 24., 14., true, FG);
        }
        if g.tall {
            txt(
                tr(
                    "폴더 안의 상대 경로를 한 줄에 하나씩 입력하세요.",
                    "Enter one relative path per line.",
                ),
                x,
                g.folder + 166.,
                ww,
                22.,
                12.,
                false,
                META,
            )
        }
        p.rect(g.left, h - 62., g.right - g.left, 1., LINE);
        let note = if self.waiting {
            tr("처리 중…", "Working…")
        } else {
            tr("초안 · 실행 전 검토", "Draft · Review first")
        };
        txt(note, x, h - 55., ww - 225., 36., 12., false, META);
        p.end()
    }
    pub(super) fn rail_icon(&self, button: HWND) -> Option<usize> {
        if button == self.home {
            return Some(23);
        }
        if !self.composing() {
            return None;
        }
        self.nav.iter().position(|h| *h == button).or_else(|| {
            if self.theme == button {
                Some(24)
            } else if self.settings == button {
                Some(25)
            } else {
                None
            }
        })
    }
}
