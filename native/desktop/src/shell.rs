//! One owner thread for the HWNDs, message loop and drawing target.
//! Native calls are confined to the desktop shell, outline, draw and probe.
mod desk;
mod float;
mod input;
pub(crate) mod palette;
pub(crate) use palette::color;
mod pipe;
mod visual;
use input::messages;
pub(crate) use visual::{port_label, wire};
mod timing;
use crate::{
    draw::Painter,
    model::{Action, Preview},
    scene,
};
use std::cell::RefCell;
use windows::{
    Win32::{
        Foundation::{COLORREF, HINSTANCE, HWND, LPARAM, LRESULT, POINT, RECT, WPARAM},
        Graphics::Gdi::*,
        System::{Com::*, LibraryLoader::GetModuleHandleW},
        UI::{
            Controls::{EM_LIMITTEXT, EM_SETCUEBANNER},
            HiDpi::*,
            Input::KeyboardAndMouse::*,
            WindowsAndMessaging::*,
        },
    },
    core::{Error, PCWSTR, Result, w},
};

const REPLAY: usize = 100;
fn studio_title() -> PCWSTR {
    if crate::prefs::english() {
        w!("DayDream  ·  Local studio   /   F10 Expand panel")
    } else {
        w!("DayDream  ·  로컬 작업실   /   F10 패널 확대")
    }
}
fn workbench() -> bool {
    crate::standalone::active() || std::env::args_os().any(|a| a == "--workbench")
}
thread_local! {static APP:RefCell<Option<Window>> = const {RefCell::new(None)};}
struct Window {
    floating: Option<float::Terminal>,
    overlay: visual::Overlay,
    desk: Option<desk::Desk>,
    pipe: Option<pipe::Channel>,
    view: Preview,
    painter: Option<Painter>,
    edit: HWND,
    outline: crate::outline::Outline,
    drafts: [Vec<u16>; 8],
    font: HFONT,
    dpi: u32,
    width: u32,
    height: u32,
    dragging: bool,
}
impl Window {
    fn scale(&self) -> f32 {
        self.dpi as f32 / 96.
    }
    fn layout(&mut self, hwnd: HWND) -> Result<()> {
        // SAFETY: invoked only for this thread's live parent and child. The
        // edit control borrows its font until it is replaced or destroyed.
        unsafe {
            let mut rc = RECT::default();
            GetClientRect(hwnd, &mut rc)?;
            if rc.right <= 0 || rc.bottom <= 0 {
                return Ok(());
            }
            let dpi = GetDpiForWindow(hwnd).max(96);
            if dpi != self.dpi || self.font.is_invalid() {
                self.dpi = dpi;
                let f = CreateFontW(
                    -(12. * self.scale()).round() as i32,
                    0,
                    0,
                    0,
                    500,
                    0,
                    0,
                    0,
                    DEFAULT_CHARSET,
                    OUT_DEFAULT_PRECIS,
                    CLIP_DEFAULT_PRECIS,
                    CLEARTYPE_QUALITY,
                    0,
                    w!("Segoe UI Semibold"),
                );
                if !f.is_invalid() {
                    SendMessageW(
                        self.edit,
                        WM_SETFONT,
                        Some(WPARAM(f.0 as usize)),
                        Some(LPARAM(1)),
                    );
                    SendMessageW(
                        self.outline.control,
                        WM_SETFONT,
                        Some(WPARAM(f.0 as usize)),
                        Some(LPARAM(1)),
                    );
                    if !self.font.is_invalid() {
                        let _ = DeleteObject(self.font.into());
                    }
                    self.font = f;
                }
            }
            let px = self.scale();
            self.width = rc.right as u32;
            self.height = rc.bottom as u32;
            let (width, height) = (rc.right as f32 / px, rc.bottom as f32 / px);
            let avail = self
                .desk
                .as_ref()
                .map_or(width, |d| d.layout(width, height, px, self.font));
            self.overlay.folded = self.desk.as_ref().is_some_and(|d| d.folded);
            self.overlay.usage_details = self.desk.as_ref().is_some_and(|d| d.usage_details);
            self.view.layout(avail, height);
            let b = self.view.edit();
            let g = self.view.graph();
            MoveWindow(
                self.outline.control,
                (g.x * px) as i32,
                (g.y * px) as i32,
                (g.w * px) as i32,
                (g.h * px) as i32,
                true,
            )?;
            MoveWindow(
                self.edit,
                (b.x * px) as i32,
                (b.y * px) as i32,
                (b.w * px) as i32,
                (b.h * px) as i32,
                true,
            )?;
            if let Some(p) = self.painter.as_mut()
                && p.resize(self.width, self.height, self.dpi).is_err()
            {
                self.painter = None
            }
        }
        Ok(())
    }
    fn render(&mut self, hwnd: HWND) -> Result<()> {
        if self.painter.is_none() {
            self.painter = Some(Painter::new(hwnd, self.width, self.height, self.dpi)?);
        }
        if let Some(d) = self.desk.as_ref()
            && d.composing()
        {
            return d.compose_paint(
                self.painter.as_ref().expect("initialized"),
                self.view.width,
                self.view.height,
            );
        }
        if let Some(p) = self.painter.as_ref()
            && self.overlay.active()
        {
            return self.overlay.paint(p, &self.view, self.desk.as_ref());
        }
        scene::paint(
            self.painter.as_ref().expect("target initialized"),
            &self.view,
        )
    }
    fn redraw(&mut self, hwnd: HWND) {
        // SAFETY: invalidate does not transfer any references to Windows.
        unsafe {
            let _ = InvalidateRect(Some(hwnd), None, false);
            if let Some(pin) = &self.floating {
                let _ = InvalidateRect(Some(pin.hwnd), None, false);
            }
        }
    }
    pub(super) fn refresh_language(&mut self, hwnd: HWND) {
        self.view.english = crate::prefs::english();
        if crate::standalone::active() {
            // SAFETY: the current window and a static title are valid for the call.
            unsafe {
                let _ = SetWindowTextW(hwnd, studio_title());
            }
        }
        if let Some(d) = &self.desk {
            d.refresh_labels();
        }
        crate::access::label_editor(self.edit, &self.view);
        let _ = self.layout(hwnd);
        // SAFETY: invalidate child controls belonging to this window only.
        unsafe {
            let _ = RedrawWindow(Some(hwnd), None, None, RDW_INVALIDATE | RDW_ALLCHILDREN);
        }
        self.redraw(hwnd)
    }
    fn timer(&self, hwnd: HWND) {
        // SAFETY: the replay timer exists only while playback is requested.
        unsafe {
            if self.view.replaying && !IsIconic(hwnd).as_bool() {
                SetTimer(Some(hwnd), REPLAY, 24, None);
            } else {
                let _ = KillTimer(Some(hwnd), REPLAY);
            }
        }
    }
}

