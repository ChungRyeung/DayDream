//! Match web/styles.css while retaining the OS list, IME, keyboard,
//! automation and screen reader behavior. All handles stay on the UI thread.
use super::*;
use windows::Win32::UI::Controls::{MEASUREITEMSTRUCT, ODS_COMBOBOXEDIT, ODT_COMBOBOX};
mod input;
pub(super) use input::style_edit;
use windows::Win32::UI::Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass};
const CHOICE: usize = 42;
pub(super) fn style(h: HWND) -> Result<()> {
    // SAFETY: installed on one of our freshly created standard combo boxes.
    unsafe {
        SetWindowSubclass(h, Some(combo), CHOICE, 0).ok()?;
        // Popup rows can be taller than compact inspector fields. Parent
        // layouts with extra space override this value using resize().
        resize(h, GetDpiForWindow(h).max(96) as f32 / 96., 17.);
    }
    Ok(())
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
                redraw_control(h);
                if let Ok(parent) = GetParent(h)
                    && with_window(|app| {
                        app.desk
                            .as_ref()
                            .is_some_and(|d| d.composing() && d.rail_icon(h).is_some())
                    }) == Some(true)
                {
                    let _ = InvalidateRect(Some(parent), None, false);
                }
            }
        } else if matches!(msg, 0x02a3 | WM_NCDESTROY | WM_SHOWWINDOW) {
            if hovered(h) {
                HOT.with(|hot| hot.set(HWND::default()));
                redraw_control(h);
                if msg == 0x02a3
                    && let Ok(parent) = GetParent(h)
                    && with_window(|app| {
                        app.desk
                            .as_ref()
                            .is_some_and(|d| d.composing() && d.rail_icon(h).is_some())
                    }) == Some(true)
                {
                    let _ = InvalidateRect(Some(parent), None, false);
                }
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
        if msg == WM_SETFONT {
            let target = px(h, 32.);
            if SendMessageW(h, CB_GETITEMHEIGHT, Some(WPARAM(0)), None).0 != target as isize {
                SendMessageW(
                    h,
                    CB_SETITEMHEIGHT,
                    Some(WPARAM(0)),
                    Some(LPARAM(target as isize)),
                );
            }
        }
        if matches!(
            msg,
            CB_SETCURSEL
                | WM_MOUSEWHEEL
                | WM_LBUTTONDOWN
                | WM_CAPTURECHANGED
                | WM_SETFOCUS
                | WM_KILLFOCUS
                | WM_ENABLE
                | WM_KEYDOWN
                | WM_LBUTTONUP
                | CB_SHOWDROPDOWN
        ) {
            redraw_control(h);
        }
        result
    }
}

fn redraw_control(h: HWND) {
    // SAFETY: the subclass runs on the control's owner thread.
    unsafe {
        let _ = RedrawWindow(Some(h), None, None, RDW_INVALIDATE | RDW_FRAME);
    }
}
fn rgb(n: u32) -> COLORREF {
    COLORREF(color(n).swap_bytes() >> 8)
}
fn px(h: HWND, logical: f32) -> i32 {
    // SAFETY: use this control's monitor DPI, including on a detached window.
    (logical * (unsafe { GetDpiForWindow(h) }.max(96) as f32 / 96.)).round() as i32
}
fn contrast() -> bool {
    with_window(|app| app.view.contrast).unwrap_or(false)
}

fn field_fill(enabled: bool) -> COLORREF {
    if contrast() {
        // SAFETY: query a system color only.
        unsafe { COLORREF(GetSysColor(COLOR_WINDOW)) }
    } else {
        rgb(if enabled { 0x1a1b1e } else { 0x1e1f22 })
    }
}
/// The same inset border on text fields and selects. The caller must save the
/// DC and protect native text, scrollbars, IME and caret with a clip.
unsafe fn frame(h: HWND, dc: HDC, r: RECT, open: bool) {
    // SAFETY: owner-draw or subclass DC, stock objects restored by the caller.
    unsafe {
        let enabled = IsWindowEnabled(h).as_bool();
        let focused = enabled && (GetFocus() == h || open);
        let edge = if contrast() {
            COLORREF(GetSysColor(if focused {
                COLOR_HIGHLIGHT
            } else {
                COLOR_WINDOWTEXT
            }))
        } else {
            rgb(if !enabled {
                0x34363b
            } else if focused {
                0xa5e4cf
            } else if hovered(h) {
                0xa0a4ab
            } else {
                0x44464d
            })
        };
        let brush = HBRUSH(GetStockObject(DC_BRUSH).0);
        let base = with_window(|app| {
            app.desk
                .as_ref()
                .is_some_and(|d| d.composing() && d.rows.iter().take(5).any(|row| row.input == h))
        })
        .unwrap_or(false);
        SetDCBrushColor(dc, rgb(if base { 0x17181a } else { 0x1e1f22 }));
        FillRect(dc, &r, brush);
        SelectObject(dc, GetStockObject(NULL_PEN));
        SelectObject(dc, brush.into());
        let radius = px(h, 16.).min(r.bottom);
        let line = px(h, if focused { 2. } else { 1. }).max(1);
        for (pad, clr) in [(0, edge), (line, field_fill(enabled))] {
            SetDCBrushColor(dc, clr);
            let diameter = (radius - pad * 2).max(1);
            let _ = RoundRect(
                dc,
                pad,
                pad,
                r.right + 1 - pad,
                r.bottom + 1 - pad,
                diameter,
                diameter,
            );
        }
    }
}

