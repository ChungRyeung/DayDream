//! Input routing for the local editor and the selection-only M2 viewer.
use super::*;
use crate::live::Tool;
impl Window {
    fn switch_editor(&mut self, old: usize) {
        if old == self.view.selected {
            return;
        }
        // SAFETY: native EDIT has a 1024 UTF-16 unit limit. Keep drafts
        // in memory only, and always terminate them before SetWindowTextW.
        unsafe {
            let mut buf = [0u16; 1025];
            let n = GetWindowTextW(self.edit, &mut buf).max(0) as usize;
            self.drafts[old] = buf[..=n].to_owned();
            let next = &self.drafts[self.view.selected];
            let _ = SetWindowTextW(self.edit, PCWSTR(next.as_ptr()));
        }
    }
    pub(super) fn close_outline(&mut self, hwnd: HWND, accept: bool) {
        let selected = self.outline.close(&self.view);
        if accept && let Some(index) = selected {
            self.action(hwnd, Action::Node(index));
        }
        // SAFETY: return focus to this control's parent on the same thread.
        if !std::env::args_os().any(|a| a == "--uia-smoke") {
            unsafe {
                let _ = SetFocus(Some(hwnd));
            }
        }
        self.redraw(hwnd);
    }
    pub(super) fn action(&mut self, hwnd: HWND, a: Action) {
        if self.pipe.is_some() {
            if self.desk.as_ref().is_some_and(desk::Desk::blocks_canvas) {
                return;
            }
            if a == Action::Roster
                && self
                    .view
                    .live
                    .as_ref()
                    .is_some_and(|l| l.mirror.graph().saved)
            {
                self.outline.show(&self.view, true);
                return;
            }
            if a == Action::Live(Tool::Float) {
                self.toggle_float(hwnd);
                return;
            }
            if let Some(i) = self.view.local_pick(a)
                && !self
                    .desk
                    .as_mut()
                    .map_or_else(|| pipe::pick(i), |d| d.select(i))
            {
                self.end_stream(hwnd, true)
            }
            if a == Action::Language {
                self.refresh_language(hwnd);
            }
            self.redraw(hwnd);
            return;
        }
        let old = self.view.selected;
        self.view.apply(a);
        self.switch_editor(old);
        crate::access::label_editor(self.edit, &self.view);
        if a == Action::Replay {
            self.timer(hwnd)
        }
        self.redraw(hwnd);
    }
    pub(super) fn key(&mut self, hwnd: HWND, key: VIRTUAL_KEY) -> bool {
        if self
            .desk
            .as_ref()
            .is_some_and(|d| d.composing() || d.dialog(self.view.width, self.view.height))
        {
            return false;
        }
        let old = self.view.selected;
        // SAFETY: checks modifier state for the current message, without polling.
        let ctrl = unsafe { GetKeyState(i32::from(VK_CONTROL.0)) < 0 };
        if self.pipe.is_some() {
            // SAFETY: read only the UI thread's keyboard state for this event.
            let shift = unsafe { GetKeyState(i32::from(VK_SHIFT.0)) < 0 };
            match key {
                VK_LEFT | VK_RIGHT if shift => {
                    if let Some(l) = &mut self.view.live
                        && let Some(slot) = l.slot_for(self.view.selected)
                        && let Some(pane) = l.mirror.pane(slot)
                    {
                        let max = pane.terminal().screen().size().1.saturating_sub(1);
                        l.horizontal[slot] = l.horizontal[slot]
                            .saturating_add_signed(if key == VK_LEFT { -8 } else { 8 })
                            .min(max);
                    }
                    self.redraw(hwnd);
                    return true;
                }
                VK_LEFT | VK_UP | VK_RIGHT | VK_DOWN => {
                    if let Some(a) = self.view.live_cycle(if matches!(key, VK_LEFT | VK_UP) {
                        -1
                    } else {
                        1
                    }) {
                        self.action(hwnd, a)
                    }
                    return true;
                }
                VK_F9 => {
                    self.action(hwnd, Action::Roster);
                    return true;
                }
                VK_F7 | VK_RETURN => {
                    self.action(hwnd, Action::Count(1));
                    return true;
                }
                VK_OEM_PLUS | VK_ADD | VK_OEM_MINUS | VK_SUBTRACT | VK_0
                    if ctrl
                        && !self.overlay.active()
                        && self.view.live.as_ref().is_some_and(|l| {
                            l.mirror.graph().nodes.get(old).is_some_and(|n| {
                                !n.provider.is_empty() || l.slot_for(old).is_some()
                            })
                        }) =>
                {
                    let tool = match key {
                        VK_0 => Tool::Reset,
                        VK_OEM_PLUS | VK_ADD => Tool::Font(1),
                        _ => Tool::Font(-1),
                    };
                    self.action(hwnd, Action::Live(tool));
                    return true;
                }
                VK_PRIOR | VK_NEXT if self.view.live.as_ref().is_some_and(|l| l.roster) => {
                    self.action(
                        hwnd,
                        Action::Live(Tool::Page(if key == VK_PRIOR { -1 } else { 1 })),
                    );
                    return true;
                }
                VK_HOME | VK_PRIOR | VK_NEXT => {
                    if key != VK_HOME {
                        self.view.live_scroll(if key == VK_PRIOR { 5 } else { -5 })
                    } else if let Some(l) = &mut self.view.live
                        && let Some(slot) = l.slot_for(self.view.selected)
                    {
                        l.horizontal[slot] = 0;
                        l.vertical[slot] = 0;
                        l.mirror.scroll(slot, -10000);
                    }
                    self.redraw(hwnd);
                    return true;
                }
                VK_SPACE | VK_1 | VK_4 | VK_8 => return true,
                _ => {}
            }
        }
        match key {
            VK_UP | VK_LEFT => {
                self.view.cycle(-1);
                self.switch_editor(old);
                crate::access::label_editor(self.edit, &self.view);
            }
            VK_DOWN | VK_RIGHT => {
                self.view.cycle(1);
                self.switch_editor(old);
                crate::access::label_editor(self.edit, &self.view);
            }
            VK_F8 => self
                .outline
                .show(&self.view, !std::env::args_os().any(|a| a == "--uia-smoke")),
            VK_OEM_PLUS | VK_ADD if ctrl => self.view.zoom_by(0.25),
            VK_OEM_MINUS | VK_SUBTRACT if ctrl => self.view.zoom_by(-0.25),
            VK_0 if ctrl => self.view.zoom_by(0.),
            VK_F6 => self.view.switch_focus(),
            VK_SPACE => self.action(hwnd, Action::Replay),
            VK_F2 => self.action(hwnd, Action::Language),
            VK_F3 => self.action(hwnd, Action::Contrast),
            VK_F4 => self.action(hwnd, Action::Density),
            VK_1 => self.action(hwnd, Action::Count(1)),
            VK_4 => self.action(hwnd, Action::Count(4)),
            VK_8 => self.action(hwnd, Action::Count(8)),
            _ => return false,
        }
        self.redraw(hwnd);
        true
    }
    fn point(&self, l: LPARAM) -> (f32, f32) {
        let scale = self.scale();
        (l.0 as i16 as f32 / scale, (l.0 >> 16) as i16 as f32 / scale)
    }
    pub(super) fn mouse(&mut self, hwnd: HWND, msg: u32, l: LPARAM) {
        if self
            .desk
            .as_ref()
            .is_some_and(|d| d.composing() || d.dialog(self.view.width, self.view.height))
        {
            return;
        }
        let (x, y) = self.point(l);
        if self.overlay.active() {
            self.overlay_mouse(hwnd, msg, l, x, y);
            return;
        }
        if self.view.live.is_some() {
            let g = self.view.live_graph();
            let graph_tool = matches!(msg, WM_LBUTTONDOWN | WM_LBUTTONDBLCLK)
                && self.view.graph_tool(x, y).is_some();
            if let Some(live) = self.view.live.as_mut() {
                let prev = live.cursor;
                if matches!(msg, WM_MOUSEMOVE | WM_LBUTTONDOWN | WM_LBUTTONDBLCLK) {
                    live.cursor = (x, y)
                }
                if msg == WM_MOUSEWHEEL && g.contains(prev.0, prev.1) {
                    live.zoom_at(g.inset(10.), l.0 > 0);
                    self.redraw(hwnd);
                    return;
                }
                if msg == WM_LBUTTONDBLCLK && !graph_tool && g.contains(x, y) {
                    live.zoom = 1.;
                    live.pan = (0., 0.);
                    self.redraw(hwnd);
                    return;
                }
                if msg == WM_LBUTTONDOWN
                    && !graph_tool
                    && live.zoom > 1.
                    && g.contains(x, y)
                    && !live.nodes(g.inset(10.)).iter().any(|r| r.contains(x, y))
                {
                    live.dragging = true;
                    // SAFETY: only the live graph background captures this mouse gesture.
                    unsafe {
                        SetCapture(hwnd);
                        let _ = SetFocus(Some(hwnd));
                    }
                    return;
                }
                if live.dragging {
                    if msg == WM_MOUSEMOVE {
                        live.pan.0 += x - prev.0;
                        live.pan.1 += y - prev.1;
                        live.bound(g.inset(10.));
                        self.redraw(hwnd);
                    } else if matches!(msg, WM_LBUTTONUP | WM_CAPTURECHANGED) {
                        live.dragging = false;
                        // SAFETY: matching the capture made above.
                        if msg == WM_LBUTTONUP {
                            unsafe {
                                let _ = ReleaseCapture();
                            }
                        }
                    }
                    return;
                }
            }
        }
        // SAFETY: capture belongs to the top-level window on this UI thread.
        unsafe {
            match msg {
                WM_LBUTTONDOWN => {
                    if self.outline.open {
                        self.close_outline(hwnd, false);
                    }
                    let _ = SetFocus(Some(hwnd));
                    if let Some(a) = self.view.hit(x, y) {
                        if a == Action::Resize {
                            self.dragging = true;
                            SetCapture(hwnd);
                        } else {
                            self.action(hwnd, a);
                        }
                    }
                }
                WM_MOUSEMOVE => {
                    if (self.dragging
                        || (y > 56.
                            && y < self.view.height - 47.
                            && (self.view.boundary() - x).abs() < 7.))
                        && let Ok(cursor) = LoadCursorW(None, IDC_SIZEWE)
                    {
                        SetCursor(Some(cursor));
                    }
                    if self.dragging {
                        self.view.drag(x);
                        let _ = self.layout(hwnd);
                        self.redraw(hwnd);
                    }
                }
                WM_LBUTTONUP | WM_CAPTURECHANGED if self.dragging => {
                    self.dragging = false;
                    if let Some(l) = &self.view.live {
                        l.persist(self.view.split);
                    }
                    if msg == WM_LBUTTONUP {
                        let _ = ReleaseCapture();
                    }
                }
                WM_MOUSEWHEEL => {
                    if self.view.live.is_some() {
                        if self.view.live.as_ref().is_some_and(|l| l.roster) {
                            self.view.scroll_roster(if l.0 > 0 { -3 } else { 3 });
                        } else {
                            self.view.live_scroll(if l.0 > 0 { 3 } else { -3 });
                        }
                        self.redraw(hwnd);
                        return;
                    }
                    let pane = &mut self.view.panes[self.view.selected];
                    let offset = pane.terminal.screen().scrollback();
                    let next = if l.0 > 0 {
                        offset.saturating_add(3)
                    } else {
                        offset.saturating_sub(3)
                    };
                    pane.terminal.scrollback(next);
                    pane.lines = pane.terminal.lines();
                    self.redraw(hwnd);
                }
                _ => {}
            }
        }
    }
    pub(super) fn submit(&mut self, hwnd: HWND) {
        if self.pipe.is_some() {
            return;
        }
        // SAFETY: GetWindowTextW writes at most buf.len() UTF-16 code units.
        unsafe {
            let mut buf = [0u16; 1025];
            let len = GetWindowTextW(self.edit, &mut buf).max(0) as usize;
            if self.view.commit(
                &String::from_utf16_lossy(&buf[..len]),
                crate::ime::composing(self.edit),
            ) {
                let _ = SetWindowTextW(self.edit, w!(""));
                self.redraw(hwnd);
            }
        }
    }
}

