//! Local-only terminal arrangement. No terminal output, project paths or user
//! input are stored. A presentation action never launches or writes to a CLI.
use super::{Action, Area, Live, Preview};
use std::hash::{DefaultHasher, Hash, Hasher};
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum Tool {
    GraphZoom(i8),
    GraphFit,
    Map(u16, u16),
    Solo(usize),
    Layout,
    Pin,
    Font(i8),
    Reset,
    Float,
    Attention,
    Filter,
    Toggle(usize),
    Fold,
    Page(isize),
    Parent,
}
#[derive(Default)]
pub(super) struct Tiles {
    pub(super) layout: u8,
    run: u64,
    keys: Vec<u64>,
    pin: Option<u64>,
    fonts: std::collections::BTreeMap<u64, u8>,
}

fn key(s: &str) -> u64 {
    let mut h = DefaultHasher::new();
    s.hash(&mut h);
    h.finish()
}
impl Tiles {
    fn decode(v: &str, run: u64, keys: Vec<u64>) -> Self {
        let mut me = Self {
            run,
            keys,
            ..Self::default()
        };
        if let Ok(data) = serde_json::from_str::<serde_json::Value>(v) {
            if let Some(mode @ 0..=2) = data["layout"].as_u64() {
                me.layout = mode as u8
            }
            if data["run"].as_u64() == Some(run) {
                me.pin = data["pin"].as_u64().filter(|k| me.keys.contains(k));
                if let Some(list) = data["fonts"].as_array() {
                    for row in list.iter().take(me.keys.len()) {
                        if let (Some(k), Some(px @ 10..=24)) = (row[0].as_u64(), row[1].as_u64())
                            && me.keys.contains(&k)
                        {
                            me.fonts.insert(k, px as u8);
                        }
                    }
                }
            }
        }
        me
    }
    fn encode(&self, split: f32) -> String {
        let fonts: Vec<_> = self.fonts.iter().collect();
        serde_json::json!({"layout":self.layout,"split":(split*100.).round() as u32,"run":self.run,"pin":self.pin,"fonts":fonts}).to_string()
    }
    fn size(&self, i: usize) -> Option<u8> {
        self.keys.get(i).and_then(|k| self.fonts.get(k)).copied()
    }
    fn pin(&self, i: usize) -> bool {
        self.pin.is_some() && self.keys.get(i) == self.pin.as_ref()
    }
}
impl Live {
    pub(super) fn load_tiles(&mut self) -> Option<f32> {
        let graph = self.mirror.graph();
        let keys = graph.nodes.iter().map(|n| key(&n.id)).collect();
        let data = if self.control && !cfg!(test) {
            crate::prefs::load("terminals").unwrap_or_default()
        } else {
            String::new()
        };
        self.tiles = Tiles::decode(&data, key(&graph.run), keys);
        serde_json::from_str::<serde_json::Value>(&data).ok()?["split"]
            .as_u64()
            .filter(|n| (28..=70).contains(n))
            .map(|n| n as f32 / 100.)
    }
    pub(crate) fn persist(&self, split: f32) {
        if self.control && self.tiles.run != 0 && !cfg!(test) {
            crate::prefs::save("terminals", &self.tiles.encode(split));
            crate::layouts::resized((split * 100.).round() as u8, self.tile_mode());
        }
    }
    pub(crate) fn pinned(&self, i: usize) -> bool {
        self.tiles.pin(i)
    }
    pub(crate) fn role_scale(&self, i: usize, base: f32) -> f32 {
        self.tiles.size(i).map_or(base, |px| f32::from(px) / 12.5)
    }
    pub(super) fn pin_order(&self, roles: &mut [usize], slots: bool) {
        if self.tiles.pin.is_some()
            && let Some(at) = roles.iter().position(|&i| {
                let node = if slots { self.mirror.node(i) } else { Some(i) };
                node.is_some_and(|j| self.pinned(j))
            })
        {
            roles[..=at].rotate_right(1)
        }
    }
    pub(super) fn columns(&self, n: usize, width: f32, height: f32, auto: usize) -> usize {
        let n = n.max(1);
        match self.tiles.layout {
            1 => n.div_ceil(((height / 92.) as usize).max(1)),
            2 => n.min(((width / 196.) as usize).max(1)),
            _ => auto,
        }
        .clamp(1, n)
    }
}
pub(crate) struct Item {
    pub tool: Tool,
    pub area: Area,
    pub label: String,
    pub active: bool,
}
impl Preview {
    pub(crate) fn live_tools(&self) -> Vec<Item> {
        use Tool::*;
        let Some(l) = &self.live else { return vec![] };
        let graph = l.mirror.graph();
        let Some(n) = graph.nodes.get(self.selected) else {
            return vec![];
        };
        if graph.saved {
            return vec![];
        }
        let mut row = Vec::new();
        let mut x = 14.;
        let compact = self.width < 685.;
        let mut button = |tool, w: f32, label: String, active| {
            if x + w <= self.width - 10. {
                row.push(Item {
                    tool,
                    area: Area::new(x, self.height - 37., w, 27.),
                    label,
                    active,
                });
                x += w + 6.;
            }
        };
        if l.roster {
            let order = l.order(self.selected);
            let start = self.first_member(&order);
            let end = (start + self.span()).min(order.len());
            let label = l.tree.filter.name(self, graph);
            button(
                Filter,
                117.,
                format!("{label}  ▸"),
                l.tree.filter != super::tree::Filter::All,
            );
            let folded = !l.tree.hidden.is_empty();
            button(
                Fold,
                if compact { 75. } else { 93. },
                if folded {
                    self.tr("모두 펴기", "Expand")
                } else {
                    self.tr("모두 접기", "Collapse")
                }
                .into(),
                folded,
            );
            button(Page(-1), 33., "‹".into(), false);
            button(Page(1), 90., format!("{end}/{}  ›", order.len()), false);
            if l.tree.parent[self.selected].is_some() {
                button(Parent, 70., self.tr("↑ 상위", "↑ Lead").into(), false)
            }
        } else {
            let label = match l.tiles.layout {
                1 => self.tr("세로", "Rows"),
                2 => self.tr("가로", "Columns"),
                _ => self.tr("격자", "Grid"),
            };
            button(
                Layout,
                if compact { 75. } else { 90. },
                format!("{label}  ▸"),
                l.tiles.layout != 0,
            );
            if !n.provider.is_empty() || l.slot_for(self.selected).is_some() {
                let pinned = l.pinned(self.selected);
                button(
                    Pin,
                    61.,
                    if pinned {
                        self.tr("해제", "Unpin")
                    } else {
                        self.tr("고정", "Pin")
                    }
                    .into(),
                    pinned,
                );
                if l.control && l.slot_for(self.selected).is_some() {
                    button(
                        Float,
                        if compact { 56. } else { 73. },
                        self.tr("분리", "Float").into(),
                        false,
                    );
                }
                button(Font(-1), 39., "A−".into(), false);
                button(
                    Font(1),
                    if compact { 39. } else { 65. },
                    if compact {
                        "A+".into()
                    } else {
                        format!("A+  {:.0}", l.role_scale(self.selected, self.zoom) * 12.5)
                    },
                    false,
                );
            }
            button(
                Reset,
                if compact { 37. } else { 71. },
                if compact {
                    "↺"
                } else {
                    self.tr("초기화", "Reset")
                }
                .into(),
                false,
            );
        }
        if !l.tree.alerts.is_empty() {
            button(
                Attention,
                if compact { 61. } else { 117. },
                format!(
                    "{} {}",
                    if compact {
                        "!"
                    } else {
                        self.tr("확인 필요", "Attention")
                    },
                    l.tree.alerts.len()
                ),
                true,
            )
        }
        row
    }
    pub(super) fn live_tool(&mut self, tool: Tool) -> Option<usize> {
        use Tool::*;
        let canvas = self.live_graph().inset(10.);
        let span = self.span();
        let i = self.selected;
        let l = self.live.as_mut()?;
        let graph = l.mirror.graph();
        let n = graph.nodes.get(i)?;
        match tool {
            GraphZoom(0) => {
                l.zoom = (1. / l.wiring.fit(canvas)).clamp(1., 6.);
                l.center(canvas, i);
                return None;
            }
            GraphZoom(direction) => {
                l.cursor = (canvas.x + canvas.w * 0.5, canvas.y + canvas.h * 0.5);
                l.zoom_at(canvas, direction > 0);
                return None;
            }
            GraphFit => {
                l.zoom = 1.;
                l.pan = (0., 0.);
                return None;
            }
            Map(x, y) => {
                l.pan = (
                    canvas.w * (0.5 - l.zoom * f32::from(x) / 1000.),
                    canvas.h * (0.5 - l.zoom * f32::from(y) / 1000.),
                );
                l.bound(canvas);
                return None;
            }
            Solo(node) if node < graph.nodes.len() && !graph.saved => {
                l.single = !l.single || node != i;
                let pick = l.slot_for(node).map_or(Action::Node(node), Action::Pane);
                return self.local_pick(pick);
            }
            Solo(_) => return None,
            _ if graph.saved => return None,
            Layout => l.tiles.layout = (l.tiles.layout + 1) % 3,
            Pin => {
                let k = *l.tiles.keys.get(i)?;
                l.tiles.pin = if l.pinned(i) { None } else { Some(k) };
            }
            Font(d) => {
                let next = (l.role_scale(i, self.zoom) * 12.5).round() as u8;
                l.tiles.fonts.insert(
                    *l.tiles.keys.get(i)?,
                    next.saturating_add_signed(d).clamp(10, 24),
                );
            }
            Reset => {
                self.split = 0.48;
                self.zoom = 1.;
                l.tiles.pin = None;
                l.tiles.fonts.clear();
                l.tiles.layout = 0;
                l.single = false;
                l.horizontal.fill(0);
                l.vertical.fill(0);
                for slot in 0..dd_observer::PANES {
                    l.mirror.scroll(slot, -10000)
                }
            }
            Attention | Parent => {
                let id = if tool == Parent {
                    l.tree.parent[i]?
                } else {
                    *l.tree
                        .alerts
                        .iter()
                        .find(|&&j| j > i)
                        .or_else(|| l.tree.alerts.first())?
                };
                l.tree.filter = super::tree::Filter::All;
                return self.local_pick(Action::Node(id));
            }
            Filter => {
                l.tree.filter = l.tree.filter.next(i, !n.provider.is_empty());
                l.tree.hidden.clear();
                l.tree.offset = Some(0);
                return None;
            }
            Toggle(j) => {
                if !l.tree.hidden.remove(&j)
                    && l.tree.descendants.get(j).is_some_and(|&count| count != 0)
                {
                    l.tree.hidden.insert(j);
                }
                return None;
            }
            Fold => {
                if l.tree.hidden.is_empty() {
                    let visible = l.order(i);
                    l.tree
                        .hidden
                        .extend(visible.into_iter().filter(|&j| l.tree.descendants[j] > 0))
                } else {
                    l.tree.hidden.clear()
                }
                l.tree.offset = Some(0);
                return None;
            }
            Page(d) => {
                self.scroll_roster(span as isize * d);
                return None;
            }
            Float => return None,
        }
        l.persist(self.split);
        None
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_are_bounded_and_pins_do_not_cross_run_boundaries() {
        let prefs = Tiles::decode(
            r#"{"layout":2,"run":100,"pin":2,"fonts":[[1,24],[2,600],[88,11]]}"#,
            100,
            vec![1, 2],
        );
        assert_eq!(prefs.layout, 2);
        assert_eq!(prefs.size(0), Some(24));
        assert_eq!(prefs.size(1), None);
        assert!(prefs.pin(1));
        let other = Tiles::decode(&prefs.encode(0.5), 101, vec![1, 2]);
        assert_eq!(other.layout, 2);
        assert_eq!(other.size(0), None);
        assert!(!other.pin(1));
        assert_eq!(Tiles::decode("corrupt", 101, vec![]).layout, 0);
    }
}
