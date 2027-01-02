//! An owned, cancel-by-default dialog. Display the exact immutable confirmation
//! text in a native read-only edit, including line breaks and long paths.
use super::*;
use windows::Win32::UI::Controls::EM_GETLINECOUNT;
const YES: i32 = IDYES.0;
const NO: i32 = IDNO.0;
const DETAILS: i32 = 100;

fn tr(ko: &'static str, en: &'static str) -> &'static str {
    if crate::prefs::english() { en } else { ko }
}
fn caption(id: i32) -> &'static str {
    if id == YES {
        tr("확인하고 진행", "Confirm")
    } else {
        tr("취소", "Cancel")
    }
}

pub(super) fn ask(owner: HWND, message: &str) -> bool {
    if message.trim().is_empty() || message.contains('\0') {
        return false;
    }
    // The dialog manager supplies the standard #32770 class. Keep the
    // default menu, title and class fields zero in this DWORD-aligned template.
    let template = [(WS_POPUP | WS_CLIPCHILDREN).0, 0u32, 0, 0, 0, 0];
    // SAFETY: DialogBox is synchronous. INITDIALOG copies this text into
    // its child control during the call, without keeping the Rust pointer.
    unsafe {
        if !with_window(|app| app.view.contrast).unwrap_or(false)
            && let Ok(module) = GetModuleHandleW(None)
        {
            let result = DialogBoxIndirectParamW(
                Some(module.into()),
                template.as_ptr().cast(),
                Some(owner),
                Some(procedure),
                LPARAM(std::ptr::from_ref(&message) as isize),
            );
            if result != -1 && result != 0 {
                return result == YES as isize;
            }
        }
        let text = windows::core::HSTRING::from(message);
        MessageBoxW(
            Some(owner),
            &text,
            w!("DayDream · 작업 확인"),
            MB_YESNO | MB_ICONWARNING | MB_DEFBUTTON2,
        ) == IDYES
    }
}

fn rgb(v: u32) -> COLORREF {
    COLORREF(color(v).swap_bytes() >> 8)
}
fn layout(hwnd: HWND, message: Option<&str>) -> Result<()> {
    // SAFETY: all child controls are created, positioned and destroyed on
    // the owner's UI thread. Font ownership is transferred to the dialog.
    unsafe {
        let owner = GetWindow(hwnd, GW_OWNER)?;
        let mut outer = RECT::default();
        GetWindowRect(owner, &mut outer)?;
        let mut info = MONITORINFO {
            cbSize: std::mem::size_of::<MONITORINFO>() as u32,
            ..Default::default()
        };
        GetMonitorInfoW(
            MonitorFromWindow(owner, MONITOR_DEFAULTTONEAREST),
            &mut info,
        )
        .ok()?;
        let r = info.rcWork;
        let scale = (GetDpiForWindow(owner).max(96) as f32 / 96.)
            .min((r.right - r.left).max(1) as f32 / 570.)
            .min((r.bottom - r.top).max(1) as f32 / 245.);
        let px = |n: i32| (n as f32 * scale).round() as i32;
        let width = px(552);
        let body = if let Some(msg) = message {
            SetWindowTextW(hwnd, w!("DayDream · 작업 확인"))?;
            for id in [NO, YES] {
                let text = windows::core::HSTRING::from(caption(id));
                let button = CreateWindowExW(
                    WINDOW_EX_STYLE::default(),
                    w!("BUTTON"),
                    &text,
                    WS_TABSTOP | WS_CHILD | WS_VISIBLE | WINDOW_STYLE(BS_OWNERDRAW as u32),
                    0,
                    0,
                    1,
                    1,
                    Some(hwnd),
                    Some(HMENU(id as usize as _)),
                    None,
                    None,
                )?;
                fields::track(button)?;
            }
            // edit() reads the entire control back and fails on any truncation.
            let body = edit(hwnd, 'r', msg)?;
            SetWindowLongPtrW(body, GWLP_ID, DETAILS as isize);
            body
        } else {
            GetDlgItem(Some(hwnd), DETAILS)?
        };
        let font = CreateFontW(
            -px(14),
            0,
            0,
            0,
            450,
            0,
            0,
            0,
            DEFAULT_CHARSET,
            OUT_DEFAULT_PRECIS,
            CLIP_DEFAULT_PRECIS,
            CLEARTYPE_QUALITY,
            0,
            w!("Segoe UI"),
        );
        if font.is_invalid() {
            return Err(Error::new(E_FAIL, "Dialog font"));
        }
        let old = SetWindowLongPtrW(hwnd, GWLP_USERDATA, font.0 as isize);
        SendMessageW(
            body,
            WM_SETFONT,
            Some(WPARAM(font.0 as usize)),
            Some(LPARAM(0)),
        );
        if old != 0 {
            let _ = DeleteObject(HGDIOBJ(old as _));
        }
        MoveWindow(body, px(22), px(74), width - px(44), px(80), false)?;
        let rows = SendMessageW(body, EM_GETLINECOUNT, None, None)
            .0
            .clamp(3, 21) as i32;
        let height = px(164 + rows * 22).min(r.bottom - r.top - px(12));
        let x = ((outer.left + outer.right - width) / 2)
            .max(r.left)
            .min(r.right - width);
        let y = ((outer.top + outer.bottom - height) / 2)
            .max(r.top)
            .min(r.bottom - height);
        SetWindowPos(
            hwnd,
            None,
            x,
            y,
            width,
            height,
            SWP_NOZORDER | SWP_NOACTIVATE,
        )?;
        let region = CreateRoundRectRgn(0, 0, width + 1, height + 1, px(32), px(32));
        if !region.is_invalid() && SetWindowRgn(hwnd, Some(region), true) == 0 {
            let _ = DeleteObject(region.into());
        }
        MoveWindow(body, px(22), px(74), width - px(44), height - px(164), true)?;
        let _ = ShowWindow(body, SW_SHOWNA);
        for (id, offset) in [(NO, 272), (YES, 142)] {
            MoveWindow(
                GetDlgItem(Some(hwnd), id)?,
                width - px(offset),
                height - px(54),
                px(122),
                px(36),
                true,
            )?;
        }
    }
    Ok(())
}

