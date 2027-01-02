//! Window management only. CLI calls retain the caller's terminal and pipes.
use std::sync::atomic::{AtomicBool, Ordering};
use windows::{
    Win32::{
        System::Console::{GetConsoleProcessList, GetConsoleWindow},
        UI::WindowsAndMessaging::{
            IDYES, MB_DEFBUTTON2, MB_ICONERROR, MB_ICONQUESTION, MB_YESNO, MessageBoxW, SW_HIDE,
            ShowWindow,
        },
    },
    core::{PCWSTR, w},
};
static INTERACTIVE: AtomicBool = AtomicBool::new(false);
/// A redirected CLI must reach EOF when the client exits even if the
/// background service remains alive. Child processes get their own pipes.
#[cfg(feature = "native-service")]
pub fn isolate_stdio() {
    use windows::Win32::{
        Foundation::{HANDLE_FLAG_INHERIT, HANDLE_FLAGS, SetHandleInformation},
        System::Console::{GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE},
    };
    for id in [STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, STD_ERROR_HANDLE] {
        // SAFETY: only change the inherit flag of this process' own handle.
        // The borrowed standard handles stay valid and are never closed here.
        unsafe {
            if let Ok(h) = GetStdHandle(id) {
                let _ = SetHandleInformation(h, HANDLE_FLAG_INHERIT.0, HANDLE_FLAGS(0));
            }
        }
    }
}
pub fn board() {
    INTERACTIVE.store(true, Ordering::Relaxed);
    let mut ids = [0; 2];
    // SAFETY: the API receives a writable slice. Only hide the launcher’s
    // own automatically allocated console, never a shared parent terminal.
    unsafe {
        if GetConsoleProcessList(&mut ids) == 1 && ids[0] == std::process::id() {
            let hwnd = GetConsoleWindow();
            if !hwnd.is_invalid() {
                let _ = ShowWindow(hwnd, SW_HIDE);
            }
        }
    }
}
pub fn consent() -> bool {
    if !INTERACTIVE.load(Ordering::Relaxed) {
        return false;
    }
    // SAFETY: static, terminated wide strings live throughout the modal call.
    unsafe {
        MessageBoxW(
            None,
            w!(
                "기존 DayDream 데이터를 백업하고 소유권과 승인 기록을 확인한 후 현재 위치에서 전환할까요?\n활성화 후에는 이전 백업으로 덮어쓰지 마세요. 기존 예약과 원격 연결은 자동으로 재개되지 않습니다.\n\nBack up and activate the existing profile in place? Keep the new receipts after activation."
            ),
            w!("DayDream · 프로필 전환"),
            MB_YESNO | MB_ICONQUESTION | MB_DEFBUTTON2,
        ) == IDYES
    }
}
pub fn show_error(reason: &str) {
    if INTERACTIVE.load(Ordering::Relaxed) {
        let message=format!("DayDream · {reason}\n실행을 중지했습니다. DayDream.exe doctor 및 migrate inspect로 상태를 확인하세요.\nRun DayDream.exe doctor and migrate inspect before retrying.\0").encode_utf16().collect::<Vec<_>>();
        // SAFETY: message stays allocated and terminated until return.
        unsafe {
            MessageBoxW(None, PCWSTR(message.as_ptr()), w!("DayDream"), MB_ICONERROR);
        }
    }
}
