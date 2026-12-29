//! Geometry and selection shared by the native canvas and observer panes.
#![forbid(unsafe_code)]
use crate::model::{Action, Area, Focus, Preview};
use dd_observer::stream::{Change, Mirror};
mod controls;
mod tree;
pub(crate) use controls::Tool;

#[derive(Default)]
pub(crate) struct Live {
    pub(crate) tree: tree::Tree,
    tiles: controls::Tiles,
    pub control: bool,
    pub typing: bool,
    pub mirror: Mirror,
    pub single: bool,
    pub compact: bool,
    pub roster: bool,
    pub cursor: (f32, f32),
    pub dragging: bool,
    pub zoom: f32,
    pub pan: (f32, f32),
    pub horizontal: [u16; 8],
    pub vertical: [u16; 8],
}
impl Live {
    pub fn slot_for(&self, index: usize) -> Option<usize> {
        self.mirror
            .slots()
            .find(|&s| self.mirror.node(s) == Some(index))
    }
    pub fn visible(&self, selected: usize) -> Vec<usize> {
        if self.roster {
            return vec![];
        }
        if self.single {
            self.slot_for(selected).into_iter().collect()
        } else {
            let mut slots = self.mirror.slots().collect::<Vec<_>>();
            self.pin_order(&mut slots, true);
            slots
        }
    }
    pub fn name(&self, index: usize) -> String {
        let graph = self.mirror.graph();
        let node = &graph.nodes[index];
        let mut label = format!(
            "{} · {} · {} {} · {}",
            index + 1,
            node.name,
            node.provider,
            node.model,
            node.state
        );
        if !node.attempt.is_empty() {
            label.push_str(&format!(" · #{}", short(&node.attempt)))
        }
        if let Some(s) = self.slot_for(index) {
            label.push_str(&format!(" · CLI {}", s + 1));
        }
        if !node.parent.is_empty() {
            label.push_str(&format!(" · ↑ {}", node.parent))
        }
        for edge in graph
            .edges
            .iter()
            .filter(|e| e.from == index || e.to == index)
            .take(16)
        {
            let (arrow, to) = if edge.from == index {
                ("→", edge.to)
            } else {
                ("←", edge.from)
            };
            label.push_str(&format!(
                " · {} {} {}",
                arrow, graph.nodes[to].name, edge.label
            ));
        }
        label
    }
    /// A wide saved graph becomes a readable top-down diagram in the
    /// narrow live column. Columns remain in canvas order. No mutation of
    /// the workflow coordinates or selected IDs is involved.
    fn portrait(&self, g: Area) -> Option<Vec<Area>> {
        if self.compact || !self.control {
            return None;
        }
        let nodes = &self.mirror.graph().nodes;
        let mut levels = std::collections::BTreeMap::<i32, Vec<usize>>::new();
        for (i, n) in nodes.iter().enumerate() {
            levels.entry(n.x).or_default().push(i)
        }
        let row = g.h / levels.len().max(1) as f32;
        let max = levels.values().map(Vec::len).max()?;
        if row < 38. || g.w / (max as f32) < 76. {
            return None;
        }
        let mut boxes = vec![Area::new(0., 0., 0., 0.); nodes.len()];
        for (r, mut group) in levels.into_values().enumerate() {
            group.sort_by_key(|&i| nodes[i].y);
            let col = g.w / group.len() as f32;
            let width = (col - 12.).min(178.);
            let height = (row - 18.).min(65.);
            for (c, i) in group.into_iter().enumerate() {
                boxes[i] = Area::new(
                    g.x + col * (c as f32 + 0.5) - width / 2.,
                    g.y + row * (r as f32 + 0.5) - height / 2.,
                    width,
                    height,
                )
            }
        }
        Some(boxes)
    }
    pub fn zoom_at(&mut self, g: Area, forward: bool) {
        let old = self.zoom.max(1.);
        self.zoom = (if forward { old * 1.22 } else { old / 1.22 }).clamp(1., 6.);
        let k = self.zoom / old;
        self.pan = (
            self.pan.0 * k + (self.cursor.0 - g.x) * (1. - k),
            self.pan.1 * k + (self.cursor.1 - g.y) * (1. - k),
        );
        self.bound(g);
    }
    pub fn bound(&mut self, g: Area) {
        let k = 1. - self.zoom.max(1.);
        self.pan = (
            self.pan.0.clamp(k * g.w.max(0.), 0.),
            self.pan.1.clamp(k * g.h.max(0.), 0.),
        )
    }
    pub fn nodes(&self, g: Area) -> Vec<Area> {
        let mut rects = self.original(g);
        let k = self.zoom.max(1.);
        for a in &mut rects {
            a.x = g.x + (a.x - g.x) * k + self.pan.0.clamp((1. - k) * g.w.max(0.), 0.);
            a.y = g.y + (a.y - g.y) * k + self.pan.1.clamp((1. - k) * g.h.max(0.), 0.);
            a.w *= k;
            a.h *= k;
        }
        rects
    }
    fn original(&self, g: Area) -> Vec<Area> {
        let nodes = &self.mirror.graph().nodes;
        if nodes.is_empty() {
            return vec![];
        }
        let minx = nodes.iter().map(|n| n.x).min().unwrap_or_default();
        let miny = nodes.iter().map(|n| n.y).min().unwrap_or_default();
        let dx = (nodes.iter().map(|n| n.x).max().unwrap_or(0) - minx) as f32;
        let dy = (nodes.iter().map(|n| n.y).max().unwrap_or(0) - miny) as f32;
        let size = (g.w / (dx + 204.)).min(g.h / (dy + 95.)).min(1.);
        let w = (size * 192.).max(22.).min(g.w);
        let h = (size * 79.).max(16.).min(g.h);
        if (w < 92. || h < 39.)
            && let Some(vertical) = self.portrait(g)
        {
            return vertical;
        }
        let mut result = Vec::<Area>::new();
        for n in nodes {
            let x = if dx > 0. {
                (n.x - minx) as f32 / dx
            } else {
                0.5
            };
            let y = if dy > 0. {
                (n.y - miny) as f32 / dy
            } else {
                0.5
            };
            let a = Area::new(g.x + x * (g.w - w), g.y + y * (g.h - h), w, h);
            if self.compact
                || result
                    .iter()
                    .any(|p| (p.x - a.x).abs() < w + 2. && (p.y - a.y).abs() < h + 2.)
            {
                let cols = ((nodes.len() as f32 * g.w / g.h.max(1.) * 0.5).sqrt().ceil() as usize)
                    .clamp(1, nodes.len());
                let cw = g.w / cols as f32;
                let ch = g.h / nodes.len().div_ceil(cols) as f32;
                return (0..nodes.len())
                    .map(|i| {
                        let x = g.x + cw * ((i % cols) as f32 + 0.5);
                        let y = g.y + ch * ((i / cols) as f32 + 0.5);
                        let w = (cw - 8.).clamp(4., 190.);
                        let h = (ch - 8.).clamp(4., 70.);
                        Area::new(x - w * 0.5, y - h * 0.5, w, h)
                    })
                    .collect();
            }
            result.push(a);
        }
        result
    }
    pub fn scroll(&mut self, slot: usize, delta: isize, visible: u16) {
        // Display the rest of a full-sized remote grid before requesting local history.
        let Some(pane) = self.mirror.pane(slot) else {
            return;
        };
        let screen = pane.terminal().screen();
        let remain = screen.scrollback();
        let max = screen.size().0.saturating_sub(visible);
        let local = self.vertical[slot].min(max);
        let offset = (remain + usize::from(local)).saturating_add_signed(delta);
        self.vertical[slot] = offset.min(usize::from(max)) as u16;
        let history = offset.saturating_sub(usize::from(max));
        if history != remain {
            self.mirror.scroll(slot, history as isize - remain as isize);
        }
    }
}
pub(crate) fn short(id: &str) -> String {
    id.chars().take(8).collect()
}

