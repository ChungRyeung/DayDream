//! Geometry and selection shared by the native canvas and observer panes.
#![forbid(unsafe_code)]
use crate::model::{Action, Area, Focus, Preview};
use dd_observer::stream::{Change, Mirror};
mod controls;
mod tree;
pub(crate) use controls::Tool;

/// Live graph coordinates and port anchors use the canvas' 216/70/28 DIP
/// node geometry. The observer transmits one edge per predecessor and joins
/// parallel port labels. Keep a display index without changing execution order.
const NODE_WIDTH: f32 = 216.;
#[derive(Default)]
pub(crate) struct Wiring {
    pub delivered: std::collections::HashSet<(usize, usize, usize, usize)>,
    pub rows: Vec<[Vec<String>; 2]>,
    pub links: Vec<(usize, usize, usize, usize)>,
    pub extents: (f32, f32, f32, f32),
    overlap: bool,
}
impl Wiring {
    fn build(graph: &dd_observer::stream::Graph) -> Self {
        let mut rows = vec![[Vec::<String>::new(), Vec::<String>::new()]; graph.nodes.len()];
        let mut links = Vec::with_capacity(graph.edges.len());
        let mut delivered = std::collections::HashSet::new();
        let mut index = std::collections::HashMap::new();
        let mut port = |node: usize, side: usize, label: &str| {
            let list = &mut rows[node][side];
            *index
                .entry((node, side, label.to_owned()))
                .or_insert_with(|| {
                    list.push(label.to_owned());
                    list.len() - 1
                })
        };
        for edge in &graph.edges {
            for label in edge.label.split(" · ").take(16) {
                let hit = label.starts_with("✓ ");
                let label = label.strip_prefix("✓ ").unwrap_or(label);
                let (src, dst) = label.split_once(" → ").unwrap_or((label, label));
                let link = (
                    edge.from,
                    port(edge.from, 1, src),
                    edge.to,
                    port(edge.to, 0, dst),
                );
                if hit {
                    delivered.insert(link);
                }
                links.push(link);
            }
        }
        let mut result = Self {
            delivered,
            rows,
            links,
            ..Self::default()
        };
        let mut left = f32::MAX;
        let mut top = f32::MAX;
        let mut right = f32::MIN;
        let mut bottom = f32::MIN;
        for (i, n) in graph.nodes.iter().enumerate() {
            // Check static collisions once per snapshot instead of per frame.
            result.overlap |= graph.nodes[..i].iter().enumerate().any(|(j, b)| {
                (n.x - b.x).abs() < NODE_WIDTH as i32
                    && n.y < b.y + result.height(j) as i32
                    && b.y < n.y + result.height(i) as i32
            });
            left = left.min(n.x as f32);
            top = top.min(n.y as f32);
            right = right.max(n.x as f32 + NODE_WIDTH);
            bottom = bottom.max(n.y as f32 + result.height(i));
        }
        result.extents = (left, top, right - left, bottom - top);
        result
    }
    fn height(&self, i: usize) -> f32 {
        let [ins, outs] = &self.rows[i];
        84. + 28. * ins.len().max(outs.len()).clamp(1, 8) as f32
    }
    pub fn anchor(rect: Area, side: usize, row: usize) -> (f32, f32) {
        let k = rect.w / NODE_WIDTH;
        (
            rect.x + side as f32 * rect.w,
            rect.y + ((83. + 28. * row.min(7) as f32) * k).min(rect.h * 0.9),
        )
    }
    pub fn fit(&self, g: Area) -> f32 {
        (g.w / self.extents.2.max(1.))
            .min(g.h / self.extents.3.max(1.))
            .clamp(0.00001, 1.)
    }
}

