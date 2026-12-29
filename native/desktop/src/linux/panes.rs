//! The service owns the PTY. Selection never launches a CLI or sends data.
use super::{App, Board, Mirror, RichText, ScrollArea, Ui, egui, tr};
use egui::{Color32, Event, Key, Vec2};
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct Layout {
    graph: Board,
    solo: bool,
    vertical: bool,
    pub(super) tree: bool,
    filter: String,
    folded: HashSet<String>,
    pinned: HashSet<String>,
    font: f32,
    graph_only: bool,
    pub(super) detached: bool,
}
impl Layout {
    pub(super) fn reset(&mut self) {
        *self = Self {
            font: 13.,
            ..Self::default()
        }
    }
    pub(super) fn toolbar(&mut self, ui: &mut Ui) {
        ui.horizontal_wrapped(|ui| {
            ui.toggle_value(&mut self.tree, tr("팀 트리  F9", "Team tree  F9"));
            ui.toggle_value(&mut self.solo, tr("선택 확대", "Selected"));
            ui.toggle_value(&mut self.vertical, tr("세로 배치", "Stack"));
            ui.toggle_value(&mut self.graph_only, tr("그래프만", "Graph only"));
            ui.toggle_value(&mut self.detached, tr("CLI 창  F11", "TTY window  F11"));
            if ui.button(tr("그래프 맞춤", "Fit graph")).clicked() {
                self.graph = Board::default()
            }
            ui.add(egui::Slider::new(&mut self.font, 9.0..=22.0).text(tr("글꼴", "Font")));
        });
    }
    pub fn window(&mut self, ctx: &egui::Context, mirror: &Mirror, selected: usize) {
        let pane = mirror
            .slots()
            .find(|&s| mirror.node(s) == Some(selected))
            .and_then(|s| mirror.pane(s));
        let title = mirror
            .graph()
            .nodes
            .get(selected)
            .map(|n| n.name.as_str())
            .unwrap_or("");
        ctx.show_viewport_immediate(
            egui::ViewportId::from_hash_of("tty"),
            egui::ViewportBuilder::default()
                .with_title(format!("DayDream · {title}"))
                .with_inner_size([820., 510.]),
            |cx, _| {
                if cx.input(|i| i.viewport().close_requested() || i.key_pressed(Key::F11)) {
                    self.detached = false;
                }
                egui::CentralPanel::default().show(cx, |ui| {
                    ui.heading(title);
                    ui.small(tr(
                        "실시간 보기 · 직접 입력은 작업실에서 연결하세요.",
                        "Live view · connect the keyboard in the main window.",
                    ));
                    if let Some(pane) = pane {
                        ScrollArea::both().stick_to_bottom(true).show(ui, |ui| {
                            ui.add(
                                egui::Label::new(
                                    RichText::new(pane.terminal().lines().join("\n"))
                                        .monospace()
                                        .size(self.font),
                                )
                                .extend(),
                            );
                        });
                    }
                });
            },
        );
    }
    fn tree_view(&mut self, ui: &mut Ui, mirror: &Mirror, selected: usize) -> Option<usize> {
        let graph = mirror.graph();
        let mut choice = None;
        ui.add(
            egui::TextEdit::singleline(&mut self.filter)
                .hint_text(tr("역할 · 공급자 · 상태", "Role · provider · state")),
        );
        let filter = self.filter.to_lowercase();
        let map = graph
            .nodes
            .iter()
            .map(|n| (n.id.as_str(), n))
            .collect::<std::collections::HashMap<_, _>>();
        ScrollArea::vertical().id_salt("swarm").show(ui, |ui| {
            for (index, n) in graph.nodes.iter().enumerate() {
                let text = format!("{}  ·  {}  {}", n.name, n.provider, n.state);
                if !text.to_lowercase().contains(&filter) {
                    continue;
                }
                let mut depth = 0;
                let mut parent = &n.parent;
                let mut visible = true;
                while let Some(p) = map.get(parent.as_str()) {
                    if self.folded.contains(parent) && filter.is_empty() {
                        visible = false;
                        break;
                    }
                    depth += 1;
                    parent = &p.parent;
                    if depth >= 10 {
                        break;
                    }
                }
                if !visible {
                    continue;
                }
                ui.horizontal(|ui| {
                    ui.add_space(14. * depth as f32);
                    if graph.nodes.iter().any(|other| other.parent == n.id) {
                        if ui
                            .small_button(if self.folded.contains(&n.id) {
                                "▸"
                            } else {
                                "▾"
                            })
                            .clicked()
                            && !self.folded.remove(&n.id)
                        {
                            self.folded.insert(n.id.clone());
                        }
                    } else {
                        ui.label("·");
                    }
                    if ui.selectable_label(selected == index, text).clicked() {
                        choice = Some(index)
                    }
                });
            }
        });
        choice
    }
    pub(super) fn draw(&mut self, ui: &mut Ui, mirror: &Mirror, selected: usize) -> Option<usize> {
        let mut pick = None;
        let mut slots = mirror
            .slots()
            .filter_map(|s| mirror.node(s).map(|n| (s, n)))
            .collect::<Vec<_>>();
        let nodes = &mirror.graph().nodes;
        if self.solo {
            slots.retain(|&(_, n)| n == selected)
        }
        slots.sort_by_key(|&(_, n)| !self.pinned.contains(&nodes[n].id));
        let no_panes = self.graph_only || slots.is_empty();
        let side = if no_panes {
            ui.available_width()
        } else {
            (ui.available_width() * 0.38).min(570.)
        };
        let height = ui.available_height();
        ui.horizontal_top(|ui| {
            ui.allocate_ui_with_layout(
                Vec2::new(side, height),
                egui::Layout::top_down(egui::Align::Min),
                |ui| {
                    ui.set_max_width(side);
                    if self.tree {
                        pick = self.tree_view(ui, mirror, selected);
                    } else {
                        self.graph.snapshot(mirror.graph(), selected);
                        pick = self.graph.draw(ui).and_then(|s| s.parse().ok());
                    }
                },
            );
            if no_panes {
                return;
            }
            let cols = if self.vertical || slots.len() == 1 {
                1
            } else {
                2
            };
            let rows = slots.len().div_ceil(cols);
            let size = Vec2::new(
                ((ui.available_width() - 10.) / cols as f32).max(110.),
                ((height - 8. * rows as f32) / rows as f32).max(80.),
            );
            ui.vertical(|ui| {
                for slots in slots.chunks(cols) {
                    ui.horizontal(|ui| {
                        for &(slot, node) in slots {
                            let Some(pane) = mirror.pane(slot) else {
                                continue;
                            };
                            let n = &nodes[node];
                            let live = node == selected;
                            ui.allocate_ui_with_layout(
                                size,
                                egui::Layout::top_down(egui::Align::Min),
                                |ui| {
                                    let rect = ui.max_rect();
                                    ui.set_clip_rect(rect.intersect(ui.clip_rect()));
                                    ui.painter().rect(
                                        rect,
                                        6.,
                                        Color32::from_rgb(16, 18, 23),
                                        egui::Stroke::new(
                                            1.0_f32,
                                            if live {
                                                Color32::from_rgb(106, 214, 180)
                                            } else {
                                                Color32::from_gray(80)
                                            },
                                        ),
                                        egui::StrokeKind::Inside,
                                    );
                                    let r = ui.interact(
                                        rect,
                                        ui.id().with(("pick", slot)),
                                        egui::Sense::click(),
                                    );
                                    if r.clicked() && !live {
                                        pick = Some(node)
                                    }
                                    ui.add_space(3.);
                                    ui.horizontal(|ui| {
                                        ui.add_space(5.);
                                        ui.visuals_mut().override_text_color =
                                            Some(Color32::LIGHT_GRAY);
                                        let mut pin = self.pinned.contains(&n.id);
                                        if ui.toggle_value(&mut pin, tr("고정", "Pin")).clicked()
                                        {
                                            if pin {
                                                self.pinned.insert(n.id.clone());
                                            } else {
                                                self.pinned.remove(&n.id);
                                            }
                                        }
                                        let title = RichText::new(format!(
                                            "{} · {}  {}",
                                            n.name, n.provider, n.state
                                        ))
                                        .color(if live {
                                            Color32::LIGHT_GREEN
                                        } else {
                                            Color32::LIGHT_GRAY
                                        });
                                        if ui.selectable_label(live, title).clicked() {
                                            pick = Some(node)
                                        }
                                    });
                                    ScrollArea::both()
                                        .id_salt(("pane", slot, &n.id, &n.attempt))
                                        .stick_to_bottom(true)
                                        .auto_shrink([false; 2])
                                        .show(ui, |ui| {
                                            let text = pane.terminal().lines().join("\n");
                                            if ui
                                                .add(
                                                    egui::Label::new(
                                                        RichText::new(text)
                                                            .monospace()
                                                            .size(self.font)
                                                            .color(Color32::from_gray(229)),
                                                    )
                                                    .extend()
                                                    .sense(egui::Sense::click()),
                                                )
                                                .clicked()
                                                && !live
                                            {
                                                pick = Some(node)
                                            }
                                        });
                                },
                            );
                        }
                    });
                }
            });
        });
        pick
    }
}
fn key(k: Key, ctrl: bool) -> Option<String> {
    if ctrl {
        let name = k.name().as_bytes();
        if name.len() == 1 && name[0].is_ascii_alphabetic() {
            return Some(char::from(name[0].to_ascii_uppercase() - b'@').to_string());
        }
    }
    Some(
        match k {
            Key::Enter => "\r",
            Key::Backspace => "\x7f",
            Key::Tab => "\t",
            Key::ArrowLeft => "\x1b[D",
            Key::ArrowRight => "\x1b[C",
            Key::ArrowUp => "\x1b[A",
            Key::ArrowDown => "\x1b[B",
            Key::Delete => "\x1b[3~",
            Key::Home => "\x1b[H",
            Key::End => "\x1b[F",
            _ => return None,
        }
        .into(),
    )
}
impl App {
    pub(super) fn keys(&mut self, ctx: &egui::Context) {
        if !self.live
            || !self.form.fields.iter().any(|f| f.kind == 't')
            || ctx.input(|i| !i.focused || i.pointer.any_pressed() || i.key_pressed(Key::Escape))
        {
            self.terminal_focus = false;
            return;
        }
        let mut data = String::new();
        let mut copy = false;
        for e in ctx.input(|i| i.events.clone()) {
            match e {
                Event::Text(t) => data.push_str(&t),
                Event::Paste(t) if !t.chars().any(char::is_control) => data.push_str(&t),
                Event::Paste(_) => {
                    self.error = tr(
                        "여러 줄 붙여넣기는 작업 내용에서 검토해 주세요.",
                        "Review multi-line input before sending.",
                    )
                    .into()
                }
                Event::Key {
                    key: k,
                    pressed: true,
                    modifiers,
                    ..
                } => {
                    if let Some(s) = key(k, modifiers.ctrl) {
                        data.push_str(&s)
                    }
                }
                Event::Copy => copy = true,
                _ => {}
            }
        }
        if copy && data.is_empty() {
            data.push('\x03')
        }
        if !data.is_empty()
            && !self
                .keyboard
                .key(self.form.revision, &data)
                .is_some_and(|frame| self.tx.try_send(frame).is_ok())
        {
            self.error = "Input not sent · 입력을 다시 확인하세요.".into();
            self.terminal_focus = false
        }
    }
}
