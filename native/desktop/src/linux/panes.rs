//! The service owns the PTY. Selection never launches a CLI or sends data.
use super::skin::{Palette, line_text, mix, rgb, web};
use super::{App, Board, Mirror, RichText, ScrollArea, Ui, egui, tr};
use egui::{Color32, Event, Key, Vec2};
use std::collections::HashSet;

#[derive(Default)]
pub(super) struct Layout {
    graph: Board,
    ratio: f32,
    solo: bool,
    vertical: bool,
    across: bool,
    pub(super) tree: bool,
    filter: String,
    folded: HashSet<String>,
    pinned: HashSet<String>,
    font: f32,
    graph_only: bool,
    pub(super) detached: bool,
}
impl Layout {
    pub(super) fn layout(&self) -> (u8, u8) {
        let split = if self.ratio <= 0. {
            48
        } else {
            (self.ratio * 100.).round() as u8
        };
        (
            split,
            if self.vertical {
                1
            } else if self.across {
                2
            } else {
                0
            },
        )
    }
    pub(super) fn configure(&mut self, split: u8, mode: u8) {
        self.ratio = f32::from(split) / 100.;
        self.vertical = mode == 1;
        self.across = mode == 2;
        self.solo = false;
        self.graph_only = false;
    }
    pub(super) fn reset(&mut self) {
        *self = Self {
            font: 13.,
            ..Self::default()
        };
        let (split, mode) = super::settings::layout();
        self.configure(split, mode);
        if let Some(l) = crate::layouts::active() {
            self.configure(l.split, l.mode);
        }
    }
    pub(super) fn toolbar(&mut self, ui: &mut Ui, independent: bool) {
        ui.horizontal_wrapped(|ui| {
            let c = web(ui);
            ui.label(
                RichText::new(if independent {
                    tr("독립 CLI", "Independent CLI")
                } else {
                    tr("참여 CLI", "Participating CLI")
                })
                .size(13.)
                .color(c.primary)
                .strong(),
            );
            ui.separator();
            ui.toggle_value(&mut self.tree, tr("스웜  F9", "Swarm  F9"));
            ui.toggle_value(&mut self.solo, tr("선택 확대", "Selected"));
            if ui
                .toggle_value(&mut self.vertical, tr("세로 배치", "Stack"))
                .changed()
            {
                self.across = false;
                let (ratio, mode) = self.layout();
                crate::layouts::resized(ratio, mode);
            }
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
        super::controls::input(
            ui,
            &mut self.filter,
            tr("역할 · 공급자 · 상태", "Role · provider · state"),
            false,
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
    fn strip(&self, ui: &mut Ui, mirror: &Mirror, selected: usize) -> Option<usize> {
        let c = web(ui);
        let mut pick = None;
        let nodes = &mirror.graph().nodes;
        let roles = nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| !n.provider.is_empty())
            .collect::<Vec<_>>();
        if roles.is_empty() {
            return None;
        }
        let parents = roles
            .iter()
            .enumerate()
            .map(|(j, (_, n))| (n.id.as_str(), j))
            .collect::<std::collections::HashMap<_, _>>();
        let two_rows = roles
            .iter()
            .any(|(_, n)| parents.contains_key(n.parent.as_str()));
        let height = if two_rows { 91. } else { 52. };
        egui::ScrollArea::horizontal()
            .id_salt("live-roles")
            .max_height(height + 3.)
            .auto_shrink([false, true])
            .show(ui, |ui| {
                let width = ui.available_width().max(49. * roles.len() as f32 + 54.);
                let (r, _) =
                    ui.allocate_exact_size(egui::vec2(width, height), egui::Sense::hover());
                let p = ui.painter_at(r);
                p.rect(
                    r,
                    9.,
                    c.panel,
                    egui::Stroke::new(1_f32, c.line),
                    egui::StrokeKind::Inside,
                );
                p.text(
                    r.left_center() + egui::vec2(8., 0.),
                    egui::Align2::LEFT_CENTER,
                    tr("스웜", "Team"),
                    egui::FontId::proportional(12.),
                    c.meta,
                );
                let centers = roles
                    .iter()
                    .enumerate()
                    .map(|(j, (_, n))| {
                        r.min
                            + egui::vec2(
                                69. + 49. * j as f32,
                                if parents.contains_key(n.parent.as_str()) {
                                    67.
                                } else {
                                    25.
                                },
                            )
                    })
                    .collect::<Vec<_>>();
                for (j, (_, n)) in roles.iter().enumerate() {
                    if let Some(&parent) = parents.get(n.parent.as_str()) {
                        let a = centers[parent];
                        let b = centers[j];
                        p.add(egui::Shape::line(
                            vec![
                                a,
                                egui::pos2(a.x, r.top() + 46.),
                                egui::pos2(b.x, r.top() + 46.),
                                b,
                            ],
                            egui::Stroke::new(1.4_f32, c.outline),
                        ));
                    }
                }
                for (j, &(idx, n)) in roles.iter().enumerate() {
                    let (label, hue) = match n.provider.as_str() {
                        "claude" | "anthropic-api" => ("Cl", rgb(0xf39972)),
                        "codex" | "openai-api" => ("Co", rgb(0xdcdee2)),
                        "gemini" | "gemini-api" => ("Ge", rgb(0x95baff)),
                        "ollama" => ("Ol", rgb(0x8cdcc7)),
                        "lmstudio" => ("LM", rgb(0xb99dea)),
                        _ => ("AI", rgb(0xc9bdee)),
                    };
                    let b = egui::Rect::from_center_size(centers[j], egui::Vec2::splat(31.));
                    if !ui.is_rect_visible(b) {
                        continue;
                    }
                    let response =
                        ui.interact(b, ui.id().with(("agent", &n.id)), egui::Sense::click());
                    if response.clicked() {
                        pick = Some(idx)
                    }
                    if idx == selected || response.hovered() {
                        p.rect_stroke(
                            b.expand(2.),
                            9.,
                            egui::Stroke::new(2_f32, c.primary),
                            egui::StrokeKind::Middle,
                        );
                    }
                    p.rect_filled(b, 8., hue);
                    p.text(
                        b.center(),
                        egui::Align2::CENTER_CENTER,
                        label,
                        egui::FontId::proportional(14.),
                        rgb(0x17181a),
                    );
                    p.circle(
                        b.right_bottom(),
                        5.,
                        phase_color(c, &n.state),
                        egui::Stroke::new(1.5_f32, c.panel),
                    );
                    response
                        .on_hover_cursor(egui::CursorIcon::PointingHand)
                        .on_hover_text(format!(
                            "{} · {} {}\n{}",
                            n.name, n.provider, n.model, n.state
                        ));
                }
            });
        pick
    }
    pub(super) fn draw(&mut self, ui: &mut Ui, mirror: &Mirror, selected: usize) -> Option<usize> {
        let mut pick = None;
        let mut slots = mirror
            .slots()
            .filter_map(|s| mirror.node(s).map(|n| (s, n)))
            .collect::<Vec<_>>();
        let nodes = &mirror.graph().nodes;
        if self.solo {
            slots.retain(|&(_, n)| n == selected);
        }
        slots.sort_by_key(|&(_, n)| !self.pinned.contains(&nodes[n].id));
        let no_panes = self.graph_only || slots.is_empty();
        let (bounds, _) = ui.allocate_exact_size(ui.available_size(), egui::Sense::hover());
        if !bounds.is_positive() {
            return None;
        }
        let c = web(ui);
        let with_panes = !no_panes && bounds.width() >= 320.;
        let split = if self.ratio <= 0. { 0.46 } else { self.ratio };
        let side = if with_panes {
            (bounds.width() * split).clamp(130., bounds.width() - 180.)
        } else {
            bounds.width()
        };
        let reverse = with_panes && crate::layouts::active().is_some_and(|l| l.reversed);
        let anchor = if reverse {
            egui::pos2(bounds.right() - side, bounds.top())
        } else {
            bounds.min
        };
        let left = egui::Rect::from_min_size(anchor, Vec2::new(side, bounds.height()));
        let mut canvas = region(ui, left, "live-canvas");
        canvas.spacing_mut().item_spacing.y = 4.;
        if self.tree {
            pick = self.tree_view(&mut canvas, mirror, selected);
        } else {
            if left.height() > 295. {
                pick = self.strip(&mut canvas, mirror, selected);
            }
            self.graph.snapshot(mirror.graph(), selected);
            if let Some(id) = self.graph.draw(&mut canvas).and_then(|s| s.parse().ok()) {
                pick = Some(id);
            }
        }
        if !with_panes {
            return pick;
        }
        let divider = egui::Rect::from_min_size(
            if reverse {
                left.left_top() - Vec2::new(9., 0.)
            } else {
                left.right_top()
            },
            Vec2::new(9., bounds.height()),
        );
        let drag = ui
            .interact(
                divider,
                ui.id().with("studio-divider"),
                egui::Sense::click_and_drag(),
            )
            .on_hover_cursor(egui::CursorIcon::ResizeHorizontal);
        if drag.dragged()
            && let Some(at) = drag.interact_pointer_pos()
        {
            self.ratio = ((if reverse {
                bounds.right() - at.x
            } else {
                at.x - bounds.left()
            }) / bounds.width())
            .clamp(0.30, 0.70);
        }
        if drag.double_clicked() {
            self.ratio = 0.48;
        }
        if drag.drag_stopped() || drag.double_clicked() {
            let (ratio, mode) = self.layout();
            crate::layouts::resized(ratio, mode);
        }
        ui.painter().rect_filled(
            divider,
            0.,
            if drag.hovered() || drag.dragged() {
                c.primary
            } else {
                c.line
            },
        );
        let right = if reverse {
            egui::Rect::from_min_max(bounds.min, divider.left_bottom())
        } else {
            egui::Rect::from_min_max(divider.right_top(), bounds.max)
        }
        .shrink(9.);
        let cols = if self.vertical || slots.len() == 1 || right.width() < 455. {
            1
        } else if self.across {
            slots.len().min((right.width() / 216.).floor() as usize)
        } else {
            2
        };
        let rows = slots.len().div_ceil(cols);
        let mut deck = region(ui, right, "terminal-deck");
        egui::ScrollArea::vertical()
            .id_salt("all-panes")
            .auto_shrink([false; 2])
            .show(&mut deck, |deck| {
                let w = (deck.available_width() + 10.) / cols as f32;
                let h = ((right.height() + 10.) / rows as f32).max(168.);
                let (body, _) = deck.allocate_exact_size(
                    egui::vec2(deck.available_width(), h * rows as f32 - 10.),
                    egui::Sense::hover(),
                );
                for (index, &(slot, node)) in slots.iter().enumerate() {
                    let Some(pane) = mirror.pane(slot) else {
                        continue;
                    };
                    let n = &nodes[node];
                    let live = node == selected;
                    let pos =
                        body.min + egui::vec2((index % cols) as f32 * w, (index / cols) as f32 * h);
                    let rect = egui::Rect::from_min_size(pos, Vec2::new(w - 10., h - 10.));
                    if !deck.is_rect_visible(rect) {
                        continue;
                    }
                    let p = deck.painter_at(rect);
                    let head = egui::Rect::from_min_size(pos, Vec2::new(rect.width(), 40.));
                    let foot = egui::Rect::from_min_size(
                        rect.left_bottom() - egui::vec2(0., 34.),
                        Vec2::new(rect.width(), 34.),
                    );
                    let terminal = egui::Rect::from_min_max(head.left_bottom(), foot.right_top());
                    p.rect_filled(rect, 10., c.panel);
                    p.rect_filled(
                        head,
                        egui::CornerRadius {
                            nw: 10,
                            ne: 10,
                            sw: 0,
                            se: 0,
                        },
                        if live {
                            mix(c.nav, c.primary, 9)
                        } else {
                            c.panel
                        },
                    );
                    p.rect_filled(terminal, 0., rgb(0x101316));
                    p.rect_stroke(
                        rect,
                        10.,
                        egui::Stroke::new(1_f32, if live { c.primary } else { c.line }),
                        egui::StrokeKind::Inside,
                    );
                    let response =
                        deck.interact(head, deck.id().with(("head", slot)), egui::Sense::click());
                    if response.clicked() {
                        pick = Some(node);
                    }
                    let state = phase_color(c, &n.state);
                    p.circle_filled(head.right_center() - egui::vec2(16., 0.), 3.5, state);
                    let title = head.shrink2(egui::vec2(11., 0.));
                    let (tint, detail) = if live {
                        (c.primary, c.text)
                    } else {
                        (c.text, c.secondary)
                    };
                    let mut top = title;
                    top.max.x -= 17.;
                    top.max.y = top.center().y + 2.;
                    line_text(
                        &p,
                        top,
                        &format!("{}   ·   {}", n.name, n.provider),
                        egui::FontId::proportional(13.),
                        tint,
                    );
                    let mut sub = title;
                    sub.min.y = top.bottom() - 3.;
                    line_text(
                        &p,
                        sub,
                        &format!("{}   {}", n.model, n.state),
                        egui::FontId::proportional(11.5),
                        detail,
                    );
                    response
                        .on_hover_text(format!(
                            "{} · {} {}\n{}",
                            n.name, n.provider, n.model, n.state
                        ))
                        .on_hover_cursor(egui::CursorIcon::PointingHand);
                    let mut screen = region(deck, terminal.shrink(9.), ("screen", slot));
                    ScrollArea::both()
                        .id_salt(("pane", slot, &n.id, &n.attempt))
                        .stick_to_bottom(true)
                        .auto_shrink([false; 2])
                        .show(&mut screen, |ui| {
                            let text = pane.terminal().lines().join("\n");
                            let response = ui.add(
                                egui::Label::new(
                                    RichText::new(text)
                                        .monospace()
                                        .size(self.font)
                                        .color(rgb(0xecedef)),
                                )
                                .extend()
                                .sense(egui::Sense::click()),
                            );
                            if response.clicked() && !live {
                                pick = Some(node)
                            }
                            if !live {
                                let rest = ui.available_rect_before_wrap();
                                if rest.is_positive()
                                    && ui
                                        .interact(
                                            rest,
                                            ui.id().with("select"),
                                            egui::Sense::click(),
                                        )
                                        .clicked()
                                {
                                    pick = Some(node);
                                }
                            }
                        });
                    let mut bar = region(deck, foot.shrink2(egui::vec2(8., 2.)), ("footer", slot));
                    bar.spacing_mut().interact_size.y = 23.;
                    bar.horizontal_centered(|ui| {
                        let mut pin = self.pinned.contains(&n.id);
                        if ui.toggle_value(&mut pin, tr("고정", "Pin")).clicked() {
                            if pin {
                                self.pinned.insert(n.id.clone());
                            } else {
                                self.pinned.remove(&n.id);
                            }
                        }
                        if live {
                            if ui.small_button(tr("별도 창", "Detach")).clicked() {
                                self.detached = true;
                            }
                        } else if ui.small_button(tr("역할 선택", "Focus")).clicked() {
                            pick = Some(node);
                        }
                    });
                }
            });
        pick
    }
}
fn phase_color(c: Palette, state: &str) -> Color32 {
    match state {
        "running" | "ready" => c.live,
        "failed" | "cancelled" => c.bad,
        "question" | "waiting" => c.ask,
        "done" | "completed" | "applied" => c.ok,
        _ => c.meta,
    }
}
fn region(parent: &mut Ui, r: egui::Rect, id: impl std::hash::Hash) -> Ui {
    let mut sub = parent.new_child(
        egui::UiBuilder::new()
            .id_salt(id)
            .max_rect(r)
            .layout(egui::Layout::top_down(egui::Align::Min)),
    );
    sub.set_clip_rect(r.intersect(parent.clip_rect()));
    sub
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