#[derive(Default)]
pub(crate) struct Live {
    pub wiring: Wiring,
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
    #[cfg(windows)]
    pub(crate) fn set_tile_layout(&mut self, layout: u8) {
        self.tiles.layout = layout.min(2);
    }
    #[cfg(windows)]
    pub(crate) fn tile_mode(&self) -> u8 {
        self.tiles.layout
    }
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
    /// The execution view usually has a narrow horizontal viewport. Don't
    /// let the unused letterbox above and below a wide run pan into view.
    fn bounded(&self, g: Area) -> (f32, f32) {
        let z = self.zoom.max(1.);
        let k = self.wiring.fit(g);
        let regular = !self.compact && !self.wiring.overlap && k * NODE_WIDTH >= 12.;
        let limit = |size: f32, span: f32, pan: f32| {
            let center = (1. - z) * size * 0.5;
            let travel = if regular {
                (span * k * z - size).max(0.) * 0.5
            } else {
                -center
            };
            pan.clamp(center - travel, center + travel)
        };
        (
            limit(g.w, self.wiring.extents.2, self.pan.0),
            limit(g.h, self.wiring.extents.3, self.pan.1),
        )
    }
    pub fn bound(&mut self, g: Area) {
        self.pan = self.bounded(g);
    }
    pub fn nodes(&self, g: Area) -> Vec<Area> {
        let mut rects = self.original(g);
        let k = self.zoom.max(1.);
        let pan = self.bounded(g);
        for a in &mut rects {
            a.x = g.x + (a.x - g.x) * k + pan.0;
            a.y = g.y + (a.y - g.y) * k + pan.1;
            a.w *= k;
            a.h *= k;
        }
        rects
    }
    /// Preserve the editor's left-to-right wiring. A zoomed viewport can pan
    /// through a wide graph without silently replacing it by a different DAG.
    fn original(&self, g: Area) -> Vec<Area> {
        let nodes = &self.mirror.graph().nodes;
        if nodes.is_empty() {
            return vec![];
        }
        let (x, y, w, h) = self.wiring.extents;
        let k = self.wiring.fit(g);
        let origin = (g.x + (g.w - w * k) * 0.5, g.y + (g.h - h * k) * 0.5);
        if self.compact || self.wiring.overlap || k * NODE_WIDTH < 12. {
            let cols = ((nodes.len() as f32 * g.w / g.h.max(1.) * 0.5).sqrt().ceil() as usize)
                .clamp(1, nodes.len());
            let cw = g.w / cols as f32;
            let ch = g.h / nodes.len().div_ceil(cols) as f32;
            return (0..nodes.len())
                .map(|i| {
                    let x = g.x + cw * ((i % cols) as f32 + 0.5);
                    let y = g.y + ch * ((i / cols) as f32 + 0.5);
                    let k = ((cw - 12.) / NODE_WIDTH)
                        .min((ch - 12.) / self.wiring.height(i))
                        .clamp(0.015, 1.);
                    let w = NODE_WIDTH * k;
                    let h = self.wiring.height(i) * k;
                    Area::new(x - w * 0.5, y - h * 0.5, w, h)
                })
                .collect();
        }
        nodes
            .iter()
            .enumerate()
            .map(|(i, n)| {
                Area::new(
                    origin.0 + (n.x as f32 - x) * k,
                    origin.1 + (n.y as f32 - y) * k,
                    NODE_WIDTH * k,
                    self.wiring.height(i) * k,
                )
            })
            .collect()
    }
    pub fn center(&mut self, g: Area, index: usize) {
        self.bound(g);
        if let Some(node) = self.nodes(g).get(index) {
            self.pan.0 += g.x + g.w * 0.5 - (node.x + node.w * 0.5);
            self.pan.1 += g.y + g.h * 0.5 - (node.y + node.h * 0.5);
            self.bound(g);
        }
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
        let visible =
            (((area.h - pane_heading(area) - pane_footer(area) - 6.) / (18. * zoom)) as u16).max(1);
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
        self.split = 0.48;
    }
    pub fn ingest(&mut self, line: &str) -> Result<Change, dd_observer::Error> {
        let live = self.live.as_mut().ok_or(dd_observer::Error::UnknownPane)?;
        let first = live.mirror.graph().run.is_empty();
        let change = live.mirror.apply(line)?;
        if change == Change::Graph {
            live.tree.refresh(live.mirror.graph());
            live.wiring = Wiring::build(live.mirror.graph());
        }
        if first && change == Change::Graph {
            if let Some(split) = live.load_tiles() {
                self.split = split;
            }
            if live.control
                && let Some(v) = crate::layouts::active()
            {
                self.split = v.split as f32 / 100.;
                live.tiles.layout = v.mode;
            }
            live.zoom = 1.;
            live.pan = (0., 0.);
            live.dragging = false;
        }
        let initial_layout =
            first && change == Change::Graph && live.control && !live.mirror.graph().saved;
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
        if initial_layout {
            let g = self.live_graph().inset(10.);
            if let Some(l) = &mut self.live
                && g.w >= 240.
                && g.h >= 220.
                && !l.wiring.overlap
                && l.wiring.extents.2 > 660.
            {
                l.zoom = (0.73 / l.wiring.fit(g)).clamp(1., 6.);
                l.center(g, self.selected)
            }
        }
        Ok(change)
    }
    pub fn live_graph(&self) -> Area {
        let top = match self.swarm_index() {
            None => 97.,
            Some((tree, ..)) if tree.swarm.iter().any(|&(_, _, row)| row != 0) => 199.,
            Some(_) => 151.,
        };
        Area::new(
            self.canvas_left(),
            top,
            self.width * self.split - 5.,
            self.height - top - 89.,
        )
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
                        self.canvas_left() + 60. + (x - start) as f32 * 49.,
                        104. + y as f32 * 46.,
                        34.,
                        34.,
                    ),
                )
            })
            .collect()
    }
    pub fn zoom_controls(&self) -> Vec<(Tool, Area)> {
        let g = self.live_graph();
        if g.w < 177. || g.h < 125. {
            return vec![];
        }
        let mut x = g.x + g.w - 164.;
        [
            (Tool::GraphZoom(-1), 32.),
            (Tool::GraphZoom(0), 58.),
            (Tool::GraphZoom(1), 32.),
            (Tool::GraphFit, 33.),
        ]
        .into_iter()
        .map(|(tool, w)| {
            let r = Area::new(x, g.y + g.h - 41., w, 32.);
            x += w;
            (tool, r)
        })
        .collect()
    }
    pub fn minimap(&self) -> Option<Area> {
        let g = self.live_graph();
        let l = self.live.as_ref()?;
        (g.w >= 324. && g.h >= 240. && l.zoom > 1.).then(|| {
            Area::new(
                g.x + 9.,
                g.y + g.h - 85.,
                (g.w * 0.26).clamp(105., 154.),
                76.,
            )
        })
    }
    pub fn graph_tool(&self, x: f32, y: f32) -> Option<Tool> {
        if self.live.as_ref()?.mirror.graph().nodes.is_empty() {
            return None;
        }
        if let Some(map) = self.minimap().filter(|map| map.contains(x, y)) {
            let r = map.inset(5.);
            let axis = |pos: f32, size: f32| ((pos / size).clamp(0., 1.) * 1000.) as u16;
            return Some(Tool::Map(axis(x - r.x, r.w), axis(y - r.y, r.h)));
        }
        self.zoom_controls()
            .into_iter()
            .find(|(_, r)| r.contains(x, y))
            .map(|(tool, _)| tool)
    }
    pub fn pane_solo(area: Area) -> Option<Area> {
        (area.w >= 190. && area.h >= 108.).then(|| {
            Area::new(
                area.x + area.w - 32.,
                area.y + 5.,
                26.,
                pane_heading(area) - 10.,
            )
        })
    }
    pub fn pane_float(&self, index: usize, area: Area) -> Option<Area> {
        let l = self.live.as_ref()?;
        (index == self.selected
            && l.control
            && l.slot_for(index).is_some()
            && pane_footer(area) > 0.
            && area.w > 205.)
            .then(|| Area::new(area.x + area.w - 81., area.y + area.h - 32., 73., 25.))
    }
    pub fn roster_button(&self) -> Area {
        Area::new(self.cli_left() + self.cli_width() - 128., 61., 112., 27.)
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
        let w = self.cli_width() - 10.;
        l.pin_order(&mut agents, false);
        let auto = if w >= 476. && agents.len() > 1 { 2 } else { 1 };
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
                        self.cli_left() + 12. + (slot % cols) as f32 * width,
                        110. + (slot / cols) as f32 * h,
                        width - 10.,
                        h - 10.,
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
        let narrow = self.cli_width();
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
        let w = (self.cli_width() - 14.) / columns as f32;
        let h = (self.height - 151.) / rows as f32;
        slots
            .into_iter()
            .enumerate()
            .map(|(i, s)| {
                (
                    s,
                    Area::new(
                        self.cli_left() + 10. + (i % columns) as f32 * w,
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
        if let Some(tool) = self.graph_tool(x, y) {
            return Some(Action::Live(tool));
        }
        let panes = self.live_panes();
        {
            let cards = self.role_cards();
            let show_zoom = !cards.is_empty();
            for (node, a) in if cards.is_empty() && panes.is_empty() {
                self.members()
            } else {
                cards
            } {
                if a.contains(x, y) {
                    if show_zoom && Self::pane_solo(a).is_some_and(|b| b.contains(x, y)) {
                        return Some(Action::Live(Tool::Solo(node)));
                    }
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
                let node = live.mirror.node(slot)?;
                if Self::pane_solo(area).is_some_and(|r| r.contains(x, y)) {
                    return Some(Action::Live(Tool::Solo(node)));
                }
                if self
                    .pane_float(node, area)
                    .is_some_and(|r| r.contains(x, y))
                {
                    return Some(Action::Live(Tool::Float));
                }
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
                live.pan = (0., 0.);
                if live.control
                    && let Some(v) = crate::layouts::active()
                {
                    self.split = v.split as f32 / 100.;
                    live.tiles.layout = v.mode;
                }
                live.zoom = 1.;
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
    pub(crate) fn reveal_role(&mut self) {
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
        if !g.inset(10.).contains(dx, dy)
            || (a.w <= g.w && (a.x < g.x || a.x + a.w > g.x + g.w))
            || (a.h <= g.h && (a.y < g.y || a.y + a.h > g.y + g.h))
        {
            l.center(g, self.selected);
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
    if area.h < 85. {
        21.
    } else if area.h < 160. {
        32.
    } else {
        40.
    }
}
pub fn pane_footer(area: Area) -> f32 {
    if area.h >= 202. { 39. } else { 0. }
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
    fn live_canvas_preserves_parallel_ports_and_horizontal_coordinates() {
        let mut m = Preview::new();
        m.observe();
        m.live.as_mut().unwrap().control = true;
        m.layout(1260., 860.);
        let ports = "patch → patches · plan · workspace";
        let encoded = ports
            .as_bytes()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>();
        let graph = GRAPH
            .replace("\t240\t0\t-\t-\t-", "\t870\t0\t-\t-\t-")
            .replace("\t1\t4c", &format!("\t1\t{encoded}"));
        m.ingest(&graph).unwrap();
        let bounds = m.live_graph().inset(10.);
        let live = m.live.as_ref().unwrap();
        let nodes = live.nodes(bounds);
        assert_eq!(live.wiring.rows[0][1], ["patch", "plan", "workspace"]);
        assert_eq!(live.wiring.rows[1][0], ["patches", "plan", "workspace"]);
        assert_eq!(live.wiring.links.len(), 3);
        assert!(nodes[0].x < nodes[1].x && nodes[1].x < nodes[2].x);
        assert!((nodes[0].w - 216. * 0.73).abs() < 0.1);
        assert!(Wiring::anchor(nodes[1], 0, 2).1 > Wiring::anchor(nodes[1], 0, 0).1);
        assert!(m.minimap().is_some());
        let map = m.minimap().unwrap();
        let action = m.live_hit(map.x + map.w - 5., map.y + 5.).unwrap();
        assert!(matches!(action, Action::Live(Tool::Map(..))));
        assert_eq!(m.local_pick(action), None);
        assert_eq!(m.selected, 0);
        assert!(m.live.as_ref().unwrap().pan.0 < 0.);
        for (tool, b) in m.zoom_controls() {
            let hit = m.live_hit(b.x + 8., b.y + 8.).unwrap();
            assert_eq!(hit, Action::Live(tool));
            assert_eq!(m.local_pick(hit), None);
        }
        assert_eq!(m.live.as_ref().unwrap().zoom, 1.);
        assert!(m.minimap().is_none());
        assert_eq!(m.live.as_ref().unwrap().mirror.graph().edges.len(), 1);
    }

    #[test]
    fn solo_buttons_keep_live_and_pending_roles_bound_to_node_ids() {
        let mut m = app();
        m.ingest("B\t5\t1\t1\t73\t63\t70\t17\t0").unwrap();
        let hit = |m: &Preview, b: Area| m.live_hit(b.x + 6., b.y + 6.).unwrap();
        let zoom = |m: &Preview, r: Area| hit(m, Preview::pane_solo(r).unwrap());
        assert_eq!(m.local_pick(zoom(&m, m.live_panes()[0].1)), Some(1));
        assert!(m.role_cards().is_empty());
        let (slot, pane) = m.live_panes()[0];
        assert_eq!(slot, 5);
        assert_eq!(
            hit(&m, m.pane_float(1, pane).unwrap()),
            Action::Live(Tool::Float)
        );
        assert_eq!(m.local_pick(zoom(&m, pane)), Some(1));
        let (n, b) = m.role_cards()[1];
        assert_eq!(m.local_pick(zoom(&m, b)), Some(n));
        assert_eq!(m.role_cards().len(), 1);
        assert!(m.live_panes().is_empty());
        assert_eq!(m.live.as_ref().unwrap().mirror.node(5), Some(1));
        assert!(!m.live.as_ref().unwrap().typing);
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
