//! A second, read-only viewport on the existing stream. It never owns a PTY,
//! keyboard, replay buffer, worker or timer. Identity is checked before both
//! rendering and selecting; a recycled slot cannot retarget this window.
use super::*;
use dd_observer::Binding;

const CLASS: PCWSTR = w!("DayDream.Native.PinnedTerminal");
pub(super) const TITLE: PCWSTR =
    w!("DayDream  ·  네이티브 작업실    /    F10 패널 확대    F11 CLI 분리    F12 항상 위");
const PIN_TITLE: PCWSTR = w!("DayDream  ·  참여 CLI  /  읽기 전용    F12 항상 위");

pub(super) struct Terminal {
    pub(super) hwnd: HWND,
    main: HWND,
    generation: u64,
    slot: usize,
    target: Binding,
    painter: Option<Painter>,
    size: (u32, u32, u32),
}

pub(super) fn register(instance: HINSTANCE) -> Result<()> {
    // SAFETY: class strings and the procedure outlive all windows. The cursor
    // is shared, and Windows owns the class until process exit.
    unsafe {
        let wc = WNDCLASSW {
            hInstance: instance,
            lpszClassName: CLASS,
            lpfnWndProc: Some(procedure),
            hCursor: LoadCursorW(None, IDC_ARROW)?,
            style: CS_HREDRAW | CS_VREDRAW,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(Error::from_thread());
        }
    }
    Ok(())
}

pub(super) fn toggle_top(hwnd: HWND, detached: bool) {
    // SAFETY: called for the active top-level workbench or pinned HWND only.
    unsafe {
        let pin = (GetWindowLongW(hwnd, GWL_EXSTYLE) as u32 & WS_EX_TOPMOST.0) == 0;
        let position = if pin { HWND_TOPMOST } else { HWND_NOTOPMOST };
        if SetWindowPos(
            hwnd,
            Some(position),
            0,
            0,
            0,
            0,
            SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
        )
        .is_ok()
        {
            let text = match (detached, pin) {
                (true, false) => PIN_TITLE,
                (true, true) => w!("DayDream  ·  참여 CLI  /  읽기 전용    F12 항상 위 해제"),
                (false, false) => TITLE,
                (false, true) => w!(
                    "DayDream  ·  네이티브 작업실    /    F10 패널 확대    F11 CLI 분리    F12 항상 위 해제"
                ),
            };
            let _ = SetWindowTextW(hwnd, text);
        }
    }
}

impl Terminal {
    fn connected(&self, view: &Preview, generation: Option<u64>) -> bool {
        generation == Some(self.generation)
            && view.live.as_ref().is_some_and(|l| {
                l.mirror.node(self.slot).is_some()
                    && l.mirror.pane(self.slot).is_some_and(|pane| {
                        !pane.expired() && !pane.interrupted() && pane.target() == &self.target
                    })
            })
    }
    fn paint(&mut self, view: &Preview, generation: Option<u64>, ready: bool) -> Result<()> {
        let mut rect = RECT::default();
        // SAFETY: the UI thread owns this HWND for the entire WM_PAINT.
        let dpi = unsafe {
            GetClientRect(self.hwnd, &mut rect)?;
            GetDpiForWindow(self.hwnd).max(96)
        };
        if rect.right <= 0 || rect.bottom <= 0 {
            return Ok(());
        }
        let size = (rect.right as u32, rect.bottom as u32, dpi);
        if let Some(p) = &mut self.painter {
            if size != self.size {
                p.resize(size.0, size.1, dpi)?;
            }
        } else {
            self.painter = Some(Painter::new(self.hwnd, size.0, size.1, dpi)?);
        }
        self.size = size;
        let scale = dpi as f32 / 96.;
        scene::pinned(
            self.painter.as_ref().expect("initialized painter"),
            view,
            size.0 as f32 / scale,
            size.1 as f32 / scale,
            self.connected(view, generation).then_some(self.slot),
            ready,
        )
    }
}