fn with_window<T>(f: impl FnOnce(&mut Window) -> T) -> Option<T> {
    // Win32 may synchronously re-enter a window procedure. Nested notifications
    // use default processing instead of creating an aliased mutable reference.
    APP.with(|slot| slot.try_borrow_mut().ok()?.as_mut().map(f))
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> LRESULT {
    // SAFETY: Windows owns the message-specific pointers for the duration of
    // this callback. They are accessed only in the corresponding branch.
    unsafe {
        match msg {
            crate::access::DPI_SMOKE if std::env::args_os().any(|a| a == "--uia-smoke") => {
                return LRESULT(crate::access::smoke_dpi(hwnd) as isize);
            }
            WM_GETMINMAXINFO if l.0 != 0 => {
                let min = &mut *(l.0 as *mut MINMAXINFO);
                let scale = GetDpiForWindow(hwnd).max(96) as i32;
                min.ptMinTrackSize.x = if workbench() { 980 } else { 780 } * scale / 96;
                min.ptMinTrackSize.y = 560 * scale / 96;
                return LRESULT(0);
            }
            WM_DPICHANGED if l.0 != 0 => {
                let rect = *(l.0 as *const RECT);
                let _ = SetWindowPos(
                    hwnd,
                    None,
                    rect.left,
                    rect.top,
                    rect.right - rect.left,
                    rect.bottom - rect.top,
                    SWP_NOZORDER | SWP_NOACTIVATE,
                );
                return LRESULT(0);
            }
            WM_SIZE => {
                with_window(|app| {
                    if w.0 as u32 != SIZE_MINIMIZED {
                        let _ = app.layout(hwnd);
                        app.redraw(hwnd);
                    }
                    app.timer(hwnd)
                });
            }
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let _dc = BeginPaint(hwnd, &mut ps);
                if !IsIconic(hwnd).as_bool() {
                    with_window(|app| {
                        if app.render(hwnd).is_err() {
                            app.painter = None;
                            if app.render(hwnd).is_err() {
                                let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
                            }
                        }
                    });
                }
                let _ = EndPaint(hwnd, &ps);
                return LRESULT(0);
            }
            WM_ERASEBKGND => return LRESULT(1),
            WM_MEASUREITEM if l.0 != 0 => {
                if desk::fields::measure(hwnd, &mut *(l.0 as *mut _)) {
                    return LRESULT(1);
                }
            }
            WM_DRAWITEM if l.0 != 0 => {
                let item = &*(l.0 as *const _);
                if desk::fields::draw_choice(item) || desk::draw_button(item) {
                    return LRESULT(1);
                }
            }
            WM_CTLCOLORSTATIC | WM_CTLCOLOREDIT | WM_CTLCOLORLISTBOX if w.0 != 0 => {
                // The stock DC brush is owned by Windows. Keep system colors
                // for high contrast, non-workbench controls and popup menus.
                if with_window(|app| app.desk.is_some() && !app.view.contrast) == Some(true) {
                    let dc = HDC(w.0 as _);
                    let info = with_window(|app| {
                        app.desk.as_ref().is_some_and(|d| {
                            d.detail_body(HWND(l.0 as _), app.view.width, app.view.height)
                        })
                    })
                    .unwrap_or_default();
                    let bg = COLORREF(
                        color(if info {
                            0x17181a
                        } else if msg != WM_CTLCOLORSTATIC {
                            0x1a1b1e
                        } else {
                            0x1e1f22
                        })
                        .swap_bytes()
                            >> 8,
                    );
                    SetTextColor(dc, COLORREF(color(0xecedef).swap_bytes() >> 8));
                    SetBkColor(dc, bg);
                    SetDCBrushColor(dc, bg);
                    return LRESULT(GetStockObject(DC_BRUSH).0 as isize);
                }
            }
            WM_LBUTTONDOWN | WM_LBUTTONDBLCLK | WM_MOUSEMOVE | WM_LBUTTONUP | WM_CAPTURECHANGED
            | WM_RBUTTONUP => {
                with_window(|app| app.mouse(hwnd, msg, l));
                return LRESULT(0);
            }
            WM_MOUSEWHEEL => {
                with_window(|app| app.mouse(hwnd, msg, LPARAM(((w.0 >> 16) as i16) as isize)));
                return LRESULT(0);
            }
            WM_TIMER if w.0 == REPLAY => {
                with_window(|app| {
                    if !IsIconic(hwnd).as_bool() {
                        app.view.tick();
                        app.redraw(hwnd);
                        if !app.view.replaying {
                            app.timer(hwnd)
                        }
                    }
                });
                return LRESULT(0);
            }
            WM_KEYDOWN
                if with_window(|app| app.key(hwnd, VIRTUAL_KEY(w.0 as u16))) == Some(true) =>
            {
                return LRESULT(0);
            }
            WM_COMMAND if l.0 != 0 && (w.0 >> 16) as u32 == BN_CLICKED => {
                desk::press(hwnd, HWND(l.0 as _));
                return LRESULT(0);
            }
            WM_COMMAND if l.0 != 0 && matches!((w.0 >> 16) as u32, EN_SETFOCUS | EN_KILLFOCUS) => {
                with_window(|app| {
                    app.focus_terminal(hwnd, HWND(l.0 as _), (w.0 >> 16) as u32 == EN_SETFOCUS)
                });
                return LRESULT(0);
            }
            WM_COMMAND if l.0 != 0 && (w.0 >> 16) as u32 == EN_CHANGE => {
                with_window(|app| app.raw_changed(HWND(l.0 as _)));
                return LRESULT(0);
            }
            desk::COMMIT => {
                with_window(|app| app.raw_changed(HWND(l.0 as _)));
                return LRESULT(0);
            }
            WM_COMMAND if (w.0 >> 16) as u32 == LBN_SELCHANGE => {
                with_window(|app| {
                    if app.outline.open && app.outline.control.0 as isize == l.0 {
                        app.outline.selection_changed();
                    } else if l.0 != 0 {
                        // CBN_SELCHANGE and LBN_SELCHANGE share a numeric code.
                        app.raw_changed(HWND(l.0 as _));
                    }
                });
                return LRESULT(0);
            }
            WM_COMMAND if (w.0 >> 16) as u32 == LBN_DBLCLK => {
                with_window(|app| {
                    if app.outline.open && app.outline.control.0 as isize == l.0 {
                        app.close_outline(hwnd, true);
                    }
                });
                return LRESULT(0);
            }
            pipe::DATA => {
                with_window(|app| app.stream_message(hwnd));
                return LRESULT(0);
            }
            WM_CLOSE => {
                if crate::standalone::active()
                    && (crate::standalone::DIRTY.load(std::sync::atomic::Ordering::Acquire)
                        || with_window(|app| {
                            app.desk.as_ref().is_some_and(desk::Desk::edited_form)
                        }) == Some(true))
                    && MessageBoxW(
                        Some(hwnd),
                        w!("저장하지 않은 캔버스 변경을 버리고 닫을까요?"),
                        w!("DayDream"),
                        MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
                    ) != IDYES
                {
                    return LRESULT(0);
                }
                with_window(|app| app.painter = None);
                let _ = DestroyWindow(hwnd);
                return LRESULT(0);
            }
            WM_DESTROY => {
                with_window(Window::close_float);
                PostQuitMessage(0);
                return LRESULT(0);
            }
            _ => {}
        }
        DefWindowProcW(hwnd, msg, w, l)
    }
}

