//! Names for the built-in EDIT and LISTBOX providers. No custom UIA tree
//! or keyboard hook. A label never includes an editor's draft or CLI output.
use crate::model::Preview;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
        System::Com::{CLSCTX_INPROC_SERVER, CoCreateInstance},
        UI::{
            Accessibility::{
                AccessKey_Property_GUID, CLSID_AccPropServices, HelpText_Property_GUID,
                IAccPropServices, Name_Property_GUID, NotifyWinEvent, PROPID_ACC_DESCRIPTION,
                PROPID_ACC_KEYBOARDSHORTCUT, PROPID_ACC_NAME,
            },
            Controls::EM_SETCUEBANNER,
            HiDpi::GetDpiForWindow,
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::*,
        },
    },
    core::{GUID, PCWSTR, w},
};

pub(crate) const DPI_SMOKE: u32 = WM_APP + 0x169;

/// Exercise the suggested-rectangle path on this window without changing
/// display settings. Only wired into the dedicated --uia-smoke instance.
pub(crate) fn smoke_dpi(hwnd: HWND) -> bool {
    // SAFETY: all messages are synchronous and on the owning UI thread.
    // We construct every RECT locally. Never dereference a sender's LPARAM.
    unsafe {
        let dpi = GetDpiForWindow(hwnd);
        let mut original = RECT::default();
        if dpi == 0 || GetWindowRect(hwnd, &mut original).is_err() {
            return false;
        }
        let mut ok = true;
        for step in 1..=3 {
            let smaller = RECT {
                right: original.right - step * 20,
                bottom: original.bottom - step * 12,
                ..original
            };
            for requested in [smaller, original] {
                SendMessageW(
                    hwnd,
                    WM_DPICHANGED,
                    Some(WPARAM((dpi | (dpi << 16)) as usize)),
                    Some(LPARAM(std::ptr::from_ref(&requested) as isize)),
                );
                let mut actual = RECT::default();
                ok &= GetWindowRect(hwnd, &mut actual).is_ok() && actual == requested;
            }
        }
        ok && GetDpiForWindow(hwnd) == dpi
    }
}

const LABELS: [GUID; 6] = [
    PROPID_ACC_NAME,
    PROPID_ACC_DESCRIPTION,
    PROPID_ACC_KEYBOARDSHORTCUT,
    Name_Property_GUID,
    HelpText_Property_GUID,
    AccessKey_Property_GUID,
];

fn services() -> Option<IAccPropServices> {
    // SAFETY: invoked only on the shell's initialized COM apartment. If
    // unavailable, the standard controls and cue banner remain usable.
    unsafe { CoCreateInstance(&CLSID_AccPropServices, None, CLSCTX_INPROC_SERVER).ok() }
}

unsafe extern "system" fn cleanup(
    hwnd: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    _: usize,
) -> LRESULT {
    // SAFETY: the control owns this subclass until WM_NCDESTROY. Remove
    // annotations before Windows can reuse the underlying handle.
    unsafe {
        if msg == WM_NCDESTROY {
            let _ = RemoveWindowSubclass(hwnd, Some(cleanup), id);
            if let Some(api) = services() {
                let _ = api.ClearHwndProps(hwnd, OBJID_CLIENT.0 as u32, 0, &LABELS);
            }
        }
        DefSubclassProc(hwnd, msg, w, l)
    }
}

fn label(hwnd: HWND, name: &str, help: &str, key: &str) {
    // SAFETY: HWND is a child on the current thread. Each string is copied
    // synchronously and the property annotations have a destruction callback.
    unsafe {
        if let Some(api) = services()
            && SetWindowSubclass(hwnd, Some(cleanup), 1, 0).as_bool()
        {
            for (i, value) in [name, help, key].iter().enumerate() {
                let buf: Vec<_> = value.encode_utf16().chain([0]).collect();
                for property in [LABELS[i], LABELS[i + 3]] {
                    let _ = api.SetHwndPropStr(
                        hwnd,
                        OBJID_CLIENT.0 as u32,
                        0,
                        property,
                        PCWSTR(buf.as_ptr()),
                    );
                }
            }
        }
        NotifyWinEvent(EVENT_OBJECT_NAMECHANGE, hwnd, OBJID_CLIENT.0, 0);
    }
}

pub(crate) fn label_editor(edit: HWND, m: &Preview) {
    if m.live.is_some() || std::env::args_os().any(|a| a == "--observe" || a == "--observe-check") {
        return;
    }
    let name = format!(
        "{} · {}",
        m.tr("모의 입력", "Local echo"),
        m.label(m.selected)
    );
    let hint = m.tr(
        "Enter 로컬 표시 · Esc 복귀 · 외부 전송 없음",
        "Enter for local echo, Esc to return. No dispatch.",
    );
    let buf: Vec<_> = name.encode_utf16().chain([0]).collect();
    companion(edit, 1610, &buf);
    // SAFETY: EM_SETCUEBANNER copies the UTF-16 label, never the EDIT value.
    unsafe {
        SendMessageW(
            edit,
            EM_SETCUEBANNER,
            None,
            Some(LPARAM(buf.as_ptr() as isize)),
        );
    }
    label(edit, &name, hint, "Tab");
}

// Each native proxy derives its Name from the preceding STATIC sibling.
// The shell paints its headings, so these labels need no separate tab stops.
fn companion(control: HWND, id: i32, buf: &[u16]) {
    if buf.last() != Some(&0) {
        return;
    }
    // SAFETY: both child controls belong to our UI thread. The parent owns
    // the companion and Windows copies title strings synchronously.
    unsafe {
        if let Ok(parent) = GetParent(control) {
            if let Ok(companion) = GetDlgItem(Some(parent), id) {
                let _ = SetWindowTextW(companion, PCWSTR(buf.as_ptr()));
            } else if let Ok(companion) = CreateWindowExW(
                WINDOW_EX_STYLE::default(),
                w!("STATIC"),
                PCWSTR(buf.as_ptr()),
                WS_CHILD | WS_VISIBLE,
                0,
                0,
                0,
                0,
                Some(parent),
                Some(HMENU(id as usize as *mut _)),
                None,
                None,
            ) {
                let prev = GetWindow(control, GW_HWNDPREV).ok();
                let _ = SetWindowPos(
                    companion,
                    prev,
                    0,
                    0,
                    0,
                    0,
                    SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
                );
            }
        }
    }
}

pub(crate) fn label_list(list: HWND, m: &Preview) {
    let name = m.tr("워크플로우 노드 목록", "Workflow nodes");
    let buf: Vec<_> = name.encode_utf16().chain([0]).collect();
    companion(list, 1611, &buf);
    // SAFETY: list title and list item strings are distinct native values.
    unsafe {
        let _ = SetWindowTextW(list, PCWSTR(buf.as_ptr()));
    }
    let help = m.tr(
        "위아래로 이동 · Enter 선택 · Esc 취소",
        "Arrows to navigate, Enter to select, Esc to cancel.",
    );
    label(list, name, help, "F8");
    // SAFETY: the standard LISTBOX has finished rebuilding its child items.
    unsafe { NotifyWinEvent(EVENT_OBJECT_REORDER, list, OBJID_CLIENT.0, 0) }
}

pub(crate) fn selection(list: HWND, index: usize) {
    // SAFETY: MSAA child IDs for standard list boxes start at one.
    if let Ok(child) = i32::try_from(index.saturating_add(1)) {
        unsafe { NotifyWinEvent(EVENT_OBJECT_SELECTION, list, OBJID_CLIENT.0, child) }
    }
}
