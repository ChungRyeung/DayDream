//! Capture keyboard events only while the user has explicitly focused the
//! active session's edit box. No global hotkeys, clipboard reads or hooks.
use super::*;
pub(crate) const COMMIT: u32 = WM_APP + 52;
impl Desk {
    pub(super) fn raw(&self) -> Option<HWND> {
        self.form
            .fields
            .iter()
            .zip(&self.rows)
            .find(|(f, _)| f.kind == 't')
            .map(|(_, r)| r.input)
    }
    fn send_key(&mut self, data: &str) {
        if self.waiting {
            return;
        }
        if !self
            .keyboard
            .key(self.form.revision, data)
            .is_some_and(|frame| pipe::emit(&frame))
        {
            self.lock(true);
            set(self.status, "입력 중단 · 창을 다시 연결하세요.");
        }
    }
    fn flush(&mut self, h: HWND) {
        if self.waiting || self.raw() != Some(h) || crate::ime::composing(h) {
            return;
        }
        // SAFETY: a focus change invalidates preedit text, never send it to
        // a new role. An unfinished UTF-16 surrogate waits for the next edit.
        if unsafe { GetFocus() } != h {
            return;
        }
        let Some(s) = read(h) else { return };
        if s.is_empty() {
            return;
        }
        set(h, "");
        if s.chars()
            .any(|c| c.is_control() || matches!(c, '\u{2028}' | '\u{2029}'))
        {
            set(
                self.status,
                "여러 줄·제어 문자는 한꺼번에 입력할 수 없습니다.",
            );
            return;
        }
        self.send_key(&s)
    }
    fn direct_key(&mut self, msg: &MSG, key: VIRTUAL_KEY) -> bool {
        let h = msg.hwnd;
        if self.raw() != Some(h) || self.waiting {
            return false;
        }
        if crate::ime::composing(h) {
            return false;
        }
        // SAFETY: read current window focus and the current key event only.
        if unsafe { GetFocus() } != h {
            return true;
        }
        let ctrl = unsafe { GetKeyState(i32::from(VK_CONTROL.0)) < 0 };
        let data = match key {
            VK_RETURN if !crate::ime::can_submit(h, msg.lParam) => return true,
            VK_RETURN => "\r",
            VK_BACK => "\x7f",
            VK_DELETE => "\x1b[3~",
            VK_ESCAPE => "\x1b",
            VK_LEFT => "\x1b[D",
            VK_RIGHT => "\x1b[C",
            VK_UP => "\x1b[A",
            VK_DOWN => "\x1b[B",
            VK_HOME => "\x1b[H",
            VK_END => "\x1b[F",
            VK_PRIOR => "\x1b[5~",
            VK_NEXT => "\x1b[6~",
            VK_C if ctrl => "\x03",
            VK_V if ctrl => {
                set(
                    self.status,
                    "붙여넣기는 ‘한 줄 입력’에서 내용을 확인하고 보내세요.",
                );
                return true;
            }
            _ => return false,
        };
        self.flush(h);
        self.send_key(data);
        true
    }
}
impl Window {
    pub(crate) fn focus_terminal(&mut self, hwnd: HWND, h: HWND, focused: bool) {
        if self.desk.as_ref().and_then(Desk::raw) != Some(h) {
            return;
        }
        if let Some(l) = &mut self.view.live {
            l.typing = focused;
            if focused && let Some(slot) = l.slot_for(self.view.selected) {
                l.mirror.scroll(slot, -10000);
                l.horizontal[slot] = 0;
                l.vertical[slot] = 0;
            }
            self.redraw(hwnd);
        }
    }
    pub(crate) fn raw_changed(&mut self, h: HWND) {
        if let Some(d) = &self.desk
            && let Some(list) = &d.shelf
            && d.dialog(self.view.width, self.view.height)
            && list.changed(d, h)
        {
            d.refresh_shelf(self.view.width, self.view.height, self.scale(), self.font);
            return;
        }
        if let Some(d) = &self.desk
            && d.form.title == "명령 팔레트"
            && !d.links.is_empty()
            && d.rows[0].input == h
            && d.dialog(self.view.width, self.view.height)
        {
            d.card_page.set(0);
            d.filter_commands(self.view.width, self.view.height, self.scale(), self.font);
            return;
        }
        if let Some(d) = &mut self.desk {
            d.flush(h)
        }
    }
    pub(crate) fn desk_key(&mut self, hwnd: HWND, msg: &MSG, key: VIRTUAL_KEY) -> bool {
        let Some(d) = &mut self.desk else {
            return false;
        };
        if self.outline.open && msg.hwnd == self.outline.control {
            return false;
        }
        if key == VK_ESCAPE
            && d.dialog(self.view.width, self.view.height)
            && !crate::ime::composing(msg.hwnd)
        {
            // SAFETY: release an open combo before interpreting a second Esc as close.
            unsafe {
                if d.rows.iter().zip(&d.form.fields).any(|(r, f)| {
                    f.kind == 'c' && SendMessageW(r.input, CB_GETDROPPEDSTATE, None, None).0 != 0
                }) {
                    return false;
                }
                let _ = PostMessageW(Some(d.dismiss), BM_CLICK, WPARAM(0), LPARAM(0));
            }
            return true;
        }
        if d.form.title == "명령 팔레트" && !crate::ime::composing(msg.hwnd) {
            if matches!(key, VK_NEXT | VK_PRIOR) && d.card_size.get() > 1 {
                // SAFETY: these are the current sheet's own page buttons.
                unsafe {
                    let _ = PostMessageW(
                        Some(d.paging[usize::from(key == VK_NEXT)]),
                        BM_CLICK,
                        WPARAM(0),
                        LPARAM(0),
                    );
                }
                return true;
            }
            if key == VK_ESCAPE {
                if !d.nav(24) {
                    self.end_stream(hwnd, true);
                }
                return true;
            }
            if key == VK_RETURN && d.rows.first().is_some_and(|r| r.input == msg.hwnd) {
                // SAFETY: only dispatch to a visible command button of this revision.
                unsafe {
                    if let Some(b) = d
                        .links
                        .iter()
                        .map(|(b, _, _)| *b)
                        .find(|b| IsWindowVisible(*b).as_bool())
                        .or_else(|| d.actions.first().copied())
                    {
                        let _ = PostMessageW(Some(b), BM_CLICK, WPARAM(0), LPARAM(0));
                    }
                }
                return true;
            }
        }
        // SAFETY: read modifier state only. Do not capture a terminal shortcut
        // or interrupt composition of an IME conversion.
        if key == VK_K
            && !d.owns_input(msg.hwnd)
            && !self.view.live.as_ref().is_some_and(|s| s.typing)
            && unsafe { GetKeyState(i32::from(VK_CONTROL.0)) < 0 }
            && !crate::ime::composing(msg.hwnd)
        {
            if !d.nav(if d.nav.len() == 18 { 24 } else { 13 }) {
                self.end_stream(hwnd, true)
            }
            return true;
        }
        if matches!(key, VK_F11 | VK_F12) {
            // Win32 sets bit 30 on key repeat. Toggle once per key press.
            if msg.lParam.0 & (1 << 30) != 0 {
                return true;
            }
            if key == VK_F12 {
                float::toggle_top(hwnd, false);
            } else if !self.toggle_float(hwnd)
                && let Some(d) = &self.desk
            {
                set(
                    d.status,
                    "분리할 수 있는 참여 CLI를 선택하세요.  /  Select a live CLI.",
                );
            }
            return true;
        }
        // SAFETY: only read the calling UI thread's modifier state.
        if key == VK_F10
            && !(self.overlay.active() && unsafe { GetKeyState(i32::from(VK_SHIFT.0)) < 0 })
        {
            self.expand(hwnd);
            return true;
        }
        if msg.hwnd == hwnd
            && self.overlay.active()
            && !d.dialog(self.view.width, self.view.height)
            && !matches!(key, VK_F6 | VK_TAB | VK_F2)
        {
            self.overlay_key(hwnd, key);
            return true;
        }
        if d.direct_key(msg, key) {
            return true;
        }
        if msg.hwnd != hwnd && key == VK_F6 {
            // SAFETY: focus is returned only to this form's parent.
            unsafe {
                let _ = SetFocus(Some(hwnd));
            }
            return true;
        }
        if key != VK_TAB {
            return false;
        }
        // SAFETY: traverse explicitly tab-enabled visible child controls.
        unsafe {
            let back = GetKeyState(i32::from(VK_SHIFT.0)) < 0;
            let h = GetNextDlgTabItem(hwnd, (msg.hwnd != hwnd).then_some(msg.hwnd), back);
            if let Ok(h) = h {
                let _ = SetFocus(Some(h));
            }
        }
        true
    }
}