impl Preview {
    pub fn live_scroll(&mut self, delta: isize) {
        let Some(slot) = self.live.as_ref().and_then(|l| l.slot_for(self.selected)) else {
            return;
        };
        let Some((_, area)) = self.live_panes().into_iter().find(|(s, _)| *s == slot) else {
            return;
        };
        let zoom = self
            .live
            .as_ref()
            .map_or(self.zoom, |l| l.role_scale(self.selected, self.zoom));
        let visible = (((area.h - pane_heading(area) - 6.) / (18. * zoom)) as u16).max(1);
        if let Some(l) = &mut self.live {
            l.scroll(slot, delta, visible)
        }
    }
    pub fn observe(&mut self) {
        self.panes.clear();
        self.count = 0;
        self.replaying = false;
        self.stress = false;
        self.selected = 0;
        self.live = Some(Live::default());
    }
    pub fn ingest(&mut self, line: &str) -> Result<Change, dd_observer::Error> {
        let live = self.live.as_mut().ok_or(dd_observer::Error::UnknownPane)?;
        let first = live.mirror.graph().run.is_empty();
        let change = live.mirror.apply(line)?;
        if change == Change::Graph {
            live.tree.refresh(live.mirror.graph());
        }
        if first && change == Change::Graph {
            if let Some(split) = live.load_tiles() {
                self.split = split;
            }
            live.zoom = 1.;
            live.pan = (0., 0.);
            live.dragging = false;
        }
        match change {
            Change::Select(node) if node != self.selected => {
                self.selected = node;
                live.tree.selection(node);
                self.reveal_role();
            }
            Change::Graph | Change::Sessions => {
                for i in 0..8 {
                    if live.mirror.node(i).is_none()
                        || live.mirror.pane(i).is_some_and(|p| p.cursor() == 0)
                    {
                        live.horizontal[i] = 0;
                        live.vertical[i] = 0;
                    }
                }
            }
            _ => {}
        }
        Ok(change)
    }
    pub fn live_graph(&self) -> Area {
        let top = if self.swarm_index().is_none() {
            97.
        } else {
            197.
        };
        Area::new(14., top, self.boundary() - 28., self.height - top - 105.)
    }
    /// A compact provider tree. The large graph retains every dependency,
    /// including many-to-one edges that would be ambiguous here.
    pub fn swarm(&self) -> Vec<(usize, Area)> {
        let Some((tree, cols, start)) = self.swarm_index() else {
            return vec![];
        };
        tree.swarm
            .iter()
            .copied()
            .filter(|(_, x, _)| *x >= start && *x < start + cols)
            .map(|(i, x, y)| {
                (
                    i,
                    Area::new(
                        70. + (x - start) as f32 * 47.,
                        105. + y as f32 * 46.,
                        32.,
                        30.,
                    ),
                )
            })
            .collect()
    }
    pub fn roster_button(&self) -> Area {
        Area::new(self.width - 128., 61., 112., 27.)
    }
    /// Share the same cell between an agent awaiting input and its bound
    /// terminal. A second pane for one role must never hide another session.
    fn role_grid(&self) -> Vec<(usize, Area)> {
        let Some(l) = &self.live else { return vec![] };
        if !l.control || l.roster || l.mirror.graph().saved {
            return vec![];
        }
        let mut agents = l
            .mirror
            .graph()
            .nodes
            .iter()
            .enumerate()
            .filter(|(i, n)| !n.provider.is_empty() && (!l.single || self.selected == *i))
            .map(|(i, _)| i)
            .collect::<Vec<_>>();
        if l.visible(self.selected)
            .into_iter()
            .any(|s| !agents.iter().any(|&i| l.slot_for(i) == Some(s)))
        {
            return vec![];
        }
        let w = self.width - self.boundary() - 28.;
        l.pin_order(&mut agents, false);
        let auto = if w >= 494. && agents.len() > 1 { 2 } else { 1 };
        let cols = l.columns(agents.len(), w, self.height - 176., auto);
        let rows = agents.len().div_ceil(cols);
        if rows == 0 || rows > 4 || self.height - 176. < rows as f32 * 108. {
            return vec![];
        }
        let h = (self.height - 164.) / rows as f32;
        let width = w / cols as f32;
        agents
            .into_iter()
            .enumerate()
            .map(|(slot, i)| {
                (
                    i,
                    Area::new(
                        self.boundary() + 14. + (slot % cols) as f32 * width,
                        110. + (slot / cols) as f32 * h,
                        width - 7.,
                        h - 8.,
                    ),
                )
            })
            .collect()
    }
    pub fn role_cards(&self) -> Vec<(usize, Area)> {
        let Some(l) = &self.live else { return vec![] };
        self.role_grid()
            .into_iter()
            .filter(|(i, _)| l.slot_for(*i).is_none())
            .collect()
    }
    pub fn live_panes(&self) -> Vec<(usize, Area)> {
        let Some(l) = self.live.as_ref() else {
            return vec![];
        };
        let grid = self.role_grid();
        if !grid.is_empty() {
            return grid
                .into_iter()
                .filter_map(|(i, r)| l.slot_for(i).map(|s| (s, r)))
                .collect();
        }
        let slots = l.visible(self.selected);
        // Two side-by-side terminals in a narrow workbench leave less than
        // 30 visible columns per role. Stack them until the split is wider.
        let narrow = self.width - self.boundary();
        let columns = if slots.len() <= 1
            || (narrow < 450. && slots.len() <= 4)
            || (l.control && narrow < 730. && slots.len() == 2)
        {
            1
        } else {
            2
        };
        let columns = l.columns(slots.len(), narrow - 14., self.height - 151., columns);
        let rows = slots.len().div_ceil(columns).max(1);
        let w = (self.width - self.boundary() - 14.) / columns as f32;
        let h = (self.height - 151.) / rows as f32;
        slots
            .into_iter()
            .enumerate()
            .map(|(i, s)| {
                (
                    s,
                    Area::new(
                        self.boundary() + 10. + (i % columns) as f32 * w,
                        97. + (i / columns) as f32 * h,
                        w - 8.,
                        h - 8.,
                    ),
                )
            })
            .collect()
    }
    pub fn live_buttons(&self) -> [(Action, Area); 4] {
        let x = self.width - 350.;
        [
            (Action::Density, Area::new(x, 13., 98., 30.)),
            (Action::Count(1), Area::new(x + 106., 13., 104., 30.)),
            (Action::Contrast, Area::new(x + 218., 13., 63., 30.)),
            (Action::Language, Area::new(x + 289., 13., 45., 30.)),
        ]
    }
    pub fn live_hit(&self, x: f32, y: f32) -> Option<Action> {
        let live = self.live.as_ref()?;
        if y >= self.height - 47. {
            return self
                .live_tools()
                .into_iter()
                .find(|b| b.area.contains(x, y))
                .map(|b| Action::Live(b.tool));
        }
        if y > 56. && (self.boundary() - x).abs() < 7. {
            return Some(Action::Resize);
        }
        for (action, b) in self.live_buttons() {
            if b.contains(x, y) {
                return Some(action);
            }
        }
        if self.roster_button().contains(x, y) {
            return Some(Action::Roster);
        }
        for (i, b) in self.swarm() {
            if b.contains(x, y) {
                return Some(Action::Node(i));
            }
        }
        let panes = self.live_panes();
        {
            let cards = self.role_cards();
            for (node, a) in if cards.is_empty() && panes.is_empty() {
                self.members()
            } else {
                cards
            } {
                if a.contains(x, y) {
                    if live.roster
                        && live.tree.descendants[node] > 0
                        && Self::fold_area(a).contains(x, y)
                    {
                        return Some(Action::Live(Tool::Toggle(node)));
                    }
                    return Some(Action::Node(node));
                }
            }
        }
        for (slot, area) in panes {
            if area.contains(x, y) {
                return Some(Action::Pane(slot));
            }
        }
        if !self.live_graph().contains(x, y) {
            return None;
        }
        live.nodes(self.live_graph().inset(10.))
            .iter()
            .position(|n| n.contains(x, y))
            .map(Action::Node)
    }
    /// Returns a selection event only for an explicit local pick. Programmatic
    /// selections from the PC never echo back on the wire.
    pub fn local_pick(&mut self, a: Action) -> Option<usize> {
        if let Action::Live(tool) = a {
            return self.live_tool(tool);
        }
        let live = self.live.as_mut()?;
        let index = match a {
            Action::Node(i) if i < live.mirror.graph().nodes.len() => {
                self.focus = Focus::Canvas;
                i
            }
            Action::Pane(slot) => {
                self.focus = Focus::Terminals;
                live.mirror.node(slot)?
            }
            Action::Roster => {
                live.roster = !live.roster;
                self.focus = Focus::Canvas;
                return None;
            }
            Action::Count(_) => {
                live.roster = false;
                live.single = !live.single;
                return None;
            }
            Action::Density => {
                live.compact = !live.compact;
                return None;
            }
            Action::Language => {
                self.english = !self.english;
                if !cfg!(test) {
                    crate::prefs::set_english(self.english);
                }
                return None;
            }
            Action::Contrast => {
                self.contrast = !self.contrast;
                return None;
            }
            _ => return None,
        };
        if live.roster && live.slot_for(index).is_some() {
            live.roster = false;
        }
        self.selected = index;
        live.tree.selection(index);
        self.reveal_role();
        Some(index)
    }
    fn reveal_role(&mut self) {
        let g = self.live_graph().inset(10.);
        let Some(l) = &mut self.live else { return };
        if l.zoom <= 1. {
            return;
        }
        let Some(a) = l.nodes(g).get(self.selected).copied() else {
            return;
        };
        let dx = a.x + a.w * 0.5;
        let dy = a.y + a.h * 0.5;
        if !g.inset(10.).contains(dx, dy) {
            l.pan.0 += g.x + g.w * 0.5 - dx;
            l.pan.1 += g.y + g.h * 0.5 - dy;
            l.bound(g);
        }
    }
    pub fn live_cycle(&self, delta: isize) -> Option<Action> {
        let l = self.live.as_ref()?;
        if l.roster {
            let members = l.order(self.selected);
            if members.is_empty() {
                return None;
            }
            let index = members
                .iter()
                .position(|&j| j == self.selected)
                .map_or(0, |i| {
                    (i as isize + delta).rem_euclid(members.len() as isize) as usize
                });
            return Some(Action::Node(members[index]));
        }
        let mut slots: Vec<_> = l.mirror.slots().collect();
        l.pin_order(&mut slots, true);
        if self.focus == Focus::Terminals && !slots.is_empty() {
            let pos = slots
                .iter()
                .position(|&s| l.mirror.node(s) == Some(self.selected));
            let i = pos.map_or(0, |v| {
                (v as isize + delta).rem_euclid(slots.len() as isize) as usize
            });
            return Some(Action::Pane(slots[i]));
        }
        let n = l.mirror.graph().nodes.len();
        (n > 0)
            .then(|| Action::Node((self.selected as isize + delta).rem_euclid(n as isize) as usize))
    }
}