fn create() -> Result<(HWND, HWND)> {
    // SAFETY: null-terminated class strings are static. The edit control is
    // parent-owned. The message loop lives for the entire parent lifetime.
    unsafe {
        let instance = HINSTANCE(GetModuleHandleW(None)?.0);
        let class = w!("DayDream.Native.Preview");
        // Read the embedded 48px entry from the project's trusted .ico
        // directory. The registered process class owns it until app exit.
        let icon = include_bytes!("../../../web/daydream.ico");
        let data = icon
            .get(6..)
            .and_then(|v| {
                v.as_chunks::<16>()
                    .0
                    .iter()
                    .take(7)
                    .find(|entry| entry[0] == 48)
            })
            .and_then(|entry| {
                let len = u32::from_le_bytes(entry[8..12].try_into().ok()?) as usize;
                let offset = u32::from_le_bytes(entry[12..16].try_into().ok()?) as usize;
                icon.get(offset..offset.checked_add(len)?)
            })
            .and_then(|v| CreateIconFromResourceEx(v, true, 0x30000, 0, 0, LR_DEFAULTSIZE).ok())
            .unwrap_or_default();
        let wc = WNDCLASSW {
            hIcon: data,
            hInstance: instance,
            lpszClassName: class,
            lpfnWndProc: Some(procedure),
            hCursor: LoadCursorW(None, IDC_ARROW)?,
            style: CS_HREDRAW | CS_VREDRAW | CS_DBLCLKS,
            ..Default::default()
        };
        if RegisterClassW(&wc) == 0 {
            return Err(Error::from_thread());
        }
        if workbench() {
            float::register(instance)?;
        }
        let dpi = GetDpiForSystem().max(96) as i32;
        let hwnd = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            class,
            w!("DayDream  ·  Native Preview  /  모의 실행"),
            WS_OVERLAPPEDWINDOW | WS_CLIPCHILDREN,
            CW_USEDEFAULT,
            CW_USEDEFAULT,
            (1360 * dpi / 96).min(GetSystemMetrics(SM_CXSCREEN)),
            (840 * dpi / 96).min(GetSystemMetrics(SM_CYSCREEN)),
            None,
            None,
            Some(instance),
            None,
        )?;
        // The system owns the border and caption. Older DWM versions can
        // decline dark captions without affecting the client area.
        let dark = 1i32;
        let _ = windows::Win32::Graphics::Dwm::DwmSetWindowAttribute(
            hwnd,
            windows::Win32::Graphics::Dwm::DWMWA_USE_IMMERSIVE_DARK_MODE,
            (&dark as *const i32).cast(),
            std::mem::size_of_val(&dark) as u32,
        );
        let edit = CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            w!("EDIT"),
            w!(""),
            WS_CHILD | WS_VISIBLE | WS_TABSTOP | WINDOW_STYLE(ES_AUTOHSCROLL as u32),
            0,
            0,
            1,
            1,
            Some(hwnd),
            None,
            Some(instance),
            None,
        )?;
        crate::ime::attach(edit)?;
        SendMessageW(edit, EM_LIMITTEXT, Some(WPARAM(1024)), None);
        SendMessageW(
            edit,
            EM_SETCUEBANNER,
            Some(WPARAM(0)),
            Some(LPARAM(w!("모의 입력 · Local echo only").as_ptr() as isize)),
        );
        let mut app = Window {
            floating: None,
            overlay: visual::Overlay::default(),
            desk: None,
            pipe: None,
            view: Preview::new(),
            painter: None,
            edit,
            outline: crate::outline::Outline::new(hwnd, instance)?,
            drafts: std::array::from_fn(|_| vec![0u16]),
            font: HFONT::default(),
            dpi: 96,
            width: 0,
            height: 0,
            dragging: false,
        };
        app.view.english = crate::prefs::english();
        app.view.contrast = crate::prefs::load("theme").as_deref() == Some("contrast");
        palette::select(crate::prefs::light());
        app.layout(hwnd)?;
        crate::access::label_editor(edit, &app.view);
        APP.with(|slot| slot.replace(Some(app)));
        Ok((hwnd, edit))
    }
}

