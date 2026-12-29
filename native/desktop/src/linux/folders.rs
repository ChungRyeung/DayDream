//! Filesystem browser for local workspaces. Values are not committed to the
//! controller until the user submits the existing project form.
use super::{controls, egui, skin, tr};
use std::{
    fs,
    path::{Path, PathBuf},
};

pub(super) struct Browser {
    index: usize,
    path: PathBuf,
    entries: Vec<PathBuf>,
    notice: &'static str,
}
impl Browser {
    pub fn open(index: usize, current: &str) -> Self {
        let mut view = Self {
            index,
            path: PathBuf::new(),
            entries: vec![],
            notice: "",
        };
        let root = if current.is_empty() {
            std::env::var_os("HOME")
                .map(PathBuf::from)
                .unwrap_or_else(|| "/".into())
        } else {
            PathBuf::from(current)
        };
        view.visit(&root);
        if view.path.as_os_str().is_empty() {
            view.visit(Path::new("/"));
        }
        view
    }
    fn visit(&mut self, p: &Path) {
        self.notice = tr(
            "읽을 수 없는 경로입니다.",
            "This directory cannot be opened.",
        );
        if !p.is_absolute()
            || p.components()
                .any(|c| matches!(c, std::path::Component::ParentDir))
            || !p
                .ancestors()
                .all(|a| fs::symlink_metadata(a).is_ok_and(|m| m.is_dir()))
        {
            return;
        }
        let Ok(list) = p.read_dir() else { return };
        self.path = p.to_owned();
        self.notice = "";
        self.entries.clear();
        for (i, item) in list.flatten().enumerate() {
            if i >= 4096 || self.entries.len() >= 512 {
                self.notice = tr(
                    "목록 일부만 표시합니다. 경로 직접 입력도 가능합니다.",
                    "List truncated. You can also type the path.",
                );
                break;
            }
            if item.file_type().is_ok_and(|t| t.is_dir())
                && item
                    .file_name()
                    .to_str()
                    .is_some_and(|s| !s.starts_with('.') && !s.chars().any(char::is_control))
            {
                self.entries.push(item.path())
            }
        }
        self.entries.sort();
    }
    pub fn show(&mut self, ctx: &egui::Context, values: &mut [String]) -> bool {
        let mut done = false;
        let mut next = None;
        let dialog = controls::modal(ctx, "folder-browser").show(ctx, |ui| {
            ui.set_width(580.);
            ui.heading(tr("작업 폴더 찾기", "Choose workspace"));
            ui.separator();
            skin::card(ui, 10).fill(skin::web(ui).field).show(ui, |ui| {
                ui.set_min_width(ui.available_width());
                ui.add(
                    egui::Label::new(
                        egui::RichText::new(self.path.display().to_string()).monospace(),
                    )
                    .wrap(),
                );
            });
            ui.horizontal(|ui| {
                if ui.button(tr("위로", "Up")).clicked() {
                    next = self.path.parent().map(Path::to_owned)
                }
                if ui.button(tr("홈", "Home")).clicked() {
                    next = std::env::var_os("HOME").map(PathBuf::from)
                }
            });
            if !self.notice.is_empty() {
                ui.label(self.notice);
            }
            egui::ScrollArea::vertical()
                .id_salt(&self.path)
                .max_height((ctx.screen_rect().height() * 0.44).clamp(110., 360.))
                .show(ui, |ui| {
                    for p in &self.entries {
                        if let Some(name) = p.file_name().and_then(|s| s.to_str())
                            && ui
                                .add(
                                    egui::Button::new(format!("▸  {name}"))
                                        .truncate()
                                        .min_size(egui::vec2(ui.available_width(), 34.)),
                                )
                                .on_hover_text(name)
                                .clicked()
                        {
                            next = Some(p.clone());
                        }
                    }
                });
            ui.separator();
            ui.horizontal(|ui| {
                if ui.button(tr("취소", "Cancel")).clicked() {
                    done = true;
                }
                if ui
                    .add_enabled(
                        self.path.parent().is_some(),
                        egui::Button::new(tr("이 폴더 선택", "Use this folder")),
                    )
                    .clicked()
                    && let Some(v) = values.get_mut(self.index)
                    && let Some(d) = self.path.to_str()
                {
                    *v = d.into();
                    done = true
                }
            });
        });
        if let Some(p) = next {
            self.visit(&p)
        }
        done || dialog.should_close()
    }
}
