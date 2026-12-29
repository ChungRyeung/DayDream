//! Shared draft and run graph geometry for the Linux native surface.
use super::{Ui, egui, tr, work::decode_string};
use egui::{Align2, Color32 as C, FontId, Pos2, Rect, Sense, Stroke, StrokeKind, Vec2, vec2};
const GREEN: C = C::from_rgb(57, 177, 146);
const BLUE: C = C::from_rgb(106, 154, 241);
const GOLD: C = C::from_rgb(222, 159, 73);
const W: f32 = 216.;
const STEP: f32 = 25.;
struct Node {
    pos: Vec2,
    name: String,
    summary: String,
    selected: bool,
    ports: [Vec<String>; 2],
}
impl Node {
    fn height(&self) -> f32 {
        69. + STEP * self.ports[0].len().max(self.ports[1].len()).max(1) as f32
    }
    fn socket(&self, side: usize, row: usize) -> Vec2 {
        vec2(side as f32 * W, 66. + row as f32 * STEP)
    }
    fn row(&self, side: usize, name: &str) -> usize {
        self.ports[side]
            .iter()
            .position(|s| s == name)
            .unwrap_or_default()
    }
    fn tone(&self) -> C {
        match self.summary.split('\n').next().unwrap_or("") {
            "failed" | "retry" => C::from_rgb(218, 94, 102),
            "running" | "code" | "done" | "check" => GREEN,
            "approval" | "question" | "waiting" | "workspace" => GOLD,
            "test" | "review" | "condition" => C::from_rgb(161, 133, 220),
            _ => BLUE,
        }
    }
}
type Edge = (usize, usize, usize, usize);
#[derive(Clone, Copy)]
enum Drag {
    Move(usize, Vec2),
    Connect(usize, usize, usize),
    Pan,
}
#[derive(Default)]
pub(super) struct Board {
    title: String,
    nodes: Vec<Node>,
    links: Vec<Edge>,
    pan: Vec2,
    scale: f32,
    drag: Option<Drag>,
    live: bool,
}
impl Board {
    pub(super) fn reset_input(&mut self) {
        self.drag = None
    }
    pub(super) fn load(&mut self, raw: &str) -> Option<()> {
        let mut it = raw.split('\t');
        let title = decode_string(it.next()?)?;
        let n = it.next()?.parse::<usize>().ok().filter(|&n| n <= 512)?;
        let m = it.next()?.parse::<usize>().ok().filter(|&n| n <= 4096)?;
        let mut nodes = Vec::with_capacity(n);
        for _ in 0..n {
            let x = it.next()?.parse::<i32>().ok()?;
            let y = it.next()?.parse::<i32>().ok()?;
            let selected = it.next()? == "1";
            let name = decode_string(it.next()?)?;
            let summary = decode_string(it.next()?)?;
            let ports = |s: &str| -> Option<Vec<String>> {
                Some(
                    decode_string(s)?
                        .split(" · ")
                        .filter(|x| !x.is_empty())
                        .map(str::to_owned)
                        .collect(),
                )
            };
            nodes.push(Node {
                pos: vec2(x as f32, y as f32),
                selected,
                name,
                summary,
                ports: [ports(it.next()?)?, ports(it.next()?)?],
            })
        }
        let mut links = Vec::with_capacity(m);
        for _ in 0..m {
            let mut index = || it.next()?.parse::<usize>().ok().filter(|&i| i < n);
            links.push((index()?, index()?, 0, 0))
        }
        if it.next() == Some("ports") {
            for (from, to, a, b) in &mut links {
                *a = nodes[*from].row(1, it.next()?);
                *b = nodes[*to].row(0, it.next()?);
            }
        }
        if self.title != title || nodes.len() != self.nodes.len() {
            self.scale = 0.;
        }
        self.title = title;
        self.nodes = nodes;
        self.links = links;
        Some(())
    }
    pub(super) fn snapshot(&mut self, g: &dd_observer::stream::Graph, selected: usize) {
        self.live = true;
        if self.title != g.run || self.nodes.len() != g.nodes.len() {
            self.scale = 0.;
        }
        self.title = g.run.clone();
        let layout = g.nodes.iter().any(|n| n.x != 0 || n.y != 0);
        self.nodes = g
            .nodes
            .iter()
            .enumerate()
            .map(|(i, n)| Node {
                pos: if layout {
                    vec2(n.x as f32, n.y as f32)
                } else {
                    vec2((i % 2) as f32 * 276., (i / 2) as f32 * 170.)
                },
                selected: i == selected,
                name: n.name.clone(),
                summary: format!("{}\n{} {}", n.state, n.provider, n.model),
                ports: [vec![n.state.clone()], vec![String::new()]],
            })
            .collect();
        self.links = g.edges.iter().map(|e| (e.from, e.to, 0, 0)).collect();
    }
    pub(super) fn tools(&mut self, ui: &mut Ui) -> Option<String> {
        for (command, ko, en) in [
            ("arrange", "정렬", "Arrange"),
            ("clone", "복제", "Duplicate"),
            ("delete", "삭제", "Remove"),
            ("undo", "↶", "Undo"),
            ("redo", "↷", "Redo"),
        ] {
            if ui.button(tr(ko, en)).on_hover_text(en).clicked() {
                if command == "arrange" {
                    self.scale = 0.;
                }
                return Some(format!("{command}\t0\t0\t0\t-"));
            }
        }
        if ui.button(tr("맞춤", "Fit")).clicked() {
            self.scale = 0.
        }
        None
    }
    fn hit(&self, at: Vec2) -> Option<(usize, Option<(usize, usize)>)> {
        for (i, n) in self.nodes.iter().enumerate().rev() {
            let d = at - n.pos;
            for side in [0, 1] {
                for r in 0..n.ports[side].len() {
                    if (d - n.socket(side, r)).length() < 13. / self.scale.sqrt() {
                        return Some((i, Some((side, r))));
                    }
                }
            }
            if d.x >= 0. && d.y >= 0. && d.x <= W && d.y <= n.height() {
                return Some((i, None));
            }
        }
        None
    }
    pub(super) fn draw(&mut self, ui: &mut Ui) -> Option<String> {
        if self.nodes.is_empty() {
            ui.centered_and_justified(|ui| ui.heading("DayDream"));
            return None;
        }
        let (rect, res) = ui.allocate_exact_size(ui.available_size(), Sense::click_and_drag());
        if !rect.is_positive() {
            return None;
        }
        if self.scale == 0. {
            let lo = self
                .nodes
                .iter()
                .fold(Vec2::splat(f32::INFINITY), |a, n| a.min(n.pos));
            let hi = self
                .nodes
                .iter()
                .fold(Vec2::splat(f32::NEG_INFINITY), |a, n| {
                    a.max(n.pos + vec2(W, n.height()))
                });
            let sz = hi - lo;
            self.scale = ((rect.width() - 46.) / sz.x)
                .min((rect.height() - 72.) / sz.y)
                .clamp(0.25, 1.);
            self.pan = (rect.size() - sz * self.scale) * 0.5 - lo * self.scale;
        }
        let p = ui.painter_at(rect);
        let dark = ui.visuals().dark_mode;
        p.rect_filled(
            rect,
            6.,
            if dark {
                C::from_rgb(22, 24, 27)
            } else {
                C::from_rgb(251, 252, 254)
            },
        );
        let pointer = ui
            .input(|i| i.pointer.interact_pos())
            .unwrap_or(rect.center());
        if res.hovered() {
            let delta = ui.input(|i| i.smooth_scroll_delta.y);
            if delta.abs() > 0.05 {
                let s = (self.scale * (delta * 0.004).exp()).clamp(0.18, 2.);
                let offset = pointer - rect.min;
                self.pan = offset - (offset - self.pan) * (s / self.scale);
                self.scale = s;
            }
        }
        let world = |pos: Pos2| (pos - rect.min - self.pan) / self.scale;
        let mut event = None;
        if res.drag_started() {
            let origin = world(ui.input(|i| i.pointer.press_origin()).unwrap_or(pointer));
            self.drag = Some(match self.hit(origin) {
                Some((n, Some((s, r)))) if !self.live => Drag::Connect(n, s, r),
                Some((n, _)) if !self.live => Drag::Move(n, origin),
                _ => Drag::Pan,
            });
        }
        let at = world(pointer);
        if res.clicked() || res.double_clicked() {
            if let Some((i, _)) = self.hit(at) {
                let op = if res.double_clicked() {
                    if ui.input(|v| v.modifiers.ctrl) {
                        "participant"
                    } else {
                        "edit"
                    }
                } else if ui.input(|v| v.modifiers.shift) {
                    "toggle"
                } else {
                    "pick"
                };
                event = Some(if self.live {
                    i.to_string()
                } else {
                    format!("{op}\t{i}\t0\t0\t-")
                });
            } else if res.double_clicked() && !self.live {
                event = Some(format!("add\t0\t{}\t{}\t-", at.x as i32, at.y as i32))
            }
        }
        if res.drag_stopped() {
            match self.drag.take() {
                Some(Drag::Move(n, start)) => {
                    let d = at - start;
                    event = Some(format!(
                        "move\t{n}\t{}\t{}\t-",
                        d.x.round() as i32,
                        d.y.round() as i32
                    ));
                }
                Some(Drag::Connect(n, side, row)) => {
                    if let Some((j, port)) = self.hit(at)
                        && j != n
                        && port.is_none_or(|(s, _)| s != side)
                    {
                        let dst = port.map_or(0, |(_, r)| r + 1);
                        let (a, b, x, y) = if side == 1 {
                            (n, j, row + 1, dst)
                        } else {
                            (j, n, dst, row + 1)
                        };
                        event = Some(format!("connect\t{a}\t{x}\t{y}\t{b}"));
                    }
                }
                _ => {}
            }
        }
        if matches!(self.drag, Some(Drag::Pan)) && res.dragged() {
            self.pan += res.drag_delta()
        }
        let z = self.scale;
        let screen = |v: Vec2| rect.min + self.pan + z * v;
        let position = |i: usize| match self.drag {
            Some(Drag::Move(n, start))
                if i == n || self.nodes[n].selected && self.nodes[i].selected =>
            {
                self.nodes[i].pos + at - start
            }
            _ => self.nodes[i].pos,
        };
        let pitch = (z * 32.).max(16.);
        let grid = C::from_gray(if dark { 49 } else { 223 });
        for x in 0..=(rect.width() / pitch) as u32 {
            for y in 0..=(rect.height() / pitch) as u32 {
                p.circle_filled(
                    rect.min
                        + vec2(
                            self.pan.x.rem_euclid(pitch) + x as f32 * pitch,
                            self.pan.y.rem_euclid(pitch) + y as f32 * pitch,
                        ),
                    1.,
                    grid,
                );
            }
        }
        let socket = |i: usize, side: usize, row: usize| {
            screen(position(i) + self.nodes[i].socket(side, row))
        };
        for (k, &(a, b, from, to)) in self.links.iter().enumerate() {
            let (x, y) = (socket(a, 1, from), socket(b, 0, to));
            let d = vec2((x.x - y.x).abs().clamp(66., 260.) * 0.52, 0.);
            let curve = egui::epaint::CubicBezierShape::from_points_stroke(
                [x, x + d, y - d, y],
                false,
                C::TRANSPARENT,
                Stroke::new((z * 2.4).max(1.), self.nodes[a].tone()),
            );
            if !self.live
                && res.clicked()
                && self.hit(at).is_none()
                && curve.flatten(Some(0.7)).windows(2).any(|v| {
                    let d = v[1] - v[0];
                    let alpha = ((pointer - v[0]).dot(d) / d.length_sq().max(0.0001)).clamp(0., 1.);
                    pointer.distance_sq(v[0] + alpha * d) < 36.
                })
            {
                event = Some(format!("wire\t{a}\t0\t0\t{k}"))
            }
            p.add(curve);
        }
        if let Some(Drag::Connect(i, s, r)) = self.drag {
            p.line_segment([socket(i, s, r), pointer], Stroke::new(2_f32, GREEN));
        }
        for (i, n) in self.nodes.iter().enumerate() {
            let b = Rect::from_min_size(screen(position(i)), z * vec2(W, n.height()));
            if !b.intersects(rect) {
                continue;
            }
            let tone = n.tone();
            let fill = if dark {
                C::from_rgb(35, 37, 42)
            } else {
                C::from_rgb(248, 249, 252)
            };
            let fg = ui.visuals().strong_text_color();
            p.rect(
                b,
                8.,
                fill,
                Stroke::new(
                    if n.selected { 2.5_f32 } else { 1_f32 },
                    if n.selected {
                        GREEN
                    } else {
                        tone.gamma_multiply(0.78)
                    },
                ),
                StrokeKind::Middle,
            );
            let clip = p.with_clip_rect(rect.intersect(b.shrink(1.)));
            clip.rect_filled(
                Rect::from_min_size(b.min, z * vec2(W, 49.)),
                6.,
                tone.gamma_multiply(0.13),
            );
            clip.text(
                b.min + z * vec2(12., 14.),
                Align2::LEFT_CENTER,
                &n.name,
                FontId::proportional(15. * z),
                fg,
            );
            let kind = n
                .summary
                .split_once('\n')
                .map_or(&n.summary[..], |(a, b)| if b.is_empty() { a } else { b });
            clip.text(
                b.min + z * vec2(12., 34.),
                Align2::LEFT_CENTER,
                kind,
                FontId::proportional(12. * z),
                fg.gamma_multiply(0.82),
            );
            for s in [0, 1] {
                for (r, label) in n.ports[s].iter().enumerate() {
                    let pos = socket(i, s, r);
                    p.circle(
                        pos,
                        (z * 5.).max(3.),
                        if s == 1 { tone } else { fill },
                        Stroke::new(1.5_f32, tone),
                    );
                    let (dx, align) = if s == 1 {
                        (-11., Align2::RIGHT_CENTER)
                    } else {
                        (11., Align2::LEFT_CENTER)
                    };
                    clip.text(
                        pos + vec2(dx * z, 0.),
                        align,
                        crate::prefs::label(label),
                        FontId::proportional(12. * z),
                        fg,
                    );
                }
            }
        }
        p.text(
            rect.right_bottom() - vec2(12., 10.),
            Align2::RIGHT_BOTTOM,
            format!(
                "{}%  ·  {} nodes  /  {} links",
                (z * 100.).round(),
                self.nodes.len(),
                self.links.len()
            ),
            FontId::proportional(12.),
            ui.visuals().text_color(),
        );
        event
    }
}
