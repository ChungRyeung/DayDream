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
mod panel;
pub(super) fn menu(hwnd: HWND, _button: HWND) -> Option<Intent> {
    let (revision, contrast) =
        with_window(|app| Some((app.desk.as_ref()?.form.revision, app.view.contrast)))??;
    let options = panel::Options::load(contrast);
    match panel::open(hwnd, options)? {
        panel::Selection::Go(id) => {
            let (frame, prompt) = with_window(|app| {
                let d = app.desk.as_ref()?;
                (revision == d.form.revision && !d.waiting)
                    .then(|| d.nav_frame(id))
                    .flatten()
                    .map(|frame| (frame, d.discard_prompt()))
            })??;
            Some(Intent::Action(revision, prompt.into(), frame))
        }
        panel::Selection::Apply(chosen) => {
            if chosen.english != options.english {
                prefs::set_english(chosen.english)
            }
            if chosen.light != options.light || chosen.contrast != options.contrast {
                prefs::set_light(chosen.light && !chosen.contrast);
                if chosen.contrast {
                    prefs::save("theme", "contrast")
                }
            }
            let layout = chosen.preset().filter(|_| chosen.layout != options.layout);
            if let Some((split, mode)) = layout {
                save_layout(split, mode)
            }
            with_window(|app| {
                let Some(d) = &mut app.desk else { return };
                d.bright = chosen.light && !chosen.contrast;
                set(
                    d.theme,
                    if d.bright {
                        "어두운 배경"
                    } else {
                        "밝은 배경"
                    },
                );
                palette::select(d.bright);
                app.view.contrast = chosen.contrast;
                if let Some((split, mode)) = layout {
                    app.view.split = f32::from(split) / 100.;
                    if let Some(l) = &mut app.view.live {
                        l.set_tile_layout(mode);
                    }
                }
                app.refresh_language(hwnd);
            });
            None
        }
    }
}

/// Adjust only presentation preferences, including before a run is open.
/// Preserve the per-run pin and role fonts saved by the live toolbar.
fn save_layout(split: u8, mode: u8) {
    crate::layouts::resized(split, mode);
    let mut data = prefs::load("terminals")
        .and_then(|s| serde_json::from_str::<serde_json::Map<String, serde_json::Value>>(&s).ok())
        .unwrap_or_default();
    data.insert("layout".into(), mode.into());
    data.insert("split".into(), split.into());
    prefs::save("terminals", &serde_json::Value::Object(data).to_string());
}