pub(crate) fn run(check: bool) -> Result<()> {
    // SAFETY: initialize COM once on this thread before creating the Direct2D
    // resources, then release all window state before uninitializing COM.
    unsafe {
        let _ = SetProcessDpiAwarenessContext(DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2);
        CoInitializeEx(None, COINIT_APARTMENTTHREADED).ok()?;
        let result = create().and_then(|(hwnd, edit)| {
            let desk = workbench();
            let observe =
                desk || std::env::args_os().any(|a| a == "--observe" || a == "--observe-check");
            let r = if observe {
                let diagnostic = std::env::args_os().any(|a| a == "--observe-check");
                let _ = ShowWindow(edit, SW_HIDE);
                let _ = EnableWindow(edit, false);
                let form = if desk {
                    SetWindowTextW(
                        hwnd,
                        if crate::standalone::active() {
                            studio_title()
                        } else {
                            float::TITLE
                        },
                    )?;
                    Some(desk::Desk::new(hwnd)?)
                } else {
                    SetWindowTextW(hwnd, w!("DayDream  ·  참여 CLI  /  Read only"))?;
                    None
                };
                let channel = pipe::connect(hwnd, diagnostic)?;
                with_window(|app| {
                    app.pipe = Some(channel);
                    app.desk = form;
                    app.view.observe();
                    if let Some(l) = &mut app.view.live {
                        l.control = desk
                    }
                    let _ = app.layout(hwnd);
                });
                if !diagnostic {
                    let _ = ShowWindow(hwnd, SW_SHOW);
                    let _ = UpdateWindow(hwnd);
                }
                let outcome = messages(hwnd, edit);
                if with_window(|app| app.pipe.as_ref().is_some_and(|c| c.failed)) == Some(true) {
                    Err(Error::new(
                        windows::Win32::Foundation::E_FAIL,
                        "Observer disconnected",
                    ))
                } else {
                    outcome
                }
            } else if std::env::args_os().any(|a| a == "--frame-check") {
                timing::sample(hwnd, edit)
            } else if check {
                with_window(|app| {
                    SetWindowTextW(edit, w!("한글 확인 😀"))?;
                    app.key(hwnd, VK_DOWN);
                    if GetWindowTextLengthW(edit) != 0 {
                        return Err(Error::new(
                            windows::Win32::Foundation::E_FAIL,
                            "Draft crossed roles",
                        ));
                    }
                    app.key(hwnd, VK_UP);
                    app.outline.show(&app.view, false);
                    let size = SendMessageW(app.outline.control, LB_GETCOUNT, None, None);
                    if size.0 != 4 || app.outline.close(&app.view) != Some(1) {
                        return Err(Error::new(
                            windows::Win32::Foundation::E_FAIL,
                            "Outline mismatch",
                        ));
                    }
                    app.submit(hwnd);
                    if app.view.panes[app.view.selected].edits != 1
                        || GetWindowTextLengthW(edit) != 0
                    {
                        return Err(Error::new(
                            windows::Win32::Foundation::E_FAIL,
                            "Native edit failed",
                        ));
                    }
                    app.key(hwnd, VK_F6);
                    crate::probe::sample(&mut app.view, hwnd, app.width, app.height, app.dpi)
                })
                .unwrap_or_else(|| Err(Error::from_thread()))
            } else if std::env::args_os().any(|a| a == "--idle-check") {
                with_window(|app| {
                    app.view.apply(Action::Density);
                    app.render(hwnd)
                })
                .unwrap_or_else(|| Err(Error::from_thread()))
                .and_then(|_| crate::probe::idle(hwnd))
            } else {
                let smoke = std::env::args_os().any(|a| a == "--uia-smoke");
                let _ = ShowWindow(hwnd, if smoke { SW_SHOWNOACTIVATE } else { SW_SHOW });
                let _ = UpdateWindow(hwnd);
                messages(hwnd, edit)
            };
            if IsWindow(Some(hwnd)).as_bool() {
                let _ = DestroyWindow(hwnd);
            }
            if let Some(app) = APP.with(|slot| slot.take())
                && !app.font.is_invalid()
            {
                let _ = DeleteObject(app.font.into());
            }
            r
        });
        CoUninitialize();
        result
    }
}
