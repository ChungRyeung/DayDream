//! Deterministic native UI state. Synthetic panes do not have process handles.
//! Selecting a pane or resizing a split can never dispatch a model request.
#![forbid(unsafe_code)]

use dd_terminal::{Terminal, sample_payload};

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Focus {
    Canvas,
    Terminals,
}

#[derive(Clone, Copy, Debug)]
pub(crate) struct Area {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}
impl Area {
    pub fn new(x: f32, y: f32, w: f32, h: f32) -> Self {
        Self {
            x,
            y,
            w: w.max(0.),
            h: h.max(0.),
        }
    }
    pub fn contains(self, x: f32, y: f32) -> bool {
        x >= self.x && y >= self.y && x < self.x + self.w && y < self.y + self.h
    }
    pub fn inset(self, d: f32) -> Self {
        Self::new(self.x + d, self.y + d, self.w - 2. * d, self.h - 2. * d)
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Action {
    Live(crate::live::Tool),
    Node(usize),
    Pane(usize),
    Resize,
    Count(usize),
    Replay,
    Density,
    Roster,
    Language,
    Contrast,
}
#[derive(Debug, Clone, Copy)]
pub(crate) struct Slot {
    pub role: &'static str,
    pub english: &'static str,
    pub provider: &'static str,
    pub color: u32,
    pub initial: &'static str,
}

pub(crate) const ROLES: [Slot; 8] = [
    Slot {
        role: "계획",
        english: "Plan",
        provider: "Ollama",
        color: 0x60cbb8,
        initial: "Read cart.ts and reproduce the shipping fee.",
    },
    Slot {
        role: "구현",
        english: "Code",
        provider: "Codex",
        color: 0x80acff,
        initial: "Apply one delivery charge per order.",
    },
    Slot {
        role: "테스트",
        english: "Test",
        provider: "Claude Code",
        color: 0xf3a87b,
        initial: "Add a regression test for three items.",
    },
    Slot {
        role: "검토",
        english: "Review",
        provider: "Codex",
        color: 0xb794fa,
        initial: "Check the diff and test results.",
    },
    Slot {
        role: "문서",
        english: "Docs",
        provider: "Local",
        color: 0x6ec6ee,
        initial: "Document the expected behavior.",
    },
    Slot {
        role: "분석",
        english: "Analysis",
        provider: "Codex",
        color: 0xd099d6,
        initial: "Compare the changed call sites.",
    },
    Slot {
        role: "재현",
        english: "Repro",
        provider: "Claude Code",
        color: 0xe1ba6e,
        initial: "Reproduce on the original checkout.",
    },
    Slot {
        role: "종합",
        english: "Summary",
        provider: "Ollama",
        color: 0x87dca0,
        initial: "Summarize the evidence.",
    },
];

pub(crate) struct Pane {
    pub terminal: Terminal,
    pub lines: Vec<String>,
    dimensions: (u16, u16),
    pub edits: usize,
}

impl Pane {
    fn new(id: usize) -> Self {
        let mut t = Terminal::new(70, 17);
        let msg = format!(
            "$ sample --role {}\r\n\r\n{}\r\n\r\n  100 × 3 + 20 = 320\r\n  \x1b[32m✓\x1b[0m  local fixture #{:02}\r\n",
            ROLES[id].english,
            ROLES[id].initial,
            id + 1
        );
        t.feed(msg.as_bytes());
        let lines = t.lines();
        Self {
            terminal: t,
            lines,
            dimensions: (70, 17),
            edits: 0,
        }
    }
    fn resize(&mut self, area: Area, zoom: f32) {
        let cols = ((area.w - 24.) / (7.65 * zoom)).clamp(4., 240.) as u16;
        let rows = ((area.h - 41.) / (18. * zoom)).clamp(2., 96.) as u16;
        if (cols, rows) != self.dimensions {
            self.terminal.resize(cols, rows);
            self.lines = self.terminal.lines();
            self.dimensions = (cols, rows);
        }
    }
    fn feed(&mut self, bytes: &[u8]) {
        self.terminal.feed(bytes);
        self.lines = self.terminal.lines();
    }
}

pub(crate) struct Preview {
    pub live: Option<crate::live::Live>,
    pub panes: Vec<Pane>,
    pub selected: usize,
    pub focus: Focus,
    pub width: f32,
    pub height: f32,
    pub split: f32,
    pub zoom: f32,
    pub count: usize,
    pub stress: bool,
    pub english: bool,
    pub contrast: bool,
    pub step: u32,
    pub history: Vec<u32>,
    pub replaying: bool,
}
impl Preview {
    pub fn new() -> Self {
        Self {
            live: None,
            panes: (0..4).map(Pane::new).collect(),
            selected: 1,
            focus: Focus::Canvas,
            width: 1280.,
            height: 780.,
            split: 0.41,
            zoom: 1.,
            count: 4,
            stress: false,
            english: false,
            contrast: false,
            step: 0,
            history: vec![0; 1000],
            replaying: false,
        }
    }
    pub fn tr<'a>(&self, ko: &'a str, en: &'a str) -> &'a str {
        if self.english { en } else { ko }
    }
    pub fn label(&self, id: usize) -> &'static str {
        let r = ROLES[id];
        self.tr(r.role, r.english)
    }
    pub fn reversed(&self) -> bool {
        self.live.as_ref().is_some_and(|l| l.control)
            && crate::layouts::active().is_some_and(|v| v.reversed)
    }
    pub fn canvas_left(&self) -> f32 {
        if self.reversed() {
            self.width - self.split * self.width
        } else {
            0.
        }
    }
    pub fn cli_left(&self) -> f32 {
        if self.reversed() {
            0.
        } else {
            self.width * self.split
        }
    }
    pub fn cli_width(&self) -> f32 {
        self.width * (1. - self.split)
    }
    pub fn boundary(&self) -> f32 {
        if self.reversed() {
            self.width * (1. - self.split)
        } else {
            self.split * self.width
        }
    }
    pub fn layout(&mut self, w: f32, h: f32) {
        let resize = self.live.is_some() && (w != self.width || h != self.height);
        let previous = resize.then(|| self.live_graph().inset(10.));
        self.width = w.max(1.);
        self.height = h.max(1.);
        if let Some(old) = previous {
            let canvas = self.live_graph().inset(10.);
            if let Some(l) = &mut self.live
                && l.zoom > 1.
                && old.w > 0.
                && old.h > 0.
                && canvas.w > 0.
                && canvas.h > 0.
            {
                let ratio = l.wiring.fit(old) / l.wiring.fit(canvas);
                l.zoom = (l.zoom * ratio).clamp(1., 6.);
                l.pan.0 *= canvas.w / old.w;
                l.pan.1 *= canvas.h / old.h;
                l.bound(canvas);
                self.reveal_role();
            }
        }
        for i in 0..self.count {
            let area = self.pane(i);
            self.panes[i].resize(area, self.zoom);
        }
    }
    pub fn drag(&mut self, x: f32) {
        self.split = (if self.reversed() {
            1. - x / self.width
        } else {
            x / self.width
        })
        .clamp(0.30, 0.70);
        self.layout(self.width, self.height)
    }
    pub fn zoom_by(&mut self, delta: f32) {
        self.zoom = if delta == 0. {
            1.
        } else {
            (self.zoom + delta).clamp(1., 2.)
        };
        self.layout(self.width, self.height);
    }

    pub fn item_count(&self) -> usize {
        if let Some(l) = &self.live {
            l.mirror.graph().nodes.len()
        } else if self.stress {
            100
        } else {
            self.count
        }
    }
    pub fn outline_index(&self) -> usize {
        if self.stress {
            self.selected * 2
        } else {
            self.selected
        }
    }
    pub fn accessible_item(&self, index: usize) -> (usize, String) {
        if let Some(l) = &self.live {
            return (index, l.name(index));
        }
        let id = if self.stress {
            index / 2 % self.count
        } else {
            index
        };
        let name = self.label(id);
        let provider = ROLES[id].provider;
        let state = self.tr("모의 입력", "local echo");
        let path = if self.stress {
            let pair = index / 2 * 2;
            format!("Input {} → Agent {}", pair + 1, pair + 2)
        } else if id + 1 < self.count {
            format!("{} → {}", name, self.label(id + 1))
        } else {
            self.tr("마지막 노드", "last node").to_owned()
        };
        (
            id,
            format!(
                "{} · {name} / {provider} · {path} · {state} {}",
                index + 1,
                self.panes[id].edits
            ),
        )
    }
    pub fn graph(&self) -> Area {
        Area::new(16., 98., self.boundary() - 24., self.height - 164.)
    }
    pub fn node(&self, i: usize) -> Area {
        let g = self.graph();
        let rows = self.count.max(1) as f32;
        let gap = (g.h / rows).min(112.);
        let h = (gap - 10.).clamp(20., 78.);
        let x = g.x + g.w * 0.12;
        Area::new(
            x,
            g.y + (g.h - gap * rows) * 0.5 + (i as f32 + 0.5) * gap - h * 0.5,
            g.w * 0.78,
            h,
        )
    }
    pub fn pane(&self, i: usize) -> Area {
        let columns = if self.count > 1 && (self.width - self.boundary() > 490. || self.count > 4) {
            2
        } else {
            1
        };
        let rows = self.count.div_ceil(columns);
        let w = (self.width - self.boundary() - 16.) / columns as f32;
        let h = (self.height - 214.) / rows as f32;
        Area::new(
            self.boundary() + 8. + (i % columns) as f32 * w,
            98. + (i / columns) as f32 * h,
            w - 8.,
            h - 8.,
        )
    }
    pub fn edit(&self) -> Area {
        Area::new(
            self.boundary() + 14.,
            self.height - 96.,
            self.width - self.boundary() - 36.,
            28.,
        )
    }
    pub fn buttons(&self) -> [(Action, Area); 7] {
        let x = self.width - 435.;
        [
            (Action::Count(1), Area::new(x, 14., 32., 28.)),
            (Action::Count(4), Area::new(x + 36., 14., 32., 28.)),
            (Action::Count(8), Area::new(x + 72., 14., 32., 28.)),
            (Action::Density, Area::new(x + 118., 14., 83., 28.)),
            (Action::Replay, Area::new(x + 208., 14., 99., 28.)),
            (Action::Contrast, Area::new(x + 316., 14., 55., 28.)),
            (Action::Language, Area::new(x + 379., 14., 40., 28.)),
        ]
    }
    pub fn hit(&self, x: f32, y: f32) -> Option<Action> {
        if self.live.is_some() {
            return self.live_hit(x, y);
        }
        for (a, b) in self.buttons() {
            if b.contains(x, y) {
                return Some(a);
            }
        }
        if y > 65. && (self.boundary() - x).abs() < 6. {
            return Some(Action::Resize);
        }
        for i in 0..self.count {
            if !self.stress && self.node(i).contains(x, y) {
                return Some(Action::Node(i));
            }
            if self.pane(i).contains(x, y) {
                return Some(Action::Pane(i));
            }
        }
        if self.stress {
            for i in 0..100 {
                if self.tiny(i).contains(x, y) {
                    return Some(Action::Node(i / 2 % self.count));
                }
            }
        }
        None
    }
    pub fn tiny(&self, i: usize) -> Area {
        let g = self.graph().inset(5.);
        let col = i % 10;
        let w = g.w / 10.;
        let h = g.h / 10.;
        Area::new(
            g.x + col as f32 * w + 2.,
            g.y + (i / 10) as f32 * h + h * 0.22,
            w * 0.72,
            h * 0.56,
        )
    }
    pub fn apply(&mut self, a: Action) {
        if self.live.is_some() {
            return;
        }
        match a {
            Action::Node(i) | Action::Pane(i) if i < self.count => {
                self.selected = i;
                self.focus = if matches!(a, Action::Node(_)) {
                    Focus::Canvas
                } else {
                    Focus::Terminals
                }
            }
            Action::Count(n) if matches!(n, 1 | 4 | 8) => {
                while self.panes.len() < n {
                    self.panes.push(Pane::new(self.panes.len()));
                }
                self.count = n;
                self.selected = self.selected.min(n - 1);
                self.layout(self.width, self.height);
            }
            Action::Replay => {
                self.replaying = !self.replaying;
                if self.step >= 40 {
                    self.step = 0
                }
            }
            Action::Density => self.stress = !self.stress,
            Action::Language => self.english = !self.english,
            Action::Contrast => self.contrast = !self.contrast,
            _ => {}
        }
    }
    pub fn cycle(&mut self, delta: isize) {
        self.selected = (self.selected as isize + delta).rem_euclid(self.count as isize) as usize;
    }
    pub fn switch_focus(&mut self) {
        self.focus = match self.focus {
            Focus::Canvas => Focus::Terminals,
            Focus::Terminals => Focus::Canvas,
        };
    }
    pub fn tick(&mut self) {
        if !self.replaying {
            return;
        }
        self.step += 1;
        self.history[self.step as usize] = self.step;
        let payload = sample_payload(self.step);
        for p in &mut self.panes[..self.count] {
            p.feed(&payload)
        }
        if self.step >= 40 {
            self.replaying = false;
        }
    }
    /// Only echoes confirmed, non-control text into the selected synthetic terminal.
    pub fn commit(&mut self, text: &str, composing: bool) -> bool {
        if self.live.is_some() {
            return false;
        }
        if composing
            || text.trim().is_empty()
            || text.chars().any(char::is_control)
            || text.len() > 4096
        {
            return false;
        }
        let p = &mut self.panes[self.selected];
        p.edits += 1;
        p.terminal.scrollback(0);
        p.feed(format!("> {text}\r\n").as_bytes());
        true
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn hit_test_roundtrip_and_safe_resize() {
        let mut m = Preview::new();
        for n in [1, 4, 8] {
            m.apply(Action::Count(n));
            for (w, h) in [(800., 540.), (1280., 820.), (1920., 1080.)] {
                m.layout(w, h);
                for i in 0..n {
                    for a in [Action::Pane(i), Action::Node(i)] {
                        let b = if matches!(a, Action::Node(_)) {
                            m.node(i)
                        } else {
                            m.pane(i)
                        };
                        let hit = m.hit(b.x + b.w / 2., b.y + b.h / 2.).unwrap();
                        assert_eq!(hit, a);
                        m.apply(hit);
                        assert_eq!(m.selected, i);
                        m.switch_focus();
                        assert_eq!(m.selected, i);
                    }
                }
            }
        }
        m.drag(-99.);
        assert_eq!(m.split, 0.30);
        m.drag(5000.);
        assert_eq!(m.split, 0.70);
    }
    #[test]
    fn composition_never_submits_or_switches_recipient() {
        let mut m = Preview::new();
        assert!(!m.commit("한글", true));
        assert!(!m.commit("\x1b[2J", false));
        assert!(m.commit("한글 😀", false));
        assert_eq!(m.panes[1].edits, 1);
        m.cycle(-1);
        assert_eq!(m.panes[0].edits, 0);
    }
    #[test]
    fn replay_finishes_and_idles() {
        let mut m = Preview::new();
        m.apply(Action::Count(8));
        m.apply(Action::Replay);
        for _ in 0..55 {
            m.tick()
        }
        assert_eq!(m.step, 40);
        assert!(!m.replaying);
        assert!(m.panes.iter().all(|p| p.lines.join("").contains("#40")));
        assert_eq!(m.history[40], 40);
    }
    #[test]
    fn outline_and_zoom_follow_visible_roles() {
        let mut m = Preview::new();
        assert_eq!(m.panes.len(), 4);
        for n in [1, 4, 8] {
            m.apply(Action::Count(n));
            m.stress = true;
            for i in 0..100 {
                let (id, label) = m.accessible_item(i);
                let b = m.tiny(i);
                assert_eq!(m.hit(b.x + 1., b.y + 1.), Some(Action::Node(id)));
                assert!(label.contains(m.label(id)));
            }
            m.zoom_by(2.);
            assert_eq!(m.zoom, 2.);
            m.zoom_by(0.);
            assert_eq!(m.zoom, 1.);
        }
    }
}
