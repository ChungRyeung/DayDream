//! Editor geometry in logical pixels. Keep the actual controls in the accessibility tree.
use super::*;
fn hide(h: HWND) {
    // SAFETY: all handles belong to the local editor on its owner thread.
    unsafe {
        let _ = ShowWindow(h, SW_HIDE);
    }
}
impl Desk {
    pub(super) fn topbar(&self, width: f32, font: HFONT, scale: f32) {
        let items = [
            (1, 80.),
            (0, 76.),
            (5, 68.),
            (4, 63.),
            (10, 86.),
            (6, 109.),
            (12, 83.),
            (13, 75.),
            (14, 96.),
            (15, 87.),
        ];
        let total = items.iter().map(|(_, w)| w + 6.).sum::<f32>();
        let factor = ((width - 277.) / total).min(1.);
        let mut x = width - 88.;
        place(self.settings, font, scale, [width - 46., 11., 31., 31.]);
        place(self.theme, font, scale, [width - 82., 11., 31., 31.]);
        for (n, w) in items.into_iter().rev() {
            x -= w * factor;
            place(self.nav[n], font, scale, [x, 11., w * factor, 31.]);
            x -= 6. * factor;
        }
        place(self.nav[9], font, scale, [15., 62., 80., 28.]);
    }
    pub(super) fn inspector(&self, left: f32, span: f32, height: f32, font: HFONT, scale: f32) {
        let w = if self.folded { 348. } else { span };
        let start = left - if self.folded { w } else { 0. };
        let bar = [self.nav[17], self.nav[2], self.nav[3], self.focus];
        for (i, b) in bar.into_iter().enumerate() {
            place(
                b,
                font,
                scale,
                [
                    start + 6. + i as f32 * (w - 12.) / 4.,
                    62.,
                    (w - 12.) / 4. - 4.,
                    28.,
                ],
            );
        }
        hide(self.title);
        for h in self.actions.iter().chain([
            &self.nav[8],
            &self.nav[7],
            &self.nav[11],
            &self.nav[16],
            &self.monitor,
        ]) {
            hide(*h)
        }
        if self.folded {
            for h in [self.body, self.status]
                .into_iter()
                .chain(self.cards.iter().map(|p| p.0))
                .chain(self.rows.iter().flat_map(|r| [r.input, r.label]))
            {
                hide(h)
            }
            return;
        }
        let x = left + 16.;
        let width = w - 32.;
        let pos =
            |h: HWND, dx: f32, y: f32, dw: f32, dh: f32| place(h, font, scale, [x + dx, y, dw, dh]);
        let action = |name: &str| {
            self.form
                .actions
                .iter()
                .position(|(label, _)| label == name)
                .map(|i| self.actions[i])
        };
        let cmd = |name: &str, dx: f32, y: f32, dw: f32, dh: f32| {
            if let Some(b) = action(name) {
                pos(b, dx, y, dw, dh)
            }
        };
        let seg = (width - 33.) / 3.;
        pos(self.nav[7], 0., 112., seg - 1., 28.);
        cmd("포트 연결", seg, 112., seg - 1., 28.);
        cmd("실행 계획 확인", seg * 2., 112., seg - 1., 28.);
        pos(self.nav[11], width - 28., 112., 28., 28.);
        let small = height < 715.;
        let row = if small { 29. } else { 34. };
        for r in &self.rows {
            fields::resize(r.input, scale, row - 6.);
        }
        let row0 = &self.rows[0];
        pos(row0.label, 0., 147., width - 97., 22.);
        cmd("선택 비교", width - 94., 144., 94., 25.);

        pos(row0.input, 0., 172., width - 78., 310.);
        pos(self.nav[8], width - 73., 172., 73., row - 1.);
        let end = height - 8.;
        let buttons = end - row * 2. - 6.;
        let scope = buttons - row - 7.;
        let policy = scope - row - 5.;
        let label = 96.;
        for (i, y) in [(1, policy), (2, scope)] {
            pos(self.rows[i].label, 0., y, label - 3., row);
            pos(self.rows[i].input, label, y, width - label, 315.);
        }
        let col = (width - 6.) / 2.;
        cmd("고급 구성", 0., buttons, col, row - 3.);
        cmd("범위 반영", col + 6., buttons, col, row - 3.);
        cmd("하위 워크플로우", 0., buttons + row + 3., col, row - 3.);
        pos(
            self.jump,
            col + 6.,
            buttons + row + 3.,
            col * 0.48,
            row - 3.,
        );
        pos(
            self.monitor,
            col + 10. + col * 0.48,
            buttons + row + 3.,
            col * 0.52 - 4.,
            row - 3.,
        );
        let mut y = 172. + row + 6.;
        let room = policy - y - 10.;
        // Reserve an actual text field even on small displays so notices and
        // validation errors remain selectable and scrollable by keyboard.
        let text_h = if small { 40. } else { 44. };
        let available = room - text_h - 34.;
        let cap = ((available / if small { 40. } else { 49. }).max(1.) as usize)
            .min(self.cards.len().max(1));
        let pages = self.cards.len().div_ceil(cap).max(1);
        let i = self.card_page.get();
        let page = if i == usize::MAX {
            self.active_card / cap
        } else if self.card_size.get() != cap {
            i.saturating_mul(self.card_size.get()) / cap
        } else {
            i
        }
        .min(pages - 1);
        self.card_size.set(cap);
        self.card_page.set(page);
        let first = page * cap;
        let count = cap.min(self.cards.len() - first);
        let step = (available / cap as f32).min(66.);
        let lead = if page == 0 && count > 2 { 2 } else { 0 };
        let heading = y + step * lead as f32;
        if pages > 1 {
            set(
                self.section,
                &format!("노드 목록    {} / {}", page + 1, pages),
            );
            pos(self.section, 0., heading, width - 85., 26.);
            hide(self.nav[16]);
            for (i, h) in self.paging.iter().enumerate() {
                pos(*h, width - 75. + i as f32 * 39., heading, 35., 24.)
            }
        } else {
            set(
                self.section,
                if lead > 0 {
                    crate::prefs::label("담당 에이전트")
                } else {
                    crate::prefs::label("노드 목록")
                },
            );
            pos(self.section, 0., heading, width - 116., 26.);
            pos(self.nav[16], width - 104., heading, 104., 24.);
        }
        for (i, (h, _)) in self.cards.iter().enumerate() {
            if (first..first + count).contains(&i) {
                let j = i - first;
                pos(
                    *h,
                    0.,
                    y + step * j as f32 + if j >= lead { 33. } else { 0. },
                    width,
                    step - 5.,
                );
            } else {
                hide(*h)
            }
        }
        y += step * count as f32 + 34.;
        pos(self.body, 0., y, width, text_h);
        // SAFETY: same-thread read-only EDIT. Keep a scrollbar for longer notices.
        unsafe {
            let _ = windows::Win32::UI::Controls::ShowScrollBar(
                self.body,
                SB_VERT,
                self.form.text.lines().count() > 2,
            );
        }
        if policy - y - text_h > 25. {
            pos(self.status, 1., y + text_h + 2., width - 2., 21.);
        } else {
            hide(self.status)
        }
    }
}