fn paint(hwnd: HWND, dc: HDC, item: Option<&DRAWITEMSTRUCT>) {
    // SAFETY: stock drawing objects and the dialog's font are restored
    // before returning the borrowed paint or owner-draw DC to Windows.
    unsafe {
        let mut r = RECT::default();
        if dc.is_invalid() || GetClientRect(hwnd, &mut r).is_err() {
            return;
        }
        let saved = SaveDC(dc);
        if saved == 0 {
            return;
        }
        let px = |n: i32| (r.right * n + 276) / 552;
        SelectObject(dc, GetStockObject(DC_BRUSH));
        SelectObject(dc, GetStockObject(DC_PEN));
        let font = GetWindowLongPtrW(hwnd, GWLP_USERDATA);
        if font != 0 {
            SelectObject(dc, HGDIOBJ(font as _));
        }
        SetBkMode(dc, TRANSPARENT);
        let text = |s: &str, mut rect: RECT, ink, align| {
            SetTextColor(dc, rgb(ink));
            DrawTextW(
                dc,
                &mut s.encode_utf16().collect::<Vec<_>>(),
                &mut rect,
                align | DT_VCENTER | DT_SINGLELINE | DT_NOPREFIX,
            );
        };
        if let Some(b) = item {
            let id = b.CtlID as i32;
            let focus = b.itemState.0 & ODS_FOCUS.0 != 0;
            let hover = fields::hovered(b.hwndItem);
            let pressed = b.itemState.0 & ODS_SELECTED.0 != 0;
            let bounds = b.rcItem;
            SetDCBrushColor(dc, rgb(0x1e1f22));
            FillRect(dc, &bounds, HBRUSH(GetStockObject(DC_BRUSH).0));
            let primary = id == YES;
            let fill = if primary {
                if pressed {
                    0x88cab5
                } else if hover {
                    0xb9eeda
                } else {
                    0xa5e4cf
                }
            } else if hover || pressed {
                0x34363b
            } else {
                0x26282b
            };
            SetDCBrushColor(dc, rgb(fill));
            SetDCPenColor(
                dc,
                rgb(if focus {
                    0x98bdf5
                } else if primary {
                    fill
                } else {
                    0x44464d
                }),
            );
            let _ = RoundRect(dc, 0, 0, bounds.right, bounds.bottom, px(16), px(16));
            text(
                caption(id),
                bounds,
                if primary { 0x112720 } else { 0xecedef },
                DT_CENTER,
            );
        } else {
            SetDCBrushColor(dc, rgb(0x1e1f22));
            SetDCPenColor(dc, rgb(0x44464d));
            let _ = RoundRect(dc, 0, 0, r.right, r.bottom, px(32), px(32));
            SetDCPenColor(dc, rgb(0x34363b));
            for y in [px(54), r.bottom - px(72)] {
                let _ = MoveToEx(dc, 1, y, None);
                let _ = LineTo(dc, r.right - 1, y);
            }
            text(
                tr("작업 확인", "Confirm action"),
                RECT {
                    left: px(22),
                    top: 0,
                    right: r.right,
                    bottom: px(54),
                },
                0xecedef,
                DT_LEFT,
            );
            text(
                "DayDream",
                RECT {
                    right: r.right - px(22),
                    bottom: px(54),
                    ..Default::default()
                },
                0xa0a4ab,
                DT_RIGHT,
            );
            text(
                tr("Esc   취소", "Esc   Cancel"),
                RECT {
                    left: px(22),
                    top: r.bottom - px(72),
                    ..r
                },
                0xa0a4ab,
                DT_LEFT,
            );
        }
        let _ = RestoreDC(dc, saved);
    }
}

