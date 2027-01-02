//! Compact tree index built on graph changes only. The execution DAG is never pruned.
use super::{Area, Live, Preview};
use dd_observer::stream::Graph;
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Copy, Default, PartialEq, Debug)]
pub(super) enum Filter {
    #[default]
    All,
    Agents,
    Active,
    Attention,
    Cli,
    Branch(usize),
    Provider(usize),
}
impl Filter {
    pub(super) fn next(self, i: usize, agent: bool) -> Self {
        match self {
            Self::All => Self::Agents,
            Self::Agents => Self::Active,
            Self::Active => Self::Attention,
            Self::Attention => Self::Cli,
            Self::Cli => Self::Branch(i),
            Self::Branch(_) if agent => Self::Provider(i),
            _ => Self::All,
        }
    }
    pub(super) fn name(self, m: &Preview, graph: &Graph) -> String {
        match self {
            Self::All => m.tr("전체 노드", "All nodes").into(),
            Self::Agents => m.tr("에이전트", "Agents").into(),
            Self::Active => m.tr("실행 중", "Running").into(),
            Self::Attention => m.tr("확인 필요", "Attention").into(),
            Self::Cli => "CLI".into(),
            Self::Branch(i) => format!("{} {}", m.tr("하위", "Branch"), i + 1),
            Self::Provider(i) => graph.nodes[i].provider.clone(),
        }
    }
}
pub(super) fn attention(state: &str) -> bool {
    matches!(
        state,
        "question"
            | "blocked"
            | "failed"
            | "waiting_approval"
            | "waiting_selection"
            | "rejected"
            | "error"
            | "waiting"
            | "held"
    )
}
#[derive(Default)]
pub(crate) struct Tree {
    pub parent: Vec<Option<usize>>,
    pub indirect: Vec<(usize, usize)>,
    pub children: Vec<Vec<usize>>,
    pub hidden: BTreeSet<usize>,
    pub depth: Vec<usize>,
    pub descendants: Vec<usize>,
    pub alerts: Vec<usize>,
    pub(super) filter: Filter,
    pub offset: Option<usize>,
    order: Vec<usize>,
    rank: Vec<usize>,
    pub agents: usize,
    pub swarm: Vec<(usize, usize, usize)>,
    pub cols: usize,
}
impl Tree {
    pub(super) fn refresh(&mut self, graph: &Graph) {
        let nodes = &graph.nodes;
        let by_id: BTreeMap<_, _> = nodes
            .iter()
            .enumerate()
            .map(|(i, n)| (n.id.as_str(), i))
            .collect();
        let count = nodes.len();
        self.parent = nodes
            .iter()
            .enumerate()
            .map(|(i, n)| by_id.get(n.parent.as_str()).copied().filter(|&p| p != i))
            .collect();
        self.children = vec![vec![]; count];
        for (i, p) in self.parent.iter().enumerate() {
            if let Some(p) = p {
                self.children[*p].push(i)
            }
        }
        self.order.clear();
        self.rank = vec![usize::MAX; count];
        self.descendants = vec![0; count];
        self.depth = vec![0; count];
        self.alerts = nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| attention(&n.state))
            .map(|(i, _)| i)
            .collect();
        // Walk roots first, then malformed cycles from older observer snapshots.
        for roots in [true, false] {
            for i in 0..count {
                if self.rank[i] != usize::MAX || roots && self.parent[i].is_some() {
                    continue;
                }
                if let Some(p) = self.parent[i].take() {
                    self.children[p].retain(|j| *j != i)
                }
                self.walk(i, 0);
            }
        }
        let links: BTreeSet<_> = graph.edges.iter().map(|e| (e.from, e.to)).collect();
        self.indirect = self
            .parent
            .iter()
            .enumerate()
            .filter_map(|(i, p)| p.map(|j| (j, i)))
            .filter(|edge| !links.contains(edge))
            .collect();
        self.agents = nodes.iter().filter(|n| !n.provider.is_empty()).count();
        self.swarm.clear();
        self.cols = 0;
        for (i, n) in nodes.iter().enumerate() {
            if n.provider.is_empty() {
                continue;
            }
            let kids: Vec<_> = self.children[i]
                .iter()
                .copied()
                .filter(|&j| !nodes[j].provider.is_empty())
                .collect();
            if kids.is_empty() && self.parent[i].is_some_and(|j| !nodes[j].provider.is_empty()) {
                continue;
            }
            let span = kids.len().max(1);
            self.swarm.push((i, self.cols + (span - 1) / 2, 0));
            self.swarm.extend(
                kids.into_iter()
                    .enumerate()
                    .map(|(x, j)| (j, self.cols + x, 1)),
            );
            self.cols += span;
        }
    }
    fn walk(&mut self, i: usize, depth: usize) {
        self.rank[i] = self.order.len();
        self.order.push(i);
        self.depth[i] = depth;
        for j in 0..self.children[i].len() {
            let n = self.children[i][j];
            if self.rank[n] == usize::MAX {
                self.walk(n, depth + 1)
            }
        }
        self.descendants[i] = self.order.len() - self.rank[i] - 1;
    }
    fn contains(&self, parent: usize, id: usize) -> bool {
        self.rank[id] >= self.rank[parent]
            && self.rank[id] <= self.rank[parent] + self.descendants[parent]
    }
    pub(super) fn selection(&mut self, index: usize) {
        self.offset = None;
        let mut ancestor = self.parent[index];
        while let Some(i) = ancestor {
            self.hidden.remove(&i);
            ancestor = self.parent[i];
        }
    }
}
impl Live {
    pub(crate) fn order(&self, selected: usize) -> Vec<usize> {
        let graph = self.mirror.graph();
        let tree = &self.tree;
        let mut after = 0;
        let mut visible = Vec::new();
        let neighbors = graph.saved && self.single;
        let mut linked = vec![false; graph.nodes.len()];
        if neighbors {
            for edge in &graph.edges {
                if edge.from == selected {
                    linked[edge.to] = true
                }
                if edge.to == selected {
                    linked[edge.from] = true
                }
            }
        }
        for (rank, &i) in tree.order.iter().enumerate() {
            if rank < after {
                continue;
            }
            if neighbors && i != selected && !linked[i] {
                continue;
            }
            let node = &graph.nodes[i];
            if self.roster && !graph.saved {
                let keep = match tree.filter {
                    Filter::All => true,
                    Filter::Agents => !node.provider.is_empty(),
                    Filter::Active => matches!(
                        node.state.as_str(),
                        "running" | "active" | "working" | "executing"
                    ),
                    Filter::Attention => attention(&node.state),
                    Filter::Cli => self.slot_for(i).is_some(),
                    Filter::Branch(root) => tree.contains(root, i),
                    Filter::Provider(root) => node.provider == graph.nodes[root].provider,
                };
                if !keep {
                    continue;
                }
                if tree.hidden.contains(&i) {
                    after = rank + 1 + tree.descendants[i]
                }
            }
            visible.push(i);
        }
        visible
    }
}
impl Preview {
    pub(crate) fn span(&self) -> usize {
        ((self.height - 238.) / 54.).max(1.) as usize
    }
    pub(crate) fn first_member(&self, order: &[usize]) -> usize {
        let span = self.span();
        let Some(l) = &self.live else { return 0 };
        l.tree
            .offset
            .unwrap_or_else(|| {
                order
                    .iter()
                    .position(|i| *i == self.selected)
                    .unwrap_or_default()
                    .saturating_sub(span / 2)
            })
            .min(order.len().saturating_sub(span))
    }
    pub(crate) fn scroll_roster(&mut self, delta: isize) {
        let Some(l) = &self.live else { return };
        let order = l.order(self.selected);
        let first = self
            .first_member(&order)
            .saturating_add_signed(delta)
            .min(order.len().saturating_sub(self.span()));
        if let Some(l) = &mut self.live {
            l.tree.offset = Some(first)
        }
    }
    pub fn members(&self) -> Vec<(usize, Area)> {
        let Some(l) = &self.live else { return vec![] };
        let order = l.order(self.selected);
        let start = self.first_member(&order);
        order
            .into_iter()
            .skip(start)
            .take(self.span())
            .enumerate()
            .map(|(row, i)| {
                let depth = l.tree.depth[i].min(5) as f32;
                let x = self.cli_left() + 21. + (depth * 16.).min((self.cli_width()) * 0.18);
                (
                    i,
                    Area::new(
                        x,
                        163. + row as f32 * 54.,
                        self.cli_left() + self.cli_width() - x - 26.,
                        48.,
                    ),
                )
            })
            .collect()
    }
    pub(crate) fn fold_area(r: Area) -> Area {
        Area::new(r.x, r.y, 28., r.h)
    }
    pub(super) fn swarm_index(&self) -> Option<(&Tree, usize, usize)> {
        let live = self.live.as_ref()?;
        let cols = ((self.width * self.split - 76.) / 49.).floor() as usize;
        if self.height < 570. || cols < 2 || live.mirror.graph().saved || live.tree.swarm.is_empty()
        {
            return None;
        }
        let tree = &live.tree;
        let focus = tree
            .swarm
            .iter()
            .find(|(i, _, _)| *i == self.selected)
            .map_or(0, |(_, x, _)| *x);
        Some((
            tree,
            cols,
            focus
                .saturating_sub(cols / 2)
                .min(tree.cols.saturating_sub(cols)),
        ))
    }
}
