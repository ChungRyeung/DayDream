//! An alternative to spatial hit testing. Standard Win32 LISTBOX items
//! expose selection and names via Windows' built-in accessibility bridge.
use crate::{access, model::Preview};
use windows::{
    Win32::{
        Foundation::{HINSTANCE, HWND, LPARAM, WPARAM},
        UI::{Input::KeyboardAndMouse::SetFocus, WindowsAndMessaging::*},
    },
    core::{Result, w},
};

pub(crate) struct Outline {
    pub control: HWND,
    pub open: bool,
}
impl Outline {
    pub fn new(parent: HWND, instance: HINSTANCE) -> Result<Self> {
        // SAFETY: the parent owns child lifetime and both are on the UI thread.
        let control = unsafe {
            CreateWindowExW(
                WS_EX_CLIENTEDGE,
                w!("LISTBOX"),
                w!("DayDream · 노드 목록 / Nodes"),
                WS_CHILD
                    | WS_VSCROLL
                    | WS_TABSTOP
                    | WINDOW_STYLE((LBS_NOTIFY | LBS_NOINTEGRALHEIGHT | LBS_HASSTRINGS) as u32),
                0,
                0,
                1,
                1,
                Some(parent),
                None,
                Some(instance),
                None,
            )?
        };
        Ok(Self {
            control,
            open: false,
        })
    }
    pub fn show(&mut self, m: &Preview, focus: bool) {
        self.populate(m, focus, m.outline_index());
    }
    pub fn refresh(&mut self, m: &Preview, previous: usize, labels_changed: bool) {
        if !self.open {
            return;
        }
        // A pending keyboard choice belongs to the person navigating the list.
        // Node order is immutable for the entire lifetime of the viewer.
        // SAFETY: owner thread, same live LISTBOX, no pointers passed.
        let cursor = unsafe { SendMessageW(self.control, LB_GETCURSEL, None, None).0 };
        let pending = usize::try_from(cursor)
            .ok()
            .filter(|&i| i < m.item_count() && i != previous);
        if labels_changed {
            self.populate(m, false, pending.unwrap_or_else(|| m.outline_index()));
        } else if pending.is_none() && previous != m.outline_index() {
            // SAFETY: as above, setting the selection does not emit a user click.
            unsafe {
                SendMessageW(
                    self.control,
                    LB_SETCURSEL,
                    Some(WPARAM(m.outline_index())),
                    None,
                );
            }
            self.selection_changed();
        }
    }
    fn populate(&mut self, m: &Preview, focus: bool, selected: usize) {
        // SAFETY: non-owner-drawn LISTBOX copies strings before returning.
        // Every pointer remains valid until SendMessageW returns.
        unsafe {
            SendMessageW(self.control, LB_RESETCONTENT, None, None);
            let count = m.item_count();
            for i in 0..count {
                let (_, label) = m.accessible_item(i);
                let text: Vec<u16> = label.encode_utf16().chain([0]).collect();
                let added = SendMessageW(
                    self.control,
                    LB_ADDSTRING,
                    None,
                    Some(LPARAM(text.as_ptr() as isize)),
                )
                .0;
                if usize::try_from(added).ok() != Some(i) {
                    SendMessageW(self.control, LB_RESETCONTENT, None, None);
                    self.open = false;
                    let _ = ShowWindow(self.control, SW_HIDE);
                    return;
                }
            }
            if selected < count {
                SendMessageW(self.control, LB_SETCURSEL, Some(WPARAM(selected)), None);
            }
            self.open = true;
            let _ = ShowWindow(self.control, SW_SHOWNA);
            access::label_list(self.control, m);
            self.selection_changed();
            if focus {
                let _ = SetFocus(Some(self.control));
            }
        }
    }
    pub fn selection_changed(&self) {
        if self.open {
            // SAFETY: LB_GETCURSEL returns the current index or LB_ERR.
            let index = unsafe { SendMessageW(self.control, LB_GETCURSEL, None, None).0 };
            if let Ok(index) = usize::try_from(index) {
                access::selection(self.control, index);
            }
        }
    }
    pub fn close(&mut self, m: &Preview) -> Option<usize> {
        if !self.open {
            return None;
        }
        self.open = false;
        // SAFETY: LB_GETCURSEL returns an index or LB_ERR, never a pointer.
        let index = unsafe {
            let index = SendMessageW(self.control, LB_GETCURSEL, None, None).0;
            let _ = ShowWindow(self.control, SW_HIDE);
            usize::try_from(index).ok()?
        };
        let total = m.item_count();
        (index < total).then(|| m.accessible_item(index).0)
    }
}
