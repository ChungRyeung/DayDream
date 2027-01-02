//! Keep composition with the system EDIT. Do not read or reinsert the IME's
//! result text. An Enter that confirms a composition must not also submit.
use std::cell::Cell;
use windows::{
    Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        UI::{
            Input::{
                Ime::*,
                KeyboardAndMouse::{GetKeyState, VK_RETURN},
            },
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::*,
        },
    },
    core::Result,
};

const ID: usize = 2;
const ACTIVE: usize = 1;
const CONFIRM: usize = 2;
// One EDIT per UI thread. Legacy comctl32 exposes SetWindowSubclass but
// not GetWindowSubclass. Keep two bits here instead of querying the DLL.
thread_local! {static EDIT: Cell<Option<(HWND, usize)>> = const { Cell::new(None) };}

pub(crate) fn attach(edit: HWND) -> Result<()> {
    track_edit(edit, false)
}

pub(crate) fn track_edit(edit: HWND, terminal: bool) -> Result<()> {
    // SAFETY: this is our own EDIT on its owner thread.
    unsafe { SetWindowSubclass(edit, Some(track), ID, usize::from(terminal)).ok()? };
    EDIT.set(Some((edit, 0)));
    Ok(())
}

unsafe extern "system" fn track(
    edit: HWND,
    msg: u32,
    w: WPARAM,
    l: LPARAM,
    id: usize,
    terminal: usize,
) -> LRESULT {
    // SAFETY: use only this child and preserve default IME processing.
    unsafe {
        let state = EDIT.get().map_or(0, |(_, flags)| flags);
        let mut next = state;
        match msg {
            // Context menu and Shift+Insert bypass key shortcuts. The
            // one-line send form remains available for reviewed pastes.
            WM_PASTE if terminal != 0 => return LRESULT(0),
            WM_IME_STARTCOMPOSITION => next |= ACTIVE,
            WM_IME_COMPOSITION if (l.0 as u32 & GCS_COMPSTR.0) != 0 => next |= ACTIVE,
            WM_IME_ENDCOMPOSITION => {
                next &= !ACTIVE;
                if let Ok(parent) = GetParent(edit) {
                    let _ = PostMessageW(
                        Some(parent),
                        WM_APP + 52,
                        WPARAM(0),
                        LPARAM(edit.0 as isize),
                    );
                }
                if GetKeyState(i32::from(VK_RETURN.0)) < 0 {
                    next |= CONFIRM;
                }
            }
            WM_KEYDOWN if w.0 == usize::from(VK_RETURN.0) && state & ACTIVE != 0 => next |= CONFIRM,
            WM_KEYUP if w.0 == usize::from(VK_RETURN.0) => {
                next &= !CONFIRM;
                if let Ok(parent) = GetParent(edit) {
                    let _ = PostMessageW(
                        Some(parent),
                        WM_APP + 52,
                        WPARAM(0),
                        LPARAM(edit.0 as isize),
                    );
                }
            }
            WM_KILLFOCUS => next = 0,
            WM_NCDESTROY => {
                EDIT.set(None);
                let _ = RemoveWindowSubclass(edit, Some(track), id);
            }
            _ => {}
        }
        if next != state {
            EDIT.set(Some((edit, next)));
        }
        DefSubclassProc(edit, msg, w, l)
    }
}

pub(crate) fn composing(edit: HWND) -> bool {
    // SAFETY: query the same child, release its input context immediately.
    // The message flag covers zero-length preedit (e.g. candidate selection).
    unsafe {
        if EDIT.get() != Some((edit, 0)) {
            return true;
        }
        let context = ImmGetContext(edit);
        if context.is_invalid() {
            return false;
        }
        let active = ImmGetCompositionStringW(context, GCS_COMPSTR, None, 0) > 0;
        let _ = ImmReleaseContext(edit, context);
        active
    }
}

pub(crate) fn can_submit(edit: HWND, key_data: LPARAM) -> bool {
    key_data.0 & (1 << 30) == 0 && key_data.0 & 0xffff <= 1 && !composing(edit)
}
