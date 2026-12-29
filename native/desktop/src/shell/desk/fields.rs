//! Theme the closed selection while retaining the OS list, IME, keyboard,
//! automation and screen reader behavior. All handles stay on the UI thread.
use super::*;
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
const CHOICE: usize = 42;
pub(super) fn style(h: HWND) -> Result<()> {
    // SAFETY: installed on one of our freshly created standard combo boxes.
    unsafe { SetWindowSubclass(h, Some(combo), CHOICE, 0).ok() }
}
pub(super) fn resize(h: HWND, scale: f32, logical: f32) {
    // SAFETY: CB_SETITEMHEIGHT with -1 sets the combo selection height.
    unsafe {
        let cur = SendMessageW(h, CB_GETITEMHEIGHT, Some(WPARAM(usize::MAX)), None);
        let px = (logical * scale).round() as isize;
        if cur.0 != px {
            SendMessageW(
                h,
                CB_SETITEMHEIGHT,
                Some(WPARAM(usize::MAX)),
                Some(LPARAM(px)),
            );
        }
    }
}
thread_local! {static HOT:std::cell::Cell<HWND>=std::cell::Cell::new(HWND::default());}
pub(super) fn hovered(h: HWND) -> bool {
    HOT.with(|hot| hot.get() == h)
}
pub(super) fn track(h: HWND) -> Result<()> {
    // SAFETY: a new, thread-owned button. The subclass has no pointer payload.
    unsafe { SetWindowSubclass(h, Some(mouse), 43, 0).ok() }
}
unsafe extern "system" fn mouse(
    h: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    use windows::Win32::UI::Input::KeyboardAndMouse::{
        TME_LEAVE, TRACKMOUSEEVENT, TrackMouseEvent,
    };
    // SAFETY: register for mouse leave once per entry. No capture or change
    // to keyboard focus. Remove the subclass before destruction.
    unsafe {
        if msg == WM_MOUSEMOVE && !hovered(h) {
            let mut watch = TRACKMOUSEEVENT {
                cbSize: std::mem::size_of::<TRACKMOUSEEVENT>() as u32,
                dwFlags: TME_LEAVE,
                hwndTrack: h,
                ..Default::default()
            };
            if TrackMouseEvent(&mut watch).is_ok() {
                HOT.with(|hot| hot.set(h));
                let _ = InvalidateRect(Some(h), None, false);
            }
        } else if matches!(msg, 0x02a3 | WM_NCDESTROY | WM_SHOWWINDOW) {
            if hovered(h) {
                HOT.with(|hot| hot.set(HWND::default()));
                let _ = InvalidateRect(Some(h), None, false);
            }
            if msg == WM_NCDESTROY {
                let _ = RemoveWindowSubclass(h, Some(mouse), id);
            }
        }
        DefSubclassProc(h, msg, w, l)
    }
}
unsafe extern "system" fn combo(
    h: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    // SAFETY: process only our own child. Non-paint messages, including
    // accessibility and combo keyboard navigation, always go to comctl32.
    unsafe {
        if msg == WM_NCDESTROY {
            let _ = RemoveWindowSubclass(h, Some(combo), id);
        } else if matches!(msg, WM_PAINT | WM_PRINTCLIENT | WM_PRINT)
            && !with_window(|app| app.view.contrast).unwrap_or(false)
        {
            let mut ps = PAINTSTRUCT::default();
            let paint = msg == WM_PAINT;
            let dc = if paint {
                BeginPaint(h, &mut ps)
            } else {
                HDC(w.0 as _)
            };
            if !dc.is_invalid() {
                render(h, dc);
            }
            if paint {
                let _ = EndPaint(h, &ps);
            }
            return LRESULT(0);
        }
        let result = DefSubclassProc(h, msg, w, l);
        if matches!(
            msg,
            CB_SETCURSEL
                | WM_SETFOCUS
                | WM_KILLFOCUS
                | WM_ENABLE
                | WM_KEYDOWN
                | WM_LBUTTONUP
                | CB_SHOWDROPDOWN
        ) {
            let _ = InvalidateRect(Some(h), None, false);
        }
        result
    }
}
unsafe fn render(h: HWND, dc: HDC) {
    // SAFETY: borrowed DC, window, stock pen, brush and control font are
    // restored before returning. No caller data is written by the renderer.
    unsafe {
        let mut r = RECT::default();
        if GetClientRect(h, &mut r).is_err() {
            return;
        }
        let saved = SaveDC(dc);
        if saved == 0 {
            return;
        }
        let scale = GetDpiForWindow(h).max(96) as f32 / 96.;
        let px = |v: f32| (v * scale).round() as i32;
        let rgb = |v| COLORREF(color(v).swap_bytes() >> 8);
        let brush = HBRUSH(GetStockObject(DC_BRUSH).0);
        let focus = GetFocus() == h;
        SetDCBrushColor(dc, rgb(0x1e1f22));
        FillRect(dc, &r, brush);
        SelectObject(dc, GetStockObject(NULL_PEN));
        SelectObject(dc, brush.into());
        for (pad, c) in [(0, if focus { 0xa5e4cf } else { 0x585c65 }), (1, 0x1a1b1e)] {
            SetDCBrushColor(dc, rgb(c));
            let _ = RoundRect(
                dc,
                pad,
                pad,
                r.right + 1 - pad,
                r.bottom + 1 - pad,
                px(14.),
                px(14.),
            );
        }
        let ink = rgb(if IsWindowEnabled(h).as_bool() {
            0xecedef
        } else {
            0x85878d
        });
        SelectObject(dc, GetStockObject(DC_PEN));
        SetDCPenColor(dc, ink);
        let x = r.right - px(14.);
        let y = r.bottom / 2;
        for j in 0..px(1.) {
            let _ = MoveToEx(dc, x - px(4.), y - px(2.) + j, None);
            let _ = LineTo(dc, x, y + px(2.) + j);
            let _ = LineTo(dc, x + px(4.), y - px(2.) + j);
        }
        let f = SendMessageW(h, WM_GETFONT, None, None);
        if f.0 != 0 {
            SelectObject(dc, HGDIOBJ(f.0 as _));
        }
        SetBkColor(dc, rgb(0x1a1b1e));
        SetTextColor(dc, ink);
        r.left += px(10.);
        r.right -= px(24.);
        let mut buf = [0u16; 512];
        let n = GetWindowTextW(h, &mut buf).max(0) as usize;
        DrawTextW(
            dc,
            &mut buf[..n],
            &mut r,
            DT_LEFT | DT_SINGLELINE | DT_VCENTER | DT_END_ELLIPSIS | DT_NOPREFIX,
        );
        let _ = RestoreDC(dc, saved);
    }
}
