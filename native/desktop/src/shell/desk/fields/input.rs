//! Insets live outside the EDIT client, leaving selection, scrolling, direct
//! input and IME composition entirely in the original window class.
use super::*;
const EDIT: usize = 45;
pub(in crate::shell::desk) fn style_edit(h: HWND, kind: char) -> Result<()> {
    // SAFETY: no allocated state. The subclass only holds the field kind.
    unsafe { SetWindowSubclass(h, Some(field), EDIT, kind as usize).ok() }
}
fn margins(w: i32, h: i32, dpi: u32, multi: bool) -> (i32, i32) {
    let scale = |n: i32| (n * dpi as i32 + 48) / 96;
    let x = scale(10).min(((w - scale(16)) / 2).max(0));
    let y = ((h - scale(16)) / 2).clamp(0, scale(if multi { 8 } else { 12 }));
    (x, y)
}
fn placeholder(h: HWND) -> Option<&'static str> {
    with_window(|app| {
        let desk = app.desk.as_ref()?;
        let i = desk.rows.iter().position(|r| r.input == h)?;
        let en = crate::prefs::english();
        let hint = if desk.composing() {
            match i {
                1 => ("선택한 프로젝트 폴더", "Project folder"),
                2 => ("예시  src/main.rs", "e.g. src/main.rs"),
                3 => ("예시  tests/main.rs", "e.g. tests/main.rs"),
                4 => (
                    "무엇을 만들거나 수정할까요?",
                    "What would you like to build or change?",
                ),
                9 => ("실행 검색…", "Search runs…"),
                _ => return None,
            }
        } else if desk.form.title == "명령 팔레트" {
            ("화면 이름으로 검색…", "Search commands…")
        } else if desk.form.fields.get(i)?.kind == 'f' {
            ("프로젝트 폴더 선택", "Select a project folder")
        } else {
            match desk.form.fields.get(i)?.label.as_str() {
                "HTTPS 주소" | "이전 HTTPS 주소" => {
                    ("https://pc.example.com", "https://pc.example.com")
                }
                "확인 코드" => ("휴대폰에 표시된 코드", "Code shown on the phone"),
                "요청" => ("작업 내용을 입력하세요", "Describe the task"),
                "봇 이름" if desk.form.title == "실행 준비" => {
                    ("봇으로 저장할 때 입력", "Only when saving a bot")
                }
                "봇 이름" | "공유할 봇 이름" => ("저장한 봇 이름", "Saved bot name"),
                "새 기억" => ("이 봇에 남길 작업 정보", "Context for this bot"),
                "새 경로 · 한 줄에 하나" => ("src/new_file.rs", "src/new_file.rs"),
                "소유자/저장소" => ("owner/repository", "owner/repository"),
                "명령 찾기" => ("명령 또는 화면 이름", "Search by command or screen"),
                _ => return None,
            }
        };
        Some(if en { hint.1 } else { hint.0 })
    })
    .flatten()
}