impl Window {
    pub(super) fn close_float(&mut self) {
        if let Some(mut pin) = self.floating.take() {
            pin.painter = None;
            // SAFETY: only this UI thread destroys the detached window. Taking
            // it first prevents any subsequent input from finding the binding.
            unsafe {
                let _ = DestroyWindow(pin.hwnd);
            }
        }
    }
    pub(super) fn toggle_float(&mut self, main: HWND) -> bool {
        let Some(generation) = self.desk.as_ref().map(|d| d.generation) else {
            return false;
        };
        let selected = self.view.live.as_ref().and_then(|l| {
            let slot = l.slot_for(self.view.selected)?;
            let pane = l.mirror.pane(slot)?;
            (!pane.expired() && !pane.interrupted()).then(|| (slot, pane.target().clone()))
        });
        let Some((slot, target)) = selected else {
            if self.floating.is_some() {
                self.close_float();
                return true;
            }
            return false;
        };
        if let Some(pin) = &mut self.floating {
            if pin.generation == generation && pin.slot == slot && pin.target == target {
                self.close_float();
                return true;
            }
            pin.target = target;
            pin.slot = slot;
            pin.generation = generation;
        } else {
            // SAFETY: created and destroyed on this thread, independently of
            // minimization of the main HWND. No raw app pointers cross Win32.
            let child = unsafe {
                let Ok(module) = GetModuleHandleW(None) else {
                    return false;
                };
                let dpi = GetDpiForWindow(main).max(96) as i32;
                CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    CLASS,
                    PIN_TITLE,
                    WS_OVERLAPPEDWINDOW,
                    CW_USEDEFAULT,
                    CW_USEDEFAULT,
                    (940 * dpi / 96).min(GetSystemMetrics(SM_CXSCREEN)),
                    (570 * dpi / 96).min(GetSystemMetrics(SM_CYSCREEN)),
                    None,
                    None,
                    Some(HINSTANCE(module.0)),
                    None,
                )
            };
            let Ok(hwnd) = child else {
                return false;
            };
            self.floating = Some(Terminal {
                hwnd,
                main,
                generation,
                slot,
                target,
                painter: None,
                size: (0, 0, 0),
            });
        }
        if let Some(pin) = &self.floating {
            // SAFETY: do not focus an edit or expose an input sink on open.
            unsafe {
                let _ = ShowWindow(pin.hwnd, SW_SHOWNOACTIVATE);
                let _ = InvalidateRect(Some(pin.hwnd), None, false);
            }
        }
        true
    }
    fn follow_float(&mut self, hwnd: HWND) {
        let Some(pin) = self.floating.as_ref().filter(|p| p.hwnd == hwnd) else {
            return;
        };
        let (main, slot) = (pin.main, pin.slot);
        let Some(desk) = &self.desk else { return };
        if !pin.connected(&self.view, Some(desk.generation))
            || desk.blocks_canvas()
            || self.overlay.active()
            || self.outline.open
        {
            return;
        }
        // SAFETY: return focus to the parent, never a terminal EDIT. The user
        // must explicitly focus the main input after the PC accepts the pick.
        unsafe {
            if IsIconic(main).as_bool() {
                let _ = ShowWindow(main, SW_RESTORE);
                let _ = self.layout(main);
            }
            let _ = SetForegroundWindow(main);
            let _ = SetFocus(Some(main));
        }
        if let Some(l) = &mut self.view.live {
            l.typing = false;
        }
        self.action(main, Action::Pane(slot));
    }
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    // SAFETY: the system owns the message arguments. No workbench state is
    // accessed while its RefCell is borrowed by a synchronous nested callback.
    unsafe {
        match msg {
            WM_GETMINMAXINFO if l.0 != 0 => {
                let min = &mut *(l.0 as *mut MINMAXINFO);
                let dpi = GetDpiForWindow(hwnd).max(96) as i32;
                min.ptMinTrackSize.x = 390 * dpi / 96;
                min.ptMinTrackSize.y = 180 * dpi / 96;
            }
            WM_DPICHANGED if l.0 != 0 => {
                let r = *(l.0 as *const RECT);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    r.left,
                    r.top,
                    r.right - r.left,
                    r.bottom - r.top,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
                let _ = InvalidateRect(Some(hwnd), None, false);
            }
            WM_ERASEBKGND => return LRESULT(1),
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let _ = BeginPaint(hwnd, &mut ps);
                if !IsIconic(hwnd).as_bool() {
                    with_window(|app| {
                        let Some(pin) = app.floating.as_mut().filter(|p| p.hwnd == hwnd) else {
                            return;
                        };
                        let generation = app.desk.as_ref().map(|d| d.generation);
                        let ready = !app.overlay.active()
                            && !app.outline.open
                            && app.desk.as_ref().is_some_and(|d| !d.blocks_canvas());
                        if pin.paint(&app.view, generation, ready).is_err() {
                            pin.painter = None;
                            if pin.paint(&app.view, generation, ready).is_err() {
                                let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
                            }
                        }
                    });
                }
                let _ = EndPaint(hwnd, &ps);
            }
            WM_KEYDOWN if l.0 & (1 << 30) == 0 => match VIRTUAL_KEY(w.0 as u16) {
                VK_F12 => toggle_top(hwnd, true),
                VK_F11 | VK_ESCAPE => {
                    let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
                }
                VK_RETURN => {
                    with_window(|app| app.follow_float(hwnd));
                }
                _ => {}
            },
            WM_LBUTTONUP => {
                with_window(|app| app.follow_float(hwnd));
            }
            WM_CLOSE => {
                with_window(|app| {
                    if app.floating.as_ref().is_some_and(|p| p.hwnd == hwnd) {
                        app.close_float();
                    }
                });
            }
            _ => return DefWindowProcW(hwnd, msg, w, l),
        }
        LRESULT(0)
    }
}
