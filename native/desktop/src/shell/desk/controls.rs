//! Standard keyboard- and UIA-accessible Win32 fields.
use super::*;
use crate::work::Field;

pub(super) fn create(parent: HWND, kind: char, text: &str) -> Result<HWND> {
    let (class, style) = match kind {
        'b' => (w!("BUTTON"), WS_TABSTOP | WINDOW_STYLE(BS_OWNERDRAW as u32)),
        's' => (w!("STATIC"), WINDOW_STYLE(0x200 | 0x80)), // SS_CENTERIMAGE | SS_NOPREFIX
        'c' => (
            w!("COMBOBOX"),
            WS_TABSTOP
                | WS_VSCROLL
                | WINDOW_STYLE((CBS_DROPDOWNLIST | CBS_OWNERDRAWFIXED | CBS_HASSTRINGS) as u32),
        ),
        'r' | 'm' | 'u' => (
            w!("EDIT"),
            WS_TABSTOP
                | if kind == 'u' {
                    WINDOW_STYLE(0)
                } else {
                    WS_VSCROLL
                }
                | WINDOW_STYLE(
                    (ES_MULTILINE
                        | ES_AUTOVSCROLL
                        | ES_WANTRETURN
                        | if kind == 'r' { ES_READONLY } else { 0 }) as u32,
                ),
        ),
        _ => (w!("EDIT"), WS_TABSTOP | WINDOW_STYLE(ES_AUTOHSCROLL as u32)),
    };
    // SAFETY: built-in classes and live same-thread parent own these handles.
    let h = unsafe {
        CreateWindowExW(
            WINDOW_EX_STYLE::default(),
            class,
            w!(""),
            WS_CHILD | style,
            0,
            0,
            1,
            1,
            Some(parent),
            None,
            None,
            None,
        )?
    };
    if !matches!(kind, 's' | 'b') {
        // SAFETY: static theme name on an owned child. Classic Windows can
        // simply retain its system theme if this class isn't available.
        unsafe {
            let _ = windows::Win32::UI::Controls::SetWindowTheme(
                h,
                if palette::light() {
                    w!("Explorer")
                } else {
                    w!("DarkMode_Explorer")
                },
                PCWSTR::null(),
            );
        }
    }
    if !matches!(kind, 's' | 'r') {
        fields::track(h)?;
    }
    if kind == 'c' {
        fields::style(h)?;
    } else if !matches!(kind, 's' | 'b' | 'r') {
        fields::style_edit(h, kind)?;
    }
    if !text.is_empty() {
        set(h, text)
    }
    Ok(h)
}
pub(super) fn edit(parent: HWND, kind: char, text: &str) -> Result<HWND> {
    let h = create(parent, kind, "")?;
    let max = match kind {
        'r' => 2_000_000,
        't' => 8192,
        _ => 65536,
    };
    // SAFETY: plain EDIT control copies the limit and subsequent UTF-16 text.
    unsafe {
        SendMessageW(h, EM_LIMITTEXT, Some(WPARAM(max)), None);
    }
    if kind == 't' {
        crate::ime::track_edit(h, true)?;
    }
    set(h, text);
    if read(h).as_deref() != Some(text.replace("\r\n", "\n").as_str()) {
        return Err(Error::new(E_FAIL, "Display incomplete"));
    }
    Ok(h)
}
pub(super) fn set(h: HWND, text: &str) {
    let lines = text.replace("\r\n", "\n").replace('\n', "\r\n");
    let value = windows::core::HSTRING::from(lines);
    // SAFETY: SetWindowTextW copies the supplied string synchronously.
    unsafe {
        let _ = SetWindowTextW(h, &value);
    }
}
pub(super) fn read(h: HWND) -> Option<String> {
    // SAFETY: own control, same thread. Buffer includes terminating NUL.
    unsafe {
        let n = GetWindowTextLengthW(h);
        if !(0..=2_000_000).contains(&n) {
            return None;
        }
        let mut buf = vec![0u16; n as usize + 1];
        let copied = GetWindowTextW(h, &mut buf);
        if copied != n {
            return None;
        }
        String::from_utf16(&buf[..copied as usize])
            .ok()
            .map(|v| v.replace("\r\n", "\n"))
    }
}
pub(super) fn choice_text(f: &Field, name: &str, value: &str) -> windows::core::HSTRING {
    if f.label == "선택한 노드"
        && let Some((index, title)) = name.split_once("   ")
    {
        return windows::core::HSTRING::from(format!("{index}   {}", crate::prefs::label(title)));
    }
    windows::core::HSTRING::from(if name == value {
        name
    } else {
        crate::prefs::label(name)
    })
}
pub(super) fn combo(parent: HWND, f: &Field) -> Result<HWND> {
    let h = create(parent, 'c', "")?;
    // SAFETY: standard CBS_DROPDOWNLIST copies each string on this thread.
    unsafe {
        let mut selected = None;
        for (i, (name, v)) in f.choices.iter().enumerate() {
            let label = choice_text(f, name, v);
            let idx = SendMessageW(h, CB_ADDSTRING, None, Some(LPARAM(label.as_ptr() as isize))).0;
            if idx != i as isize {
                return Err(Error::new(E_FAIL, "Invalid list"));
            }
            if *v == f.value {
                selected = Some(i)
            }
        }
        if let Some(selected) = selected {
            SendMessageW(h, CB_SETCURSEL, Some(WPARAM(selected)), None);
        }
    }
    Ok(h)
}
pub(super) fn choice(h: HWND, f: &Field) -> Option<String> {
    // SAFETY: CB_GETCURSEL returns an index or CB_ERR, never a pointer.
    let i = unsafe { SendMessageW(h, CB_GETCURSEL, None, None).0 };
    f.choices
        .get(usize::try_from(i).ok()?)
        .map(|(_, v)| v.clone())
}
pub(super) fn place(h: HWND, font: HFONT, px: f32, area: [f32; 4]) {
    let [x, y, w, height] = area.map(|v| (v * px).round() as i32);
    // SAFETY: window and font belong to this thread and remain alive until
    // layout replaces the font or the owner destroys all its children.
    unsafe {
        SendMessageW(
            h,
            WM_SETFONT,
            Some(WPARAM(font.0 as usize)),
            Some(LPARAM(1)),
        );
        let _ = MoveWindow(h, x, y, w, height, true);
        if !IsWindowVisible(h).as_bool() {
            let _ = ShowWindow(h, SW_SHOWNA);
        }
    }
}
