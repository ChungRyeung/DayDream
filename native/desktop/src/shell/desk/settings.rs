//! Keep the live composer intact when switching the chrome language.
use super::*;
use crate::prefs;
impl Desk {
    pub(in crate::shell) fn refresh_labels(&self) {
        set(self.title, prefs::label(&self.form.title));
        if self.form.title == "로컬 작업실" && !self.form.text.contains("실행 연결됨") {
            let text = if prefs::english() {
                self.form.text.replace(
                    "노드를 더블 클릭해 편집 · Shift로 다중 선택",
                    "Double-click to edit · Shift to select",
                )
            } else {
                self.form.text.replace(
                    "Double-click to edit · Shift to select",
                    "노드를 더블 클릭해 편집 · Shift로 다중 선택",
                )
            };
            set(self.body, &text);
        }
        for (row, f) in self.rows.iter().zip(&self.form.fields) {
            set(row.label, prefs::label(&f.label));
            if f.kind != 'c' {
                continue;
            }
            // SAFETY: only update owned drop-down lists. Never replace an edit
            // control or write the translated string into a submitted value.
            unsafe {
                let i = SendMessageW(row.input, CB_GETCURSEL, None, None);
                SendMessageW(row.input, CB_RESETCONTENT, None, None);
                for (name, value) in &f.choices {
                    let label = controls::choice_text(f, name, value);
                    let result = SendMessageW(
                        row.input,
                        CB_ADDSTRING,
                        None,
                        Some(LPARAM(label.as_ptr() as isize)),
                    );
                    if result.0 < 0 {
                        SendMessageW(row.input, CB_RESETCONTENT, None, None);
                        break;
                    }
                }
                if i.0 >= 0 {
                    SendMessageW(row.input, CB_SETCURSEL, Some(WPARAM(i.0 as usize)), None);
                }
            }
        }
    }
}
pub(super) fn menu(hwnd: HWND, button: HWND) -> Option<Intent> {
    let revision = with_window(|app| app.desk.as_ref().map(|d| d.form.revision))??;
    let en = prefs::english();
    let entries = [
        (1, if en { "한국어로 전환" } else { "English" }),
        (
            2,
            match (en, prefs::light()) {
                (true, true) => "Dark theme",
                (true, false) => "Light theme",
                (false, true) => "어두운 테마",
                (false, false) => "밝은 테마",
            },
        ),
        (
            21,
            if en {
                "Open selected participant"
            } else {
                "선택한 노드의 참여 CLI 열기"
            },
        ),
        (
            14,
            if en {
                "Reports and devices"
            } else {
                "현황 및 기기 관리"
            },
        ),
        (
            22,
            if en {
                "Version and updates…"
            } else {
                "버전 및 업데이트…"
            },
        ),
    ];
    // SAFETY: do not hold an app borrow during the modal message loop.
    // The temporary menu owns each copied string and is always destroyed.
    let cmd = unsafe {
        let mut bounds = RECT::default();
        GetWindowRect(button, &mut bounds).ok()?;
        let menu = CreatePopupMenu().ok()?;
        for (id, text) in entries {
            let label = windows::core::HSTRING::from(text);
            if AppendMenuW(menu, MF_STRING, id, &label).is_err() {
                let _ = DestroyMenu(menu);
                return None;
            }
        }
        let picked = TrackPopupMenu(
            menu,
            TPM_RETURNCMD | TPM_RIGHTALIGN | TPM_NONOTIFY,
            bounds.right,
            bounds.bottom,
            None,
            hwnd,
            None,
        )
        .0;
        let _ = DestroyMenu(menu);
        picked
    };
    match cmd {
        1 => {
            prefs::set_english(!en);
            with_window(|a| a.refresh_language(hwnd));
            None
        }
        2 => Some(Intent::Palette),
        14 | 21 | 22 => Some(Intent::Action(
            revision,
            String::new(),
            format!("ACT\t{revision}\tn{cmd}"),
        )),
        _ => None,
    }
}