pub fn pane_heading(area: Area) -> f32 {
    if area.h < 85. { 21. } else { 32. }
}

#[cfg(test)]
mod tests {
    use super::*;
    const GRAPH: &str = "G\t72\t74\t3\t1\t61\t41\t63\t73\t0\t0\t62\t-\t-\t64\t44\t63\t73\t240\t0\t65\t61\t-\t66\t46\t63\t73\t240\t0\t-\t-\t-\t0\t1\t4c";
    fn app() -> Preview {
        let mut m = Preview::new();
        m.observe();
        m.live.as_mut().unwrap().control = true;
        m.ingest(GRAPH).unwrap();
        m.layout(1360., 892.);
        m
    }
    #[test]
    fn layouts_preserve_terminal_bindings_and_size_per_role() {
        let mut m = app();
        m.ingest("B\t5\t1\t1\t73\t63\t70\t17\t0").unwrap();
        m.ingest("B\t0\t1\t0\t61\t62\t70\t17\t0").unwrap();
        assert_eq!(m.local_pick(Action::Pane(5)), Some(1));
        let target = m
            .live
            .as_ref()
            .unwrap()
            .mirror
            .pane(5)
            .unwrap()
            .target()
            .clone();
        for t in [Tool::Layout, Tool::Pin, Tool::Font(1)] {
            let b = m
                .live_tools()
                .into_iter()
                .find(|b| b.tool == t)
                .unwrap()
                .area;
            let click = m.live_hit(b.x + 8., b.y + 5.).unwrap();
            assert_eq!(click, Action::Live(t));
            assert_eq!(m.local_pick(click), None);
        }
        let layout = m.live_panes();
        assert_eq!(layout[0].0, 5);
        assert_eq!(layout[0].1.x, layout[1].1.x);
        let l = m.live.as_ref().unwrap();
        assert!(l.role_scale(1, 1.) > 1.);
        assert_eq!(l.role_scale(0, 1.), 1.);
        assert_eq!(l.mirror.pane(5).unwrap().target(), &target);
        m.local_pick(Action::Live(Tool::Layout));
        let layout = m.live_panes();
        assert_eq!(layout[0].1.y, layout[1].1.y);
        m.local_pick(Action::Live(Tool::Reset));
        assert_eq!(m.live.as_ref().unwrap().role_scale(1, 1.), 1.);
        assert_eq!(m.selected, 1);
    }
    #[test]
    fn filtered_roster_collapses_without_mutating_run_or_losing_selection() {
        let mut m = app();
        m.local_pick(Action::Roster);
        let first = m.members()[0].1;
        let click = m.live_hit(first.x + 8., first.y + 5.).unwrap();
        assert_eq!(click, Action::Live(Tool::Toggle(0)));
        assert_eq!(m.local_pick(click), None);
        assert_eq!(m.members().len(), 2);
        assert_eq!(m.live.as_ref().unwrap().mirror.graph().edges.len(), 1);
        m.ingest("S\t1").unwrap();
        assert_eq!(m.members().len(), 3);
        for _ in 0..5 {
            m.local_pick(Action::Live(Tool::Filter));
        }
        assert_eq!(m.members().iter().map(|(i, _)| *i).collect::<Vec<_>>(), [1]);
        assert_eq!(m.local_pick(Action::Live(Tool::Parent)), Some(0));
        assert_eq!(m.members().len(), 3);
        let cycle = GRAPH.replacen("\t62\t-\t-", "\t62\t64\t-", 1);
        m.ingest(&cycle).unwrap();
        assert_eq!(m.members().len(), 3);
        m.local_pick(Action::Live(Tool::Fold));
        assert_eq!(m.members().len(), 2);
    }
    #[test]
    fn viewport_follows_selected_node_after_graph_zoom() {
        let mut m = app();
        m.live.as_mut().unwrap().zoom = 4.;
        m.ingest("S\t2").unwrap();
        let area = m.live_graph().inset(10.);
        let node = m.live.as_ref().unwrap().nodes(area)[2];
        assert!(area.contains(node.x + node.w / 2., node.y + node.h / 2.))
    }
    #[test]
    fn graph_zoom_keeps_the_selected_role_under_the_pointer() {
        let mut m = Preview::new();
        m.observe();
        m.ingest(GRAPH).unwrap();
        m.layout(1220., 860.);
        let bounds = m.live_graph().inset(10.);
        let l = m.live.as_mut().unwrap();
        let a = l.nodes(bounds)[1];
        let (x, y) = (a.x + a.w * 0.5, a.y + a.h * 0.5);
        l.cursor = (x, y);
        l.zoom_at(bounds, true);
        let z = l.nodes(bounds)[1];
        assert!(z.w > a.w && z.contains(x, y));
        assert_eq!(m.live_hit(x, y), Some(Action::Node(1)));
        let other = GRAPH.replacen("G\t72", "G\t74", 1);
        assert!(m.ingest(&other).is_err());
        // The service issues a RESET before attaching a different run.
        m.observe();
        m.ingest(&other).unwrap();
        assert_eq!(m.live.as_ref().unwrap().zoom, 1.);
    }
    #[test]
    fn live_terminal_does_not_replace_waiting_siblings() {
        let mut m = Preview::new();
        m.observe();
        m.live.as_mut().unwrap().control = true;
        m.ingest(GRAPH).unwrap();
        m.layout(1220., 860.);
        let cells = m.role_cards();
        assert_eq!(cells.len(), 3);
        m.ingest("B\t5\t1\t1\t73\t63\t70\t17\t0").unwrap();
        assert_eq!(m.role_cards().len(), 2);
        let (slot, pane) = m.live_panes()[0];
        assert_eq!(slot, 5);
        assert_eq!(pane.x, cells[1].1.x);
        let a = cells[2].1;
        let click = m.live_hit(a.x + 15., a.y + 10.).unwrap();
        assert_eq!(m.local_pick(click), Some(2));
        assert_eq!(m.live_panes()[0].0, 5);
        let click = m.live_hit(pane.x + 15., pane.y + 10.).unwrap();
        assert_eq!(m.local_pick(click), Some(1));
    }
    #[test]
    fn clicks_and_pc_selection_follow_the_bound_role_not_the_slot_number() {
        let mut m = Preview::new();
        m.observe();
        m.ingest(GRAPH).unwrap();
        m.ingest("B\t5\t1\t1\t73\t63\t70\t17\t0").unwrap();
        let (slot, area) = m.live_panes()[0];
        assert_eq!(slot, 5);
        let click = m.live_hit(area.x + 8., area.y + 8.).unwrap();
        assert_eq!(m.local_pick(click), Some(1));
        assert_eq!(m.focus, Focus::Terminals);
        assert_eq!(m.ingest("S\t0"), Ok(Change::Select(0)));
        assert_eq!(m.local_pick(Action::Count(1)), None);
        assert!(m.live_panes().is_empty());
        let node = m.live.as_ref().unwrap().nodes(m.live_graph().inset(10.))[1];
        let click = m.live_hit(node.x + 2., node.y + 2.).unwrap();
        assert_eq!(m.local_pick(click), Some(1));
        assert_eq!(m.live_panes()[0].0, 5);
        assert_eq!(m.focus, Focus::Canvas);
        m.ingest("U\t5\t2").unwrap();
        assert_eq!(m.local_pick(Action::Pane(5)), None);
        assert!(m.live_panes().is_empty());
    }
    #[test]
    fn wheel_has_no_dead_zone_when_the_terminal_already_fits() {
        let mut m = Preview::new();
        m.observe();
        m.ingest(GRAPH).unwrap();
        m.ingest("B\t0\t1\t0\t73\t63\t30\t6\t0").unwrap();
        m.ingest(&format!(
            "P\t0\t1\t0\t1\trunning\t0\t0\t{}",
            "410d0a".repeat(24)
        ))
        .unwrap();
        m.live_scroll(3);
        let offset = |m: &Preview| {
            m.live
                .as_ref()
                .unwrap()
                .mirror
                .pane(0)
                .unwrap()
                .terminal()
                .screen()
                .scrollback()
        };
        assert_eq!(offset(&m), 3);
        m.live_scroll(-5);
        assert_eq!(offset(&m), 0);
    }
    #[test]
    fn saved_canvas_neighbors_include_incoming_and_outgoing_edges() {
        let mut m = Preview::new();
        m.observe();
        m.ingest(&GRAPH.replacen('G', "F", 1)).unwrap();
        assert_eq!(m.members().len(), 3);
        m.local_pick(Action::Count(1));
        assert_eq!(m.members().len(), 2);
        m.ingest("S\t1").unwrap();
        assert_eq!(m.members().len(), 2);
        m.ingest("S\t2").unwrap();
        assert_eq!(m.members().len(), 1);
        assert!(m.live_panes().is_empty());
    }
}