unsafe fn hint(h: HWND, provided: Option<HDC>, multi: bool) {
    // SAFETY: the native edit remains the only text source. Hints are
    // painted on empty, unfocused fields and never copied into field data.
    unsafe {
        if GetFocus() == h || GetWindowTextLengthW(h) != 0 || contrast() {
            return;
        }
        let Some(text) = placeholder(h) else { return };
        let dc = provided.unwrap_or_else(|| GetDC(Some(h)));
        if dc.is_invalid() {
            return;
        }
        let saved = SaveDC(dc);
        if saved != 0 {
            let mut r = RECT::default();
            if GetClientRect(h, &mut r).is_ok() {
                let f = SendMessageW(h, WM_GETFONT, None, None);
                if f.0 != 0 {
                    SelectObject(dc, HGDIOBJ(f.0 as _));
                }
                let bg = field_fill(IsWindowEnabled(h).as_bool());
                SetBkColor(dc, bg);
                SetDCBrushColor(dc, bg);
                FillRect(dc, &r, HBRUSH(GetStockObject(DC_BRUSH).0));
                SetTextColor(dc, rgb(0xa0a4ab));
                let mut value: Vec<_> = text.encode_utf16().collect();
                DrawTextW(
                    dc,
                    &mut value,
                    &mut r,
                    DT_SINGLELINE
                        | DT_END_ELLIPSIS
                        | DT_NOPREFIX
                        | if multi { DT_TOP } else { DT_VCENTER },
                );
            }
            let _ = RestoreDC(dc, saved);
        }
        if provided.is_none() {
            ReleaseDC(Some(h), dc);
        }
    }
}
unsafe fn border(h: HWND, provided: Option<HDC>, multi: bool) {
    // SAFETY: draw only on the non-client inset around the native content.
    // Keep the OS scrollbar, caret, IME and selection outside the clip.
    unsafe {
        let mut r = RECT::default();
        if GetWindowRect(h, &mut r).is_err() {
            return;
        }
        r.right -= r.left;
        r.bottom -= r.top;
        r.left = 0;
        r.top = 0;
        let (x, y) = margins(r.right, r.bottom, GetDpiForWindow(h).max(96), multi);
        let dc = provided.unwrap_or_else(|| GetWindowDC(Some(h)));
        if dc.is_invalid() {
            return;
        }
        let saved = SaveDC(dc);
        if saved != 0 {
            ExcludeClipRect(dc, x, y, r.right - x, r.bottom - y);
            frame(h, dc, r, false);
            let _ = RestoreDC(dc, saved);
        }
        if provided.is_none() {
            ReleaseDC(Some(h), dc);
        }
    }
}

unsafe extern "system" fn field(
    h: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    kind: usize,
) -> LRESULT {
    let multi = kind == 'm' as usize || kind == 'u' as usize;
    // SAFETY: the rectangle is borrowed only during WM_NCCALCSIZE. In both
    // layouts the proposed window RECT is the first structure member.
    unsafe {
        if msg == WM_NCCALCSIZE && l.0 != 0 {
            let r = &mut *(l.0 as *mut RECT);
            let (x, y) = margins(
                r.right - r.left,
                r.bottom - r.top,
                GetDpiForWindow(h).max(96),
                multi,
            );
            r.left += x;
            r.right -= x;
            r.top += y;
            r.bottom -= y;
        } else if msg == WM_NCDESTROY {
            let _ = RemoveWindowSubclass(h, Some(field), id);
        } else if msg == EM_SETCUEBANNER {
            // Retain the standard accessible cue, hiding it during entry.
            return DefSubclassProc(h, msg, WPARAM(0), l);
        }
        let result = DefSubclassProc(h, msg, w, l);
        match msg {
            WM_NCHITTEST if matches!(result.0 as u32, HTBORDER | HTNOWHERE) => {
                return LRESULT(HTCLIENT as isize);
            }
            WM_NCPAINT => border(h, None, multi),
            WM_PRINT if w.0 != 0 && (l.0 as i32 & PRF_NONCLIENT) != 0 => {
                border(h, Some(HDC(w.0 as _)), multi)
            }
            WM_PAINT => hint(h, None, multi),
            WM_PRINTCLIENT if w.0 != 0 => hint(h, Some(HDC(w.0 as _)), multi),
            WM_ENABLE | WM_KILLFOCUS | WM_SETFOCUS | WM_SETFONT | WM_SETTEXT => redraw_control(h),
            _ => {}
        }
        result
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn compact_and_full_inputs_keep_a_native_text_line() {
        for dpi in [96, 120, 144, 168, 192, 240, 288] {
            for logical in [17, 21, 23, 24, 28, 31, 35, 38, 56, 128] {
                let h = (logical * dpi + 48) / 96;
                for multi in [true, false] {
                    let (_, y) = margins(220, h, dpi as u32, multi);
                    assert!(h - 2 * y >= (16 * dpi + 48) / 96)
                }
            }
        }
        assert_eq!(margins(180, 38, 96, false), (10, 11));
        assert_eq!(margins(180, 56, 96, true), (10, 8));
    }
}