pub(super) fn messages(hwnd: HWND, edit: HWND) -> Result<()> {
    // SAFETY: MSG lives across the paired TranslateMessage/DispatchMessageW.
    unsafe {
        let mut msg = MSG::default();
        loop {
            let status = GetMessageW(&mut msg, None, 0, 0).0;
            if status == 0 {
                break;
            }
            if status < 0 {
                return Err(Error::from_thread());
            }
            if msg.hwnd == hwnd && msg.message == desk::CONFIRM_NAV {
                desk::deferred_nav(hwnd, msg.wParam.0, msg.lParam.0 as u64);
                continue;
            }
            // A detached viewer owns no edit control. Never route its key
            // events (including Alt shortcuts and Tab) to the main desk.
            if (WM_KEYFIRST..=WM_KEYLAST).contains(&msg.message)
                && with_window(|app| app.floating.as_ref().is_some_and(|p| p.hwnd == msg.hwnd))
                    == Some(true)
            {
                let _ = TranslateMessage(&msg);
                DispatchMessageW(&msg);
                continue;
            }
            if msg.message == WM_SYSKEYDOWN
                && (0x31..=0x37).contains(&msg.wParam.0)
                && GetKeyState(i32::from(VK_MENU.0)) < 0
                && with_window(|app| {
                    let Some(d) = &mut app.desk else { return false };
                    if msg.hwnd == edit
                        || d.owns_input(msg.hwnd)
                        || app.view.live.as_ref().is_some_and(|s| s.typing)
                    {
                        return false;
                    }
                    let keys = if crate::standalone::native_core() {
                        crate::work::ALT_NAV
                    } else {
                        [6, 7, 9, 10, 8, 12, 14]
                    };
                    if !d.nav(keys[msg.wParam.0 - 0x31]) {
                        app.end_stream(hwnd, true)
                    }
                    true
                }) == Some(true)
            {
                continue;
            }
            if msg.message == WM_KEYDOWN {
                let key = VIRTUAL_KEY(msg.wParam.0 as u16);
                if with_window(|app| app.desk_key(hwnd, &msg, key)) == Some(true) {
                    continue;
                }
                let input = msg.hwnd == edit;
                let observer = with_window(|app| app.pipe.is_some()) == Some(true);
                if with_window(|app| app.outline.open && msg.hwnd == app.outline.control)
                    == Some(true)
                    && matches!(key, VK_ESCAPE | VK_RETURN | VK_F8 | VK_F6 | VK_TAB)
                {
                    with_window(|app| app.close_outline(hwnd, key == VK_RETURN));
                    if key == VK_TAB && !observer {
                        let _ = SetFocus(Some(edit));
                    }
                    continue;
                }
                let composing = input && crate::ime::composing(edit);
                if key == VK_TAB && observer {
                    with_window(|app| app.key(hwnd, VK_F6));
                    continue;
                }
                if !composing {
                    if key == VK_TAB || (input && key == VK_ESCAPE) {
                        let _ = SetFocus(Some(if input { hwnd } else { edit }));
                        continue;
                    }
                    if input && key == VK_RETURN {
                        if crate::ime::can_submit(edit, msg.lParam) {
                            with_window(|app| app.submit(hwnd));
                        }
                        continue;
                    }
                    if input && matches!(key, VK_F6 | VK_F8) {
                        let _ = SetFocus(Some(hwnd));
                        with_window(|app| app.key(hwnd, key));
                        continue;
                    }
                }
            }
            let _ = TranslateMessage(&msg);
            DispatchMessageW(&msg);
        }
    }
    Ok(())
}
