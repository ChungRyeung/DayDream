//! One execution generation. Tokens name work, never commands or paths.
use crate::{Result, id, integer, list, require, text};
use dd_rules::V;
use std::collections::{HashMap, HashSet, VecDeque};

#[derive(Default)]
pub struct Graph {
    order: Vec<String>,
    edges: HashMap<String, HashSet<String>>,
    issued: HashSet<String>,
}
impl Graph {
    pub fn new(data: &V) -> Result<Self> {
        let tasks = list(data, "tasks")?;
        require(tasks.len() <= 512, "GRAPH_LIMIT")?;
        let mut graph = Self::default();
        for task in tasks {
            let name = id(task, "id")?;
            let parents = list(task, "after")?
                .iter()
                .map(|p| p.text().map(String::from).ok_or("INVALID_INPUT"))
                .collect::<Result<HashSet<_>>>()?;
            require(!graph.edges.contains_key(name), "DUPLICATE_TASK")?;
            graph.edges.insert(name.into(), parents);
            graph.order.push(name.into());
        }
        // Reject cycles and missing edges before running any prefix of the graph.
        let mut ready = HashSet::new();
        loop {
            let before = ready.len();
            for key in &graph.order {
                if graph.edges[key].is_subset(&ready) {
                    ready.insert(key.clone());
                }
            }
            if before == ready.len() {
                break;
            }
        }
        require(ready.len() == tasks.len(), "INVALID_GRAPH")?;
        Ok(graph)
    }
    pub fn advance(&mut self, completed: Option<&str>) -> Result<V> {
        if let Some(done) = completed {
            require(self.issued.remove(done), "STALE_ATTEMPT")?;
            self.edges.remove(done);
            for parents in self.edges.values_mut() {
                parents.remove(done);
            }
        }
        let mut out = Vec::new();
        for name in &self.order {
            if self.edges.get(name).is_some_and(HashSet::is_empty)
                && self.issued.insert(name.clone())
            {
                out.push(V::from(name.clone()))
            }
        }
        Ok(V::object([
            ("ready", V::Arr(out)),
            ("done", self.edges.is_empty().into()),
        ]))
    }
    pub fn complete(&self) -> bool {
        self.edges.is_empty()
    }
}

#[derive(Default)]
pub struct Slots {
    occupied: HashMap<String, i64>,
    waiting: VecDeque<(String, i64)>,
    cap: Option<usize>,
}
impl Slots {
    pub fn take(&mut self, v: &V) -> Result<bool> {
        let name = id(v, "role")?;
        let ticket = integer(v, "ticket")?;
        let cap = integer(v, "limit")? as usize;
        require(
            (1..=128).contains(&cap) && self.cap.is_none_or(|n| cap == n),
            "INVALID_LIMIT",
        )?;
        require(
            !self.occupied.contains_key(name) && !self.waiting.iter().any(|(k, _)| k == name),
            "STALE_ATTEMPT",
        )?;
        self.cap = Some(cap);
        if self.occupied.len() < cap {
            self.occupied.insert(name.into(), ticket);
            Ok(true)
        } else {
            self.waiting.push_back((name.into(), ticket));
            Ok(false)
        }
    }
    pub fn release(&mut self, ticket: i64) -> Option<i64> {
        let size = self.occupied.len();
        self.waiting.retain(|(_, id)| *id != ticket);
        self.occupied.retain(|_, id| *id != ticket);
        if self.occupied.len() != size
            && let Some((role, grant)) = self.waiting.pop_front()
        {
            self.occupied.insert(role, grant);
            return Some(grant);
        }
        None
    }
}

/// Validate the pinned inclusion tree independently of the UI. A shared
/// definition cannot be visited twice, even through separate parents.
pub fn fragments(v: &V) -> Result<()> {
    fn walk(nodes: &[V], depth: i64, seen: &mut HashSet<String>) -> Result<i64> {
        let mut height = 0;
        for node in nodes {
            require(depth <= 3, "SUBFLOW_DEPTH")?;
            require(seen.insert(id(node, "id")?.into()), "DUPLICATE_SUBFLOW")?;
            require(
                integer(node, "version")? > 0 && text(node, "digest")?.len() == 64,
                "SUBFLOW_VERSION_CHANGED",
            )?;
            let size = 1 + walk(list(node, "children")?, depth + 1, seen)?;
            require(size == integer(node, "depth")?, "SUBFLOW_DEPTH")?;
            height = height.max(size);
        }
        Ok(height)
    }
    walk(list(v, "fragments")?, 1, &mut HashSet::new())?;
    Ok(())
}