unsafe extern "system" fn procedure(hwnd: HWND, msg: u32, w: WPARAM, l: LPARAM) -> isize {
    // SAFETY: Win32 supplies these pointer parameters only for the indicated
    // messages. An unrecognized result never approves an operation.
    unsafe {
        match msg {
            WM_INITDIALOG if l.0 != 0 => {
                let message = *(l.0 as *const &str);
                if layout(hwnd, Some(message)).is_err() {
                    let _ = EndDialog(hwnd, -1);
                    return 1;
                }
                SendMessageW(hwnd, DM_SETDEFID, Some(WPARAM(NO as usize)), None);
                if let Ok(b) = GetDlgItem(Some(hwnd), NO) {
                    let _ = SetFocus(Some(b));
                }
                0
            }
            WM_DPICHANGED => {
                if layout(hwnd, None).is_err() {
                    let _ = EndDialog(hwnd, NO as isize);
                }
                1
            }
            WM_ERASEBKGND => 1,
            WM_PAINT => {
                let mut ps = PAINTSTRUCT::default();
                let dc = BeginPaint(hwnd, &mut ps);
                paint(hwnd, dc, None);
                let _ = EndPaint(hwnd, &ps);
                1
            }
            WM_CTLCOLORSTATIC if w.0 != 0 => {
                let dc = HDC(w.0 as _);
                SetBkColor(dc, rgb(0x1e1f22));
                SetTextColor(dc, rgb(0xecedef));
                SetDCBrushColor(dc, rgb(0x1e1f22));
                GetStockObject(DC_BRUSH).0 as isize
            }
            WM_DRAWITEM if l.0 != 0 => {
                let item = &*(l.0 as *const DRAWITEMSTRUCT);
                if item.CtlType != ODT_BUTTON {
                    return 0;
                }
                paint(hwnd, item.hDC, Some(item));
                1
            }
            WM_CLOSE => {
                let _ = EndDialog(hwnd, NO as isize);
                1
            }
            WM_COMMAND if w.0 >> 16 == BN_CLICKED as usize => {
                let id = (w.0 & 0xffff) as i32;
                if !matches!(id, YES | NO | 1 | 2) {
                    return 0;
                }
                let _ = EndDialog(hwnd, if id == YES { YES } else { NO } as isize);
                1
            }
            WM_NCDESTROY => {
                let f = SetWindowLongPtrW(hwnd, GWLP_USERDATA, 0);
                if f != 0 {
                    let _ = DeleteObject(HGDIOBJ(f as _));
                }
                0
            }
            _ => 0,
        }
    }
}