unsafe fn render(h: HWND, dc: HDC) {
    // SAFETY: borrowed DC and selected stock objects are restored before returning.
    unsafe {
        let mut r = RECT::default();
        if GetClientRect(h, &mut r).is_err() {
            return;
        }
        let saved = SaveDC(dc);
        if saved == 0 {
            return;
        }
        let open = SendMessageW(h, CB_GETDROPPEDSTATE, None, None).0 != 0;
        frame(h, dc, r, open);
        let enabled = IsWindowEnabled(h).as_bool();
        let ink = rgb(if enabled { 0xecedef } else { 0x85878d });
        SelectObject(dc, GetStockObject(DC_PEN));
        SetDCPenColor(dc, if open { rgb(0xa5e4cf) } else { ink });
        let x = r.right - px(h, 15.);
        let y = r.bottom / 2;
        let dy = if open { -px(h, 2.) } else { px(h, 2.) };
        for j in 0..px(h, 1.) {
            let _ = MoveToEx(dc, x - px(h, 4.), y - dy + j, None);
            let _ = LineTo(dc, x, y + dy + j);
            let _ = LineTo(dc, x + px(h, 4.), y - dy + j);
        }
        let font = SendMessageW(h, WM_GETFONT, None, None);
        if font.0 != 0 {
            SelectObject(dc, HGDIOBJ(font.0 as _));
        }
        SetBkMode(dc, TRANSPARENT);
        SetTextColor(dc, ink);
        r.left += px(h, 10.);
        r.right -= px(h, 26.);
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

// CBS_HASSTRINGS keeps standard keyboard search, CB_FINDSTRINGEXACT, UIA
// and the engine's index mapping even for localized owner-drawn rows.
pub(in crate::shell) fn measure(parent: HWND, item: &mut MEASUREITEMSTRUCT) -> bool {
    if item.CtlType != ODT_COMBOBOX {
        return false;
    }
    item.itemHeight = px(parent, 32.) as u32;
    true
}
pub(in crate::shell) fn draw_choice(item: &DRAWITEMSTRUCT) -> bool {
    if item.CtlType != ODT_COMBOBOX {
        return false;
    }
    let h = item.hwndItem;
    let dc = item.hDC;
    let state = item.itemState.0;
    let selected = state & ODS_SELECTED.0 != 0;
    let closed = state & ODS_COMBOBOXEDIT.0 != 0;
    let system = contrast();
    // SAFETY: Win32 supplies a synchronous DRAWITEMSTRUCT for our owned
    // combo. CB_GETLBTEXTLEN and CB_GETLBTEXT run back-to-back on its UI
    // thread, using the string buffer owned by the standard combo class.
    unsafe {
        let saved = SaveDC(dc);
        if saved == 0 {
            return false;
        }
        let (bg, ink) = if system {
            (
                COLORREF(GetSysColor(if selected {
                    COLOR_HIGHLIGHT
                } else {
                    COLOR_WINDOW
                })),
                COLORREF(GetSysColor(if selected {
                    COLOR_HIGHLIGHTTEXT
                } else {
                    COLOR_WINDOWTEXT
                })),
            )
        } else {
            (
                rgb(if closed {
                    0x1a1b1e
                } else if selected {
                    0x26282b
                } else {
                    0x1e1f22
                }),
                rgb(if state & ODS_DISABLED.0 != 0 {
                    0x85878d
                } else if selected && !closed {
                    0xa5e4cf
                } else {
                    0xecedef
                }),
            )
        };
        let mut r = item.rcItem;
        SetDCBrushColor(dc, bg);
        FillRect(dc, &r, HBRUSH(GetStockObject(DC_BRUSH).0));
        if !closed && selected && !system {
            let mut mark = r;
            mark.right = mark.left + px(h, 3.);
            SetDCBrushColor(dc, ink);
            FillRect(dc, &mark, HBRUSH(GetStockObject(DC_BRUSH).0));
        }
        if item.itemID != u32::MAX {
            let index = WPARAM(item.itemID as usize);
            let size = SendMessageW(h, CB_GETLBTEXTLEN, Some(index), None).0;
            if (1..=2_000_000).contains(&size) {
                let mut buf = vec![0u16; size as usize + 1];
                let n = SendMessageW(
                    h,
                    CB_GETLBTEXT,
                    Some(index),
                    Some(LPARAM(buf.as_mut_ptr() as isize)),
                )
                .0;
                if (1..=size).contains(&n) {
                    r.left += px(h, 10.);
                    r.right -= px(h, 8.);
                    SetBkMode(dc, TRANSPARENT);
                    SetTextColor(dc, ink);
                    DrawTextW(
                        dc,
                        &mut buf[..n as usize],
                        &mut r,
                        DT_SINGLELINE | DT_VCENTER | DT_NOPREFIX | DT_END_ELLIPSIS,
                    );
                }
            }
        }
        if system && state & ODS_FOCUS.0 != 0 {
            let _ = DrawFocusRect(dc, &item.rcItem);
        }
        let _ = RestoreDC(dc, saved);
        // Standard controls can draw their selection directly in response to
        // a key event. Queue one normal paint for the full rounded field.
        if closed && !system {
            let _ = InvalidateRect(Some(h), None, false);
        }
    }
    true
}
