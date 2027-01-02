//! Shared draft and run graph geometry for the Linux native surface.
use super::{
    Ui, egui,
    skin::{Palette, line_text, mix, web},
    tr,
    work::decode_string,
};
use crate::prefs;
use egui::{Align2, Color32 as C, FontId, Pos2, Rect, Sense, Stroke, StrokeKind, Vec2, vec2};
const W: f32 = 216.;
const STEP: f32 = 28.;
struct Node {
    pos: Vec2,
    name: String,
    summary: String,
    selected: bool,
    ports: [Vec<String>; 2],
}
fn port_label(value: &str) -> &str {
    if prefs::english() {
        return value;
    }
    match value {
        "request" => "요청",
        "workspace" => "작업 폴더",
        "answer" => "답변",
        "plan" => "계획",
        "patch" => "변경안",
        "patches" => "변경안 +",
        "reference" => "참고 변경",
        "target" => "검토 대상",
        "findings" => "검토 판정",
        "reviews" => "검토 결과 +",
        "candidate" => "후보",
        "checks" => "후보 검사",
        "final" => "최종본",
        "finalChecks" => "최종 검사",
        "settings" => "설정 +",
        "when" => "실행 조건",
        "retry" => "반복 정책",
        "approval" => "승인",
        "summary" => "리뷰 종합",
        "items" => "결과 +",
        "results" => "병합 결과",
        "yes" => "참",
        "no" => "거짓",
        "source" => "비교 대상",
        "analysis" => "분석",
        "replan" => "재계획",
        "policy" => "정책",
        _ => value,
    }
}
fn wire_tone(c: Palette, port: &str) -> C {
    match port {
        "workspace" | "answer" | "settings" => c.live,
        "when" | "yes" | "no" | "policy" | "retry" => c.violet,
        _ => c.primary,
    }
}
impl Node {
    fn height(&self) -> f32 {
        84. + STEP * self.ports[0].len().max(self.ports[1].len()).max(1) as f32
    }
    fn socket(&self, side: usize, row: usize) -> Vec2 {
        vec2(side as f32 * W, 83. + row as f32 * STEP)
    }
    fn row(&self, side: usize, name: &str) -> usize {
        self.ports[side]
            .iter()
            .position(|s| s == name)
            .unwrap_or_default()
    }
    fn bind(&mut self, side: usize, name: &str) -> usize {
        let list = &mut self.ports[side];
        if let Some(i) = list.iter().position(|s| s == name) {
            return i;
        }
        list.push(name.into());
        list.len() - 1
    }
    fn kind(&self) -> &str {
        self.summary
            .split_once('\n')
            .map_or(self.summary.as_str(), |(a, _)| a)
    }
    fn detail(&self) -> &str {
        self.summary.split_once('\n').map_or("", |(_, b)| b.trim())
    }
    fn tag(&self, c: Palette) -> (&str, &str, C) {
        match self.kind() {
            "input" => ("▤", "Input", c.live),
            "workspace" => ("▱", "Folder", c.ask),
            "plan" => ("≡", "Plan", c.live),
            "code" => ("‹›", "Code", c.ok),
            "test" => ("⊙", "Test", c.violet),
            "review" => ("◇", "Review", mix(c.violet, c.bad, 58)),
            "check" => ("✓", "Check", c.primary),
            "approval" => ("◇", "Approval", c.violet),
            "apply" => ("↑", "Apply", c.ok),
            "condition" => ("⑂", "If", c.violet),
            "human" => ("?", "Ask", c.live),
            "merge" => ("⋈", "Merge", c.live),
            "retry" => ("↻", "Retry", c.ask),
            "settings" => ("≡", "Config", c.primary),
            "fanout" => ("⑂", "Fan out", c.primary),
            "subflow" => ("▱", "Flow", c.violet),
            "failed" => ("!", tr("실패", "Failed"), c.bad),
            "running" => ("▶", tr("실행 중", "Running"), c.live),
            "done" => ("✓", tr("완료", "Done"), c.ok),
            "waiting" | "question" => ("⋯", tr("대기", "Waiting"), c.ask),
            state => ("·", state, c.live),
        }
    }
}
type Edge = (usize, usize, usize, usize);
#[derive(Clone, Copy)]
enum Drag {
    Move(usize, Vec2),
    Connect(usize, usize, usize),
    Pan,
    Band(Vec2),
}
#[derive(Default)]
pub(super) struct Board {
    palette: Option<usize>,
    delivered: std::collections::HashSet<usize>,
    pub(super) title: String,
    nodes: Vec<Node>,
    links: Vec<Edge>,
    pan: Vec2,
    scale: f32,
    drag: Option<Drag>,
    live: bool,
}
impl Board {
    pub(super) fn start_drop(&mut self, key: usize) {
        self.palette = Some(key);
    }
    pub(super) fn keyboard(&mut self, ctx: &egui::Context) -> Option<String> {
        use egui::Key;
        if self.live || self.nodes.is_empty() {
            return None;
        }
        ctx.input(|i| {
            if i.modifiers.ctrl || i.modifiers.alt || i.modifiers.command {
                return None;
            }
            let selected = self.nodes.iter().position(|n| n.selected);
            if i.modifiers.shift && i.key_pressed(Key::F10) {
                return Some(format!(
                    "context\t{}\t0\t0\t{}",
                    selected.unwrap_or(0),
                    usize::from(selected.is_some())
                ));
            }
            if i.key_pressed(Key::Home) || i.key_pressed(Key::End) {
                let index = if i.key_pressed(Key::Home) {
                    0
                } else {
                    self.nodes.len() - 1
                };
                return Some(format!("pick\t{index}\t0\t0\t0"));
            }
            if i.key_pressed(Key::Enter)
                && let Some(n) = selected
            {
                return Some(format!("edit\t{n}\t0\t0\t0"));
            }
            for (key, cmd) in [
                (Key::C, "compare"),
                (Key::A, "add"),
                (Key::Delete, "delete"),
                (Key::Escape, "clear"),
            ] {
                if i.key_pressed(key) {
                    return Some(format!("{cmd}\t0\t0\t0\t-"));
                }
            }
            let step = if i.modifiers.shift { 40 } else { 8 };
            let (x, y) = [
                (Key::ArrowLeft, (-step, 0)),
                (Key::ArrowRight, (step, 0)),
                (Key::ArrowUp, (0, -step)),
                (Key::ArrowDown, (0, step)),
            ]
            .into_iter()
            .find_map(|(k, v)| i.key_pressed(k).then_some(v))?;
            if let Some(n) = selected {
                Some(format!("move\t{n}\t{x}\t{y}\t-"))
            } else {
                self.pan -= vec2(x as f32 * 3., y as f32 * 3.);
                None
            }
        })
    }
    pub(super) fn reset_input(&mut self) {
        self.drag = None;
        self.palette = None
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
                ports: [vec![], vec![]],
            })
            .collect();
        self.links.clear();
        self.delivered.clear();
        for e in &g.edges {
            for item in e.label.split(" · ") {
                if item.starts_with("✓ ") {
                    self.delivered.insert(self.links.len());
                }
                let item = item.strip_prefix("✓ ").unwrap_or(item);
                let (out, input) = item.split_once(" → ").unwrap_or((item, item));
                let a = self.nodes[e.from].bind(1, out);
                let b = self.nodes[e.to].bind(0, input);
                self.links.push((e.from, e.to, a, b));
            }
        }
    }
    pub(super) fn tools(&mut self, ui: &mut Ui) -> Option<String> {
        for (command, ko, en) in [
            ("arrange", "정렬", "Arrange"),
            ("clone", "복제", "Duplicate"),
            ("delete", "삭제", "Remove"),
            ("undo", "실행 취소", "Undo"),
            ("redo", "다시 실행", "Redo"),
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
    pub(super) fn fit(&mut self) {
        self.scale = 0.
    }
    fn bounds(&self) -> (Vec2, Vec2) {
        let mut lo = Vec2::splat(f32::INFINITY);
        let mut hi = Vec2::splat(f32::NEG_INFINITY);
        for n in &self.nodes {
            lo = lo.min(n.pos);
            hi = hi.max(n.pos + vec2(W, n.height()));
        }
        (lo, hi - lo)
    }
    fn resize(&mut self, origin: Vec2, multiplier: f32) {
        let next = (self.scale * multiplier).clamp(0.18, 2.);
        self.pan = origin - (origin - self.pan) * (next / self.scale);
        self.scale = next;
    }
    pub(super) fn inspector(&self, ui: &mut Ui) -> Option<(usize, &'static str)> {
        let mut choice = None;
        let c = web(ui);
        for (i, n) in self.nodes.iter().enumerate() {
            let (symbol, _, tone) = n.tag(c);
            if !matches!(
                n.kind(),
                "input" | "workspace" | "plan" | "code" | "test" | "review" | "fanout" | "subflow"
            ) && !n.selected
            {
                continue;
            }
            let (r, res) = ui.allocate_exact_size(vec2(ui.available_width(), 57.), Sense::click());
            if !ui.is_rect_visible(r) {
                continue;
            }
            let p = ui.painter_at(r);
            let top = r.top() + 18.;
            let fill = if n.selected {
                mix(c.panel, c.primary, 8)
            } else if res.hovered() {
                c.raised
            } else {
                c.field
            };
            p.rect(
                r,
                9.,
                fill,
                Stroke::new(1_f32, if n.selected { c.primary } else { c.line }),
                StrokeKind::Inside,
            );
            p.text(
                egui::pos2(r.left() + 17., top),
                Align2::CENTER_CENTER,
                symbol,
                FontId::proportional(15.),
                tone,
            );
            for (delta, text, fg, sz) in [
                (0., n.name.as_str(), c.text, 14.),
                (22., n.detail(), c.secondary, 12.),
            ] {
                let line = Rect::from_min_size(
                    egui::pos2(r.left() + 33., top + delta - 10.),
                    vec2(r.width() - 54., 20.),
                );
                line_text(&p, line, prefs::label(text), FontId::proportional(sz), fg);
            }
            p.text(
                r.right_center() - vec2(12., 0.),
                Align2::CENTER_CENTER,
                "›",
                FontId::proportional(18.),
                c.meta,
            );
            if res.clicked() {
                choice = Some((
                    i,
                    if ui.input(|v| v.modifiers.ctrl) {
                        "participant"
                    } else {
                        "edit"
                    },
                ))
            }
            res.on_hover_text(tr(
                "편집 · Ctrl+클릭으로 참여 CLI",
                "Edit · Ctrl+click for CLI",
            ))
            .on_hover_cursor(egui::CursorIcon::PointingHand);
        }
        choice
    }
    pub(super) fn legend(&self, ui: &mut Ui) {
        let c = web(ui);
        if ui.available_width() > 780. {
            for (tone, name) in [
                (c.primary, tr("자료", "Data")),
                (c.live, tr("설정", "Settings")),
                (c.violet, tr("실행 조건", "Control")),
            ] {
                let (r, _) = ui.allocate_exact_size(vec2(21., 12.), Sense::hover());
                let pts = [r.left_center(), r.right_center()];
                if tone == c.live {
                    ui.painter().extend(egui::Shape::dashed_line(
                        &pts,
                        Stroke::new(1.7_f32, tone),
                        4.,
                        3.,
                    ));
                } else {
                    ui.painter().line_segment(pts, Stroke::new(1.7_f32, tone));
                }
                ui.small(name);
            }
            ui.separator();
        }
        let count = self.nodes.iter().filter(|n| n.selected).count();
        ui.small(format!(
            "{} {} · {} {} · {} {}",
            self.nodes.len(),
            tr("노드", "nodes"),
            self.links.len(),
            tr("연결", "links"),
            count,
            tr("선택", "selected")
        ));
        ui.separator();
    }
    fn controls(&mut self, ui: &mut Ui, r: Rect, p: &egui::Painter) {
        let c = web(ui);
        if r.width() > 405. && r.height() > 255. {
            let frame = Rect::from_min_size(r.left_bottom() + vec2(16., -106.), vec2(165., 92.));
            p.rect(
                frame,
                11.,
                c.panel,
                Stroke::new(1_f32, c.line),
                StrokeKind::Inside,
            );
            let mini = frame.shrink(7.);
            let (lo, sz) = self.bounds();
            let k = (mini.width() / sz.x).min(mini.height() / sz.y);
            let origin = mini.center() - (lo + sz / 2.) * k;
            for n in &self.nodes {
                let (_, _, tone) = n.tag(c);
                p.rect_filled(
                    Rect::from_min_size(origin + n.pos * k, vec2(W, n.height()) * k),
                    2.,
                    mix(c.panel, tone, 74),
                );
            }
            let view = Rect::from_min_size(
                origin - self.pan * k / self.scale,
                r.size() * k / self.scale,
            );
            let clipped = view.intersect(mini.expand(3.));
            if clipped.is_positive() {
                p.rect(
                    clipped,
                    3.,
                    c.live.gamma_multiply(0.08),
                    Stroke::new(1_f32, c.live),
                    StrokeKind::Inside,
                );
            }
            let response = ui
                .interact(frame, ui.id().with("mini"), Sense::click_and_drag())
                .on_hover_cursor(egui::CursorIcon::Crosshair);
            if (response.clicked() || response.dragged())
                && let Some(pos) = response.interact_pointer_pos()
            {
                self.pan = r.size() / 2. - (pos - origin) * self.scale / k;
            }
        }
        if r.width() >= 194. && r.height() > 85. {
            let frame = Rect::from_min_size(r.right_bottom() - vec2(181., 52.), vec2(165., 38.));
            p.rect(
                frame,
                11.,
                c.panel,
                Stroke::new(1_f32, c.line),
                StrokeKind::Inside,
            );
            for (index, (x, w, text, tip)) in [
                (4., 30., "−".into(), tr("축소", "Zoom out")),
                (
                    35.,
                    56.,
                    format!("{}%", (self.scale * 100.).round()),
                    tr("원래 크기", "Actual size"),
                ),
                (92., 30., "+".into(), tr("확대", "Zoom in")),
                (
                    128.,
                    31.,
                    tr("맞춤", "Fit").into(),
                    tr("화면 맞춤", "Fit to view"),
                ),
            ]
            .into_iter()
            .enumerate()
            {
                let b = Rect::from_min_size(frame.min + vec2(x, 4.), vec2(w, 30.));
                let res = ui
                    .interact(b, ui.id().with(("zoom", index)), Sense::click())
                    .on_hover_text(tip)
                    .on_hover_cursor(egui::CursorIcon::PointingHand);
                if res.hovered() {
                    p.rect_filled(b, 5., c.raised);
                }
                p.text(
                    b.center(),
                    Align2::CENTER_CENTER,
                    text,
                    FontId::proportional(if index == 3 {
                        12.
                    } else if index == 1 {
                        13.
                    } else {
                        17.
                    }),
                    c.text,
                );
                if res.clicked() {
                    if index == 3 {
                        self.fit()
                    } else {
                        self.resize(r.size() / 2., [0.8, 1. / self.scale, 1.25][index]);
                    }
                }
            }
        }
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
            let (lo, sz) = self.bounds();
            self.scale = ((rect.width() - 46.) / sz.x)
                .min((rect.height() - 72.) / sz.y)
                .clamp(0.25, 1.);
            self.pan = (rect.size() - sz * self.scale) * 0.5 - lo * self.scale;
        }
        let p = ui.painter_at(rect);
        let c = web(ui);
        p.rect_filled(rect, 0., c.nav);
        let pointer = ui
            .input(|i| i.pointer.interact_pos())
            .unwrap_or(rect.center());
        if res.hovered() {
            let (scroll, shift) = ui.input(|i| (i.smooth_scroll_delta, i.modifiers.shift));
            if shift {
                self.pan.x += scroll.x + scroll.y;
            } else if scroll.y.abs() > 0.05 {
                self.resize(pointer - rect.min, (scroll.y * 0.004).exp());
            }
        }
        let world = |pos: Pos2| (pos - rect.min - self.pan) / self.scale;
        let mut event = None;
        if res.drag_started() {
            let origin = world(ui.input(|i| i.pointer.press_origin()).unwrap_or(pointer));
            self.drag = Some(match self.hit(origin) {
                Some((n, Some((s, r)))) if !self.live => Drag::Connect(n, s, r),
                Some((n, _)) if !self.live => Drag::Move(n, origin),
                _ if !self.live && ui.input(|i| i.modifiers.shift) => Drag::Band(origin),
                _ => Drag::Pan,
            });
        }
        let at = world(pointer);
        if !self.live {
            if let Some(key) = self.palette {
                if ui.input(|i| i.pointer.any_released()) {
                    self.palette = None;
                    if rect.contains(pointer) {
                        return Some(format!("drop\t0\t{}\t{}\t{key}", at.x as i32, at.y as i32));
                    }
                } else if rect.contains(pointer) {
                    p.text(
                        pointer,
                        Align2::LEFT_TOP,
                        tr("＋ 여기에 추가", "+ Drop here"),
                        FontId::proportional(14.),
                        c.primary,
                    );
                }
            }
            if res.secondary_clicked() {
                let target = self.hit(at).map(|(i, _)| i);
                return Some(format!(
                    "context\t{}\t{}\t{}\t{}",
                    target.unwrap_or(0),
                    at.x as i32,
                    at.y as i32,
                    usize::from(target.is_some())
                ));
            }
        }
        if res.clicked() || res.double_clicked() {
            if let Some((i, _)) = self.hit(at) {
                let op = if res.double_clicked() {
                    if ui.input(|v| v.modifiers.ctrl) {
                        "participant"
                    } else {
                        "edit"
                    }
                } else if ui.input(|v| v.modifiers.shift || v.modifiers.ctrl) {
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
                Some(Drag::Band(start)) => {
                    let bounds = Rect::from_two_pos(Pos2::ZERO + start, Pos2::ZERO + at);
                    let ids = self
                        .nodes
                        .iter()
                        .enumerate()
                        .filter(|(_, node)| {
                            bounds.intersects(Rect::from_min_size(
                                Pos2::ZERO + node.pos,
                                vec2(W, node.height()),
                            ))
                        })
                        .map(|(i, _)| i.to_string())
                        .collect::<Vec<_>>();
                    event = Some(if ids.is_empty() {
                        "clear\t0\t0\t0\t-".into()
                    } else {
                        format!("band\t0\t0\t0\t{}", ids.join(","))
                    });
                }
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
        let pitch = (z * 24.).max(14.);
        let grid = mix(c.nav, c.rule, 78);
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
        let mut occupied = std::collections::HashSet::with_capacity(self.links.len() * 2);
        let hit = self.hit(at);
        let mut wire_selected = false;
        let rects = self
            .nodes
            .iter()
            .enumerate()
            .map(|(i, n)| {
                let a = screen(position(i));
                let b = screen(position(i) + vec2(W, n.height()));
                [a.x, a.y, b.x, b.y]
            })
            .collect::<Vec<_>>();
        for (k, &(a, b, from, to)) in self.links.iter().enumerate() {
            occupied.insert((a, 1, from));
            occupied.insert((b, 0, to));
            let (x, y) = (socket(a, 1, from), socket(b, 0, to));
            let d = vec2((x.x - y.x).abs().clamp(66., 260.) * 0.52, 0.);
            if !Rect::from_two_pos(x, y).expand(d.x + 6.).intersects(rect) {
                continue;
            }
            let port = self.nodes[a].ports[1].get(from).map_or("", String::as_str);
            let delivered = self.live && self.delivered.contains(&k);
            let tone = if delivered { c.ok } else { wire_tone(c, port) };
            let bright = delivered || self.nodes[a].selected || self.nodes[b].selected;
            let stroke = Stroke::new(
                if delivered {
                    3.4_f32
                } else if bright {
                    2.4_f32
                } else {
                    1.9_f32
                },
                tone.gamma_multiply(if bright { 1. } else { 0.68 }),
            );
            let lane = self.links[..k]
                .iter()
                .filter(|&&(i, j, _, _)| i == a && j == b)
                .count();
            let path = crate::wiring::route((x.x, x.y), (y.x, y.y), a, b, &rects, lane)
                .into_iter()
                .map(|(u, v)| Pos2::new(u, v))
                .collect::<Vec<_>>();
            if !self.live
                && res.clicked()
                && hit.is_none()
                && path.windows(2).any(|v| {
                    let d = v[1] - v[0];
                    let alpha = ((pointer - v[0]).dot(d) / d.length_sq().max(0.0001)).clamp(0., 1.);
                    pointer.distance_sq(v[0] + alpha * d) < 36.
                })
            {
                event = Some(format!("wire\t{a}\t0\t0\t{k}"));
                wire_selected = true;
            }
            if tone == c.live || tone == c.violet {
                let (dash, gap) = if tone == c.live { (4., 5.) } else { (11., 4.) };
                p.extend(egui::Shape::dashed_line(&path, stroke, dash, gap));
            } else {
                p.add(egui::Shape::line(path, stroke));
            }
        }
        if !wire_selected && res.clicked() && !res.double_clicked() && hit.is_none() && !self.live {
            event = Some("clear\t0\t0\t0\t-".into());
        }
        if let Some(Drag::Connect(i, s, r)) = self.drag {
            let tone = wire_tone(c, &self.nodes[i].ports[s][r]);
            let x = socket(i, s, r);
            let d = vec2(if s == 1 { 60. } else { -60. }, 0.);
            p.add(egui::epaint::CubicBezierShape::from_points_stroke(
                [x, x + d, pointer - d, pointer],
                false,
                C::TRANSPARENT,
                Stroke::new(2_f32, tone),
            ));
        }
        let mut sequence = (0..self.nodes.len()).collect::<Vec<_>>();
        sequence.sort_by_key(|&i| self.nodes[i].selected);
        for i in sequence {
            let n = &self.nodes[i];
            let b = Rect::from_min_size(screen(position(i)), z * vec2(W, n.height()));
            if !b.intersects(rect) {
                continue;
            }
            let (symbol, kind, tone) = n.tag(c);
            let hovered = res.hovered() && hit.is_some_and(|(id, _)| id == i);
            let corner = (z * 13.).max(3.);
            if n.selected {
                p.rect_stroke(
                    b.expand(3.5),
                    corner + 3.5,
                    Stroke::new(5_f32, tone.gamma_multiply(0.14)),
                    StrokeKind::Middle,
                );
            }
            p.rect(
                b,
                corner,
                c.panel,
                Stroke::new(
                    if n.selected { 2_f32 } else { 1.3_f32 },
                    if hovered || n.selected {
                        tone
                    } else {
                        mix(c.rule, tone, 21)
                    },
                ),
                StrokeKind::Middle,
            );
            let clip = p.with_clip_rect(rect.intersect(b.shrink(1.)));
            let h = Rect::from_min_size(b.min, z * vec2(W, 70.));
            let radius = corner as u8;
            clip.rect_filled(
                h,
                egui::CornerRadius {
                    nw: radius,
                    ne: radius,
                    sw: 0,
                    se: 0,
                },
                mix(c.panel, tone, if hovered { 13 } else { 8 }),
            );
            clip.line_segment(
                [h.left_bottom(), h.right_bottom()],
                Stroke::new(1_f32, c.line),
            );
            let tag_w = ((kind.chars().count() as f32 * 6.6) + 13.).clamp(35., 78.);
            let badge =
                Rect::from_min_size(b.min + z * vec2(W - tag_w - 12., 12.), z * vec2(tag_w, 21.));
            clip.rect_filled(badge, z * 5., tone.gamma_multiply(0.105));
            line_text(
                &clip,
                badge.shrink2(vec2(z * 5., 0.)),
                kind,
                FontId::proportional(z * 11.5),
                tone,
            );
            clip.text(
                b.min + z * vec2(19., 22.),
                Align2::CENTER_CENTER,
                symbol,
                FontId::proportional(z * 16.),
                tone,
            );
            line_text(
                &clip,
                Rect::from_min_size(b.min + z * vec2(33., 9.), z * vec2(W - tag_w - 52., 26.)),
                prefs::label(&n.name),
                FontId::proportional(z * 15.5),
                c.text,
            );
            line_text(
                &clip,
                Rect::from_min_size(b.min + z * vec2(13., 36.), z * vec2(W - 26., 24.)),
                prefs::label(n.detail()),
                FontId::proportional(z * 12.5),
                c.secondary,
            );
            for s in [0, 1] {
                for (r, label) in n.ports[s].iter().enumerate() {
                    let pos = socket(i, s, r);
                    let tone = wire_tone(c, label);
                    let connected = occupied.contains(&(i, s, r));
                    let over = hovered && hit == Some((i, Some((s, r))));
                    p.circle(
                        pos,
                        (z * if over { 7.5 } else { 5.6 }).max(2.7),
                        if connected || over { tone } else { c.field },
                        Stroke::new((2. * z).max(1.), tone),
                    );
                    let (dx, align) = if s == 1 {
                        (-12., Align2::RIGHT_CENTER)
                    } else {
                        (12., Align2::LEFT_CENTER)
                    };
                    let mut side = b;
                    if s == 0 {
                        side.max.x = side.center().x;
                    } else {
                        side.min.x = side.center().x;
                    }
                    clip.with_clip_rect(side.intersect(rect)).text(
                        pos + vec2(dx * z, 0.),
                        align,
                        port_label(label),
                        FontId::proportional(12.5 * z),
                        if over {
                            tone
                        } else if connected {
                            c.text
                        } else {
                            c.secondary
                        },
                    );
                }
            }
        }
        if let Some(Drag::Band(start)) = self.drag {
            p.rect(
                Rect::from_two_pos(screen(start), pointer),
                3.,
                c.primary.gamma_multiply(0.14),
                Stroke::new(1.4_f32, c.primary),
                StrokeKind::Middle,
            );
        }
        self.controls(ui, rect, &p);
        event
    }
}
