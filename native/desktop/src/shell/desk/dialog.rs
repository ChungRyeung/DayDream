//! Center the management sheet over the current graph. Only the native
//! controls on the sheet and the navigation bar can receive input here.
use super::*;
use compose::hide;
use windows::Win32::UI::Controls::EM_GETLINECOUNT;

struct Sheet {
    x: f32,
    y: f32,
    w: f32,
    h: f32,
    foot: f32,
    rail: f32,
    split: bool,
    cols: usize,
    step: f32,
}
impl Desk {
    pub(in crate::shell) fn detail_body(&self, src: HWND, w: f32, h: f32) -> bool {
        self.body == src && self.dialog(w, h) && self.form.title != "명령 팔레트"
    }
    pub(super) fn filter_commands(&self, w: f32, h: f32, scale: f32, font: HFONT) {
        let s = self.sheet(w, h);
        let query = read(self.rows[0].input)
            .unwrap_or_default()
            .trim()
            .to_lowercase();
        let items = &self.form.fields[1].choices;
        let col = (s.w - 32.) / 2.;
        let step = ((s.h - s.foot - 117.) / 9.).min(40.);
        let matched = self
            .links
            .iter()
            .filter(|(_, _, i)| crate::standalone::command_matches(&items[*i].1, &query))
            .count();
        let pages = matched.div_ceil(18).max(1);
        self.card_size.set(pages);
        let start = self.card_page.get().min(pages - 1) * 18;
        for (i, &h) in self.paging.iter().enumerate() {
            if pages > 1 {
                place(
                    h,
                    font,
                    scale,
                    [s.x + s.w - 100. + (i as f32) * 38., s.y + 66., 35., 33.],
                )
            } else {
                hide(h)
            }
        }
        let mut count = 0;
        for &(b, _, i) in &self.links {
            if crate::standalone::command_matches(&items[i].1, &query) {
                let index = count;
                count += 1;
                if !(start..start + 18).contains(&index) {
                    hide(b);
                    continue;
                }
                let count = index - start;
                place(
                    b,
                    font,
                    scale,
                    [
                        s.x + 20. + (count % 2) as f32 * col,
                        s.y + 106. + (count / 2) as f32 * step,
                        col - 8.,
                        step - 4.,
                    ],
                );
            } else {
                hide(b)
            }
        }
        if count == 0 {
            set(self.body, crate::prefs::label("검색 결과 없음"));
            place(
                self.body,
                font,
                scale,
                [s.x + 20., s.y + 111., s.w - 40., 44.],
            );
        } else {
            hide(self.body)
        }
    }
    fn sheet(&self, w: f32, h: f32) -> Sheet {
        let quick = self.form.title == "명령 팔레트";
        let collection = self.shelf.is_some();
        let wide = self.actions.len() >= 7 || self.rows.len() > 4 || self.form.text.len() > 1000;
        let width = (w - 42.).min(if quick {
            635.
        } else if collection {
            1030.
        } else if wide {
            896.
        } else {
            700.
        });
        let rail = if collection && !quick {
            (width * 0.27).clamp(208., 282.)
        } else {
            0.
        };
        let cols = self
            .actions
            .len()
            .clamp(1, (((width - 32.) / 146.) as usize).clamp(3, 5));
        let step = if h < 660. { 33. } else { 40. };
        let foot = step * self.actions.len().div_ceil(cols) as f32 + 16.;
        let split = !quick
            && (self.rows.len() >= 5 || self.form.title.starts_with("휴대폰"))
            && width - rail >= 525.;
        let lines = self.form.text.lines().count().clamp(3, 20) as f32;
        let rows = self.form.fields.len();
        let groups = if split { rows.div_ceil(2) } else { rows };
        let extra = self
            .form
            .fields
            .iter()
            .filter(|f| f.kind == 'm')
            .count()
            .min(2);
        let mut preferred = foot + 120. + lines * 20. + groups as f32 * 69. + extra as f32 * 72.;
        if collection {
            preferred = preferred.max(620.)
        }
        if quick {
            preferred = 540.
        }
        let start = if h < 620. { 60. } else { 104. };
        let height = preferred.clamp(330., 880.).min(h - start - 13.);
        Sheet {
            x: (w - width) * 0.5,
            y: start + (h - start - height) * 0.46,
            w: width,
            h: height,
            foot,
            cols,
            step,
            rail,
            split,
        }
    }
    pub(in crate::shell) fn dialog(&self, w: f32, h: f32) -> bool {
        self.canvas
            && !self.wide
            && self.nav.len() == 18
            && w >= 815.
            && h >= 510.
            && crate::work::manager(&self.form.title)
    }
    pub(super) fn refresh_shelf(&self, w: f32, h: f32, scale: f32, font: HFONT) {
        if let Some(list) = &self.shelf {
            let s = self.sheet(w, h);
            list.layout(
                self,
                [s.x + 12., s.y + 69., s.rail - 24., s.h - s.foot - 81.],
                scale,
                font,
            );
        }
    }
    pub(super) fn dialog_layout(&self, w: f32, h: f32, scale: f32, font: HFONT) {
        let s = self.sheet(w, h);
        let at =
            |b, x, y, width: f32, hh: f32| place(b, font, scale, [x, y, width.max(1.), hh.max(1.)]);
        for b in [
            self.title,
            self.section,
            self.focus,
            self.jump,
            self.paging[0],
            self.paging[1],
        ] {
            hide(b)
        }
        self.topbar(w, font, scale);
        at(self.home, 7., 11., 31., 31.);
        let step = ((w - 28.) / 9.).min(113.);
        for (i, b) in [
            self.nav[7],
            self.nav[17],
            self.nav[2],
            self.nav[8],
            self.nav[9],
            self.nav[16],
            self.nav[3],
            self.nav[11],
            self.monitor,
        ]
        .into_iter()
        .enumerate()
        {
            if h >= 620. {
                at(b, 14. + i as f32 * step, 62., step - 6., 28.)
            } else {
                hide(b)
            }
        }
        at(self.dismiss, s.x + s.w - 49., s.y + 12., 33., 33.);
        // SAFETY: this is the existing read-only EDIT. Keep its accessibility
        // tree, selection and scroll behaviour for arbitrarily long reviews.
        unsafe {
            let _ = windows::Win32::UI::Controls::ShowScrollBar(self.body, SB_VERT, true);
        }
        let end = s.y + s.h - s.foot;
        let button_width = ((s.w - 32.) / s.cols as f32).min(186.);
        for (i, b) in self.actions.iter().enumerate() {
            let col = i % s.cols;
            let count = (self.actions.len() - i + col).min(s.cols);
            let row = i / s.cols;
            at(
                *b,
                s.x + s.w - 12. - (count - col) as f32 * button_width,
                end + 11. + row as f32 * s.step,
                button_width - 7.,
                s.step - 6.,
            );
        }
        let x = s.x + s.rail + 20.;
        let width = s.w - s.rail - 40.;
        if self.form.title == "명령 팔레트" && !self.links.is_empty() {
            hide(self.status);
            hide(self.rows[1].label);
            hide(self.rows[1].input);
            at(self.rows[0].label, x, s.y + 66., 116., 33.);
            at(self.rows[0].input, x + 119., s.y + 66., width - 201., 33.);
            self.filter_commands(w, h, scale, font);
            return;
        }
        self.refresh_shelf(w, h, scale, font);
        if s.w > 660. {
            at(self.status, s.x + s.w - 322., s.y + 13., 252., 31.)
        } else {
            hide(self.status)
        }
        let group = if s.split { 2 } else { 1 };
        let rows = self.form.fields.chunks(group);
        let n = rows.len() as f32;
        let multi = rows
            .clone()
            .filter(|g| g.iter().any(|f| f.kind == 'm'))
            .count() as f32;
        let room = (end - s.y - 138.).max(0.);
        let row = (room / n.max(1.)).min(70.);
        let extra = if multi > 0. {
            ((room - row * n) / multi).clamp(0., 118.)
        } else {
            0.
        };
        let stacked = row >= 58.;
        let available = end - 9. - row * n - extra * multi;
        let info_top = s.y + 71.;
        let max_height = (available - info_top - 14.).max(41.);
        // OS wrapping uses the active DPI/font. Measure after sizing and
        // keep the entire review selectable, even in a short window.
        let body_width = width - 20.;
        at(
            self.body,
            x + 10.,
            info_top + 8.,
            body_width,
            max_height - 16.,
        );
        // SAFETY: the query returns the wrapped line count, with no pointers.
        let lines = unsafe {
            SendMessageW(self.body, EM_GETLINECOUNT, None, None)
                .0
                .max(1)
        };
        let needed = lines as f32 * 20. + 20.;
        let height = if n == 0. {
            max_height
        } else {
            max_height.min(needed.max(50.))
        };
        // SAFETY: scrollbars are shown for overflowing text only.
        unsafe {
            let _ =
                windows::Win32::UI::Controls::ShowScrollBar(self.body, SB_VERT, needed > height);
        }
        at(self.body, x + 10., info_top + 8., body_width, height - 16.);
        self.info.set([x, info_top, width, height]);
        let mut y = (info_top + height + 15.).min(available);
        for (i, chunk) in rows.enumerate() {
            let span = row
                + if chunk.iter().any(|f| f.kind == 'm') {
                    extra
                } else {
                    0.
                };
            let cell = (width + 15.) / chunk.len() as f32;
            for (k, f) in chunk.iter().enumerate() {
                let r = &self.rows[group * i + k];
                let cx = x + k as f32 * cell;
                let col = cell - 15.;
                let label_w = if stacked {
                    0.
                } else {
                    (col * if s.split { 0.39 } else { 0.32 }).min(219.)
                };
                let above = if stacked { 23. } else { 0. };
                let standard = (row - above - 8.).clamp(21., 38.);
                let height = if f.kind == 'm' {
                    (span - above - 8.).max(21.)
                } else {
                    standard
                };
                let space = if r.browse.is_some() { 85. } else { 0. };
                if stacked {
                    at(r.label, cx, y, col, 21.)
                } else {
                    at(r.label, cx, y, label_w - 6., standard)
                }
                if f.kind == 'c' {
                    fields::resize(r.input, scale, (standard - 5.).max(16.));
                }
                at(
                    r.input,
                    cx + label_w,
                    y + above,
                    col - label_w - space,
                    if f.kind == 'c' { 340. } else { height },
                );
                if let Some(b) = r.browse {
                    at(b, cx + col - space + 6., y + above, space - 6., standard)
                }
            }
            y += span;
        }
    }
    pub(in crate::shell) fn dialog_paint(&self, p: &Painter, w: f32, h: f32) {
        let s = self.sheet(w, h);
        p.backdrop(w, h);
        p.rect(0., 0., w, if h >= 620. { 99. } else { 53. }, 0x1e1f22);
        p.text("DayDream", 51., 0., 162., 53., 17., true, false, 0xecedef);
        p.rect(0., 52., w, 1., 0x34363b);
        if h >= 620. {
            p.rect(0., 98., w, 1., 0x34363b)
        }
        p.rounded(s.x, s.y, s.w, s.h, 16., 0x44464d);
        p.rounded(s.x + 1., s.y + 1., s.w - 2., s.h - 2., 15., 0x1e1f22);
        let sy = s.y + 57.;
        let bottom = s.y + s.h - s.foot;
        let (ko, en) = crate::work::section(&self.form.title);
        let text = |label: &str, x, y, w, h, size, color, bold| {
            p.text(label, x, y, w, h, size, bold, false, color)
        };
        text(
            if crate::prefs::english() { en } else { ko },
            s.x + 20.,
            s.y + 4.,
            s.w - 100.,
            20.,
            11.5,
            0xa5e4cf,
            true,
        );
        text(
            crate::prefs::label(&self.form.title),
            s.x + 20.,
            s.y + 21.,
            s.w - if s.w > 660. { 355. } else { 80. },
            29.,
            16.,
            0xecedef,
            true,
        );
        if s.rail > 0. {
            p.rect(s.x + 1., sy, s.rail - 1., bottom - sy, 0x151618);
            p.rect(s.x + s.rail - 1., sy, 1., bottom - sy, 0x34363b);
            text(
                if crate::prefs::english() {
                    "Filter list"
                } else {
                    "목록 검색"
                },
                s.x + 14.,
                sy + 12.,
                s.rail - 26.,
                22.,
                13.,
                0xbcbfc5,
                true,
            );
        }
        if self.form.title != "명령 팔레트" {
            let [x, y, ww, hh] = self.info.get();
            p.rounded(x, y, ww, hh, 10., 0x34363b);
            p.rounded(x + 1., y + 1., ww - 2., hh - 2., 9., 0x17181a);
        }
        p.rect(s.x + 1., sy, s.w - 2., 1., 0x34363b);
        p.rect(s.x + 1., bottom, s.w - 2., 1., 0x34363b);
    }
}
