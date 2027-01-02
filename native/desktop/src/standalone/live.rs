//! Adapt the Rust engine's immutable run and rendered ConPTY screens to the
//! existing observer. Never feed provider output to the control protocol.
use super::work::encode;
use dd_observer::PANES;
use std::fmt::Write;
#[cfg(test)]
mod tests;

pub(super) const INVALID: &str = "실행 기록 형식이 올바르지 않습니다.";
pub(super) const STUDIO: &str = "studio";
pub(super) type Reply<T> = Result<T, String>;

pub(super) fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 256
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"._:-".contains(&c))
}

#[derive(Default, Clone, PartialEq)]
pub(super) struct Step {
    pub advisor: String,
    pub held: u64,
    pub lease: String,
    pub local_steps: u8,
    pub route: String,
    pub id: String,
    pub state: String,
    pub provider: String,
    pub label: String,
    pub kind: String,
    pub attempt: String,
    pub model: String,
    pub mode: String,
    pub advisory: bool,
    pub cols: u16,
    pub rows: u16,
    pub parents: Vec<String>,
    x: i32,
    y: i32,
}
impl Step {
    pub fn local(&self) -> bool {
        matches!(self.provider.as_str(), "ollama" | "lmstudio")
    }
    pub fn generates(&self) -> bool {
        self.local() && matches!(self.route.as_str(), "" | "auto" | "local")
    }
    pub fn cli(&self) -> bool {
        self.held == 0
            && !self.provider.is_empty()
            && !self.attempt.is_empty()
            && self.state == "running"
            && self.mode == "pty"
    }
    pub fn paid(&self) -> bool {
        super::graph::PAID.contains(&self.provider.as_str()) && self.route != "manual"
    }
    pub fn native_provider(&self) -> bool {
        matches!(self.provider.as_str(), "codex" | "claude" | "ollama")
            && matches!(self.route.as_str(), "" | "interactive")
    }
    pub fn launchable(&self) -> bool {
        matches!(self.state.as_str(), "ready" | "waiting") && self.mode.is_empty()
    }
    pub fn can_finish(&self) -> bool {
        (self.launchable() || self.cli()) && (!self.provider.is_empty() || self.kind == "check")
    }
    pub fn available(&self) -> bool {
        matches!(
            self.state.as_str(),
            "ready" | "waiting" | "running" | "failed" | "question"
        )
    }
    pub fn call(&self, run: &str, op: &str, fields: &[&str]) -> Reply<String> {
        if run == STUDIO {
            let mut args = vec![op, &self.id];
            args.extend_from_slice(fields);
            args.push(&self.attempt);
            return dd_client::call("studio", &args);
        }
        let mut args = vec![run, &self.id];
        args.extend_from_slice(fields);
        if !self.lease.is_empty() && matches!(op, "input" | "resize" | "park" | "reattach") {
            args.push(&self.lease);
        }
        args.push(&self.attempt);
        dd_client::call(op, &args)
    }
}

#[derive(Default, Clone, PartialEq)]
pub(super) struct Snapshot {
    pub run: String,
    pub state: String,
    pub digest: String,
    pub message: String,
    pub local_only: bool,
    pub competing: bool,
    pub team_revision: u64,
    pub transfer_revision: u64,
    pub cost_summary: String,
    pub steps: Vec<Step>,
    links: Vec<(usize, usize)>,
    labels: Vec<String>,
}
impl Snapshot {
    pub fn load(run: &str) -> Reply<Self> {
        if !valid_id(run) {
            return Err(INVALID.into());
        }
        if run == STUDIO {
            return Self::parse(run, &dd_client::call("studio", &["status"])?);
        }
        Self::parse(run, &dd_client::call("status", &[run, "ports"])?)
    }
    pub fn parse(run: &str, raw: &str) -> Reply<Self> {
        let mut lines = raw.lines();
        let mut h = lines.next().ok_or(INVALID)?.split('\t');
        let mut result = Self {
            run: run.to_string(),
            state: h.next().ok_or(INVALID)?.to_string(),
            digest: h.next().ok_or(INVALID)?.to_string(),
            message: h.next().ok_or(INVALID)?.replace('\0', "�"),
            local_only: matches!(h.next(), Some("1" | "true")),
            competing: matches!(h.next(), Some("1")),
            team_revision: h.next().and_then(|v| v.parse().ok()).unwrap_or_default(),
            cost_summary: h.next().unwrap_or_default().into(),
            ..Self::default()
        };
        let edges = if let Some(raw) = h.next() {
            serde_json::from_str::<Vec<serde_json::Value>>(raw).map_err(|_| INVALID)?
        } else {
            Vec::new()
        };
        if edges.len() > 4096 {
            return Err(INVALID.into());
        }
        result.transfer_revision = h.next().and_then(|v| v.parse().ok()).unwrap_or_default();
        let mut labels = std::collections::BTreeMap::new();
        for item in &edges {
            let (from, a) = item["from"]
                .as_str()
                .and_then(|s| s.split_once('.'))
                .ok_or(INVALID)?;
            let (to, b) = item["to"]
                .as_str()
                .and_then(|s| s.split_once('.'))
                .ok_or(INVALID)?;
            let port = if a == b {
                a.to_owned()
            } else {
                format!("{a} → {b}")
            };
            // Internal marker, consumed by both native wire layouts before
            // binding sockets. Selection is independent of actual traffic.
            let label = if item["delivered"] == true {
                format!("✓ {port}")
            } else {
                port
            };
            labels
                .entry((from, to))
                .or_insert_with(Vec::new)
                .push(label);
        }
        for row in lines {
            let mut columns = row.split('\t').collect::<Vec<_>>();
            let advisor =
                if let Some(value) = columns.last().and_then(|s| s.strip_prefix("advisor=")) {
                    if !matches!(value, "panel" | "antigravity" | "gemini") {
                        return Err(INVALID.into());
                    }
                    columns.pop();
                    value.to_owned()
                } else {
                    String::new()
                };
            let route = if let Some(mode) = columns.last().and_then(|s| s.strip_prefix("route=")) {
                if !matches!(mode, "interactive" | "local" | "auto" | "paid" | "manual") {
                    return Err(INVALID.into());
                }
                columns.pop();
                mode.to_owned()
            } else {
                String::new()
            };
            let local_steps =
                if let Some(value) = columns.last().and_then(|s| s.strip_prefix("tools=")) {
                    let limit = value
                        .parse::<u8>()
                        .ok()
                        .filter(|n| (2..=6).contains(n))
                        .ok_or(INVALID)?;
                    columns.pop();
                    limit
                } else {
                    0
                };
            let advisory = columns.len() == 14 && columns.last() == Some(&"advisory");
            if advisory {
                columns.pop();
            }
            let (lease, held) =
                if let Some(item) = columns.last().and_then(|s| s.strip_prefix("lease=")) {
                    let (key, ttl) = item.split_once(':').ok_or(INVALID)?;
                    let sec = ttl
                        .parse::<u64>()
                        .ok()
                        .filter(|&s| s <= 1800)
                        .ok_or(INVALID)?;
                    if !valid_id(key) {
                        return Err(INVALID.into());
                    }
                    columns.pop();
                    (key.to_string(), sec)
                } else {
                    (String::new(), 0)
                };
            let [
                id,
                state,
                provider,
                label,
                kind,
                x,
                y,
                parents,
                attempt,
                model,
                cols,
                rows,
                mode,
            ] = columns.as_slice()
            else {
                return Err(INVALID.into());
            };
            if !valid_id(id)
                || (!attempt.is_empty() && !valid_id(attempt))
                || result.steps.len() >= 256
                || result.steps.iter().any(|s| s.id == *id)
            {
                return Err(INVALID.into());
            }
            let coord = |s: &str| {
                s.parse::<i32>()
                    .ok()
                    .filter(|i| i.unsigned_abs() <= 1_000_000)
                    .ok_or(INVALID)
            };
            result.steps.push(Step {
                advisor,
                lease,
                held,
                local_steps,
                route,
                advisory,
                id: id.to_string(),
                state: state.to_string(),
                provider: provider.to_string(),
                label: label.to_string(),
                kind: kind.to_string(),
                x: coord(x)?,
                y: coord(y)?,
                parents: parents
                    .split(',')
                    .filter(|v| !v.is_empty())
                    .map(str::to_string)
                    .collect(),
                attempt: attempt.to_string(),
                model: model.to_string(),
                mode: mode.to_string(),
                cols: cols
                    .parse()
                    .ok()
                    .filter(|n| (2..=420).contains(n))
                    .unwrap_or(100),
                rows: rows
                    .parse()
                    .ok()
                    .filter(|n| (1..=190).contains(n))
                    .unwrap_or(28),
            });
        }
        if result.steps.is_empty() || raw.contains('\0') {
            return Err(INVALID.into());
        }
        for (n, step) in result.steps.iter().enumerate() {
            for parent in &step.parents {
                let i = result
                    .steps
                    .iter()
                    .position(|s| s.id == *parent)
                    .ok_or(INVALID)?;
                if result.links.len() >= 1024 {
                    return Err(INVALID.into());
                }
                result.labels.push(
                    labels
                        .get(&(parent.as_str(), step.id.as_str()))
                        .map(|v| v.join(" · "))
                        .unwrap_or_default(),
                );
                result.links.push((i, n));
            }
        }
        Ok(result)
    }
    pub fn next(&self, from: usize) -> usize {
        let count = self.steps.len();
        for j in 0..count {
            let i = (from + j) % count;
            if self.steps[i].available() {
                return i;
            }
        }
        self.steps
            .iter()
            .position(|s| s.kind == "approval")
            .unwrap_or(0)
    }
    /// The compact tree follows the nearest upstream provider in explicit
    /// dependency order, traversing checks/joins without inventing graph edges.
    fn agent_parents(&self) -> Vec<&str> {
        let mut by_node = vec![Vec::new(); self.steps.len()];
        for &(u, v) in &self.links {
            by_node[v].push(u)
        }
        let mut seen = vec![usize::MAX; self.steps.len()];
        let mut pending = std::collections::VecDeque::new();
        self.steps
            .iter()
            .enumerate()
            .map(|(i, step)| {
                if step.provider.is_empty() {
                    return "";
                }
                seen[i] = i;
                pending.clear();
                pending.push_back(i);
                while let Some(current) = pending.pop_front() {
                    for &j in &by_node[current] {
                        if seen[j] == i {
                            continue;
                        }
                        seen[j] = i;
                        if !self.steps[j].provider.is_empty() {
                            return self.steps[j].id.as_str();
                        }
                        pending.push_back(j);
                    }
                }
                ""
            })
            .collect()
    }
    // Graphs created outside the canvas and expanded subflows can share
    // coordinates. Reflow only the live projection, never the stored graph.
    fn display_positions(&self) -> Vec<(i32, i32)> {
        let positions: Vec<_> = self.steps.iter().map(|s| (s.x, s.y)).collect();
        if !positions.iter().enumerate().any(|(i, &(x, y))| {
            positions[..i]
                .iter()
                .any(|&(a, b)| x.abs_diff(a) < 208 && y.abs_diff(b) < 112)
        }) {
            return positions;
        }
        let n = self.steps.len();
        let mut levels = vec![0usize; n];
        let mut degree = vec![0usize; n];
        let mut children = vec![Vec::new(); n];
        for &(a, b) in &self.links {
            children[a].push(b);
            degree[b] += 1
        }
        let mut ready: Vec<_> = (0..n).filter(|&i| degree[i] == 0).collect();
        while let Some(i) = ready.pop() {
            for &j in &children[i] {
                levels[j] = levels[j].max(levels[i] + 1);
                degree[j] -= 1;
                if degree[j] == 0 {
                    ready.push(j)
                }
            }
        }
        let mut columns = vec![Vec::new(); n];
        for (i, level) in levels.into_iter().enumerate() {
            columns[level].push(i);
        }
        let mut result = vec![(0, 0); n];
        for (level, rows) in columns.iter_mut().enumerate() {
            rows.sort_by_key(|&i| positions[i].1);
            for (row, &i) in rows.iter().enumerate() {
                result[i] = (
                    level as i32 * 310,
                    (row as i32 * 2 + 1 - rows.len() as i32) * 92,
                );
            }
        }
        result
    }
    fn graph(&self) -> String {
        let field = |s: &str| {
            let v = s.replace(char::is_control, " ");
            encode(&v[..v.floor_char_boundary(512)])
        };
        let mut g = format!(
            "G\t{}\t{}\t{}\t{}",
            field(&self.run),
            field(&format!(
                "{} · {}",
                self.run.chars().take(8).collect::<String>(),
                match self.state.as_str() {
                    "ready" => "실행 가능",
                    "running" => "실행 중",
                    "review" => "검토 중",
                    "done" => "완료",
                    "question" => "답변 대기",
                    s => s,
                }
            )),
            self.steps.len(),
            self.links.len()
        );
        for ((s, parent), (x, y)) in self
            .steps
            .iter()
            .zip(self.agent_parents())
            .zip(self.display_positions())
        {
            let _ = write!(
                g,
                "\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                field(&s.id),
                field(&if s.held == 0 {
                    s.label.clone()
                } else {
                    format!("{} · 보관 중", s.label)
                }),
                field(&s.provider),
                field(&s.state),
                x,
                y,
                field(&s.attempt),
                field(parent),
                field(&s.model)
            );
        }
        for (i, (a, b)) in self.links.iter().enumerate() {
            let name = self.labels.get(i).map_or("", String::as_str);
            let _ = write!(g, "\t{a}\t{b}\t{}", field(name));
        }
        g
    }
}

#[derive(Default)]
struct Slot {
    epoch: u64,
    binding: Option<(usize, String, u16, u16)>,
    cursor: u64,
    last: Option<(String, &'static str)>,
}
impl Slot {
    fn clear(&mut self, index: usize, send: &impl Fn(String) -> bool) -> bool {
        if self.binding.take().is_none() {
            return true;
        }
        self.epoch += 1;
        self.last = None;
        send(format!("U\t{index}\t{}", self.epoch))
    }
    fn screen(
        &mut self,
        index: usize,
        n: usize,
        s: &Step,
        text: String,
        send: &impl Fn(String) -> bool,
    ) -> bool {
        let binding = (n, s.attempt.clone(), s.cols, s.rows);
        if self.binding.as_ref() != Some(&binding) {
            self.epoch += 1;
            self.last = None;
            self.cursor = 0;
            self.binding = Some(binding);
            if !send(format!(
                "B\t{index}\t{}\t{n}\t{}\t{}\t{}\t{}\t0",
                self.epoch,
                encode(&s.id),
                encode(&s.attempt),
                s.cols,
                s.rows
            )) {
                return false;
            }
        }
        let state = match s.state.as_str() {
            "running" => "running",
            "failed" => "failed",
            _ => "exited",
        };
        if self
            .last
            .as_ref()
            .is_some_and(|(v, t)| *v == text && *t == state)
        {
            return true;
        }
        // The service returns plain cells, never VT commands. Place rows
        // explicitly to avoid wrap-around after a full-width final column.
        let mut vt = String::from("\x1b[2J\x1b[H");
        for (i, row) in text.lines().take(usize::from(s.rows)).enumerate() {
            let _ = write!(vt, "\x1b[{};1H", i + 1);
            vt.extend(
                row.chars()
                    .filter(|ch| !ch.is_control())
                    .take(usize::from(s.cols)),
            );
        }
        self.last = Some((text, state));
        let mut rest = vt.as_str();
        while !rest.is_empty() {
            let (part, remainder) =
                rest.split_at(rest.floor_char_boundary(rest.len().min(128 * 1024)));
            let before = self.cursor;
            self.cursor += part.len().div_ceil(32 * 1024) as u64;
            if !send(format!(
                "P\t{index}\t{}\t{before}\t{}\t{state}\t0\t0\t{}",
                self.epoch,
                self.cursor,
                encode(part)
            )) {
                return false;
            }
            rest = remainder;
        }
        true
    }
}

#[derive(Default)]
pub(super) struct Feed {
    pub generation: u64,
    run: String,
    snapshot: Option<Snapshot>,
    picked: Option<usize>,
    slots: [Slot; PANES],
}
impl Feed {
    pub fn attach(&mut self, run: &str, send: &impl Fn(String) -> bool) -> bool {
        if self.run == run {
            return true;
        }
        *self = Self {
            generation: self.generation + 1,
            run: run.to_string(),
            ..Self::default()
        };
        send(format!("RESET\t{}", self.generation))
    }
    pub fn draw(
        &mut self,
        snap: &Snapshot,
        selected: usize,
        send: &impl Fn(String) -> bool,
    ) -> bool {
        // Cursor polling is independent from the immutable graph. Compare
        // fields that actually appear on the wire before formatting them.
        if self.snapshot.as_ref().is_none_or(|old| {
            old.state != snap.state
                || old.steps != snap.steps
                || old.labels != snap.labels
                || old.links != snap.links
        }) {
            self.snapshot = Some(snap.clone());
            if !send(snap.graph()) {
                return false;
            }
            self.picked = None;
        }
        if self.picked != Some(selected) {
            if !send(format!("S\t{selected}")) {
                return false;
            }
            self.picked = Some(selected);
        }
        // Prefer selected and running attempts, but keep pane indices stable
        // across selections so clicking does not reorder the terminal grid.
        let mut visible = vec![];
        if snap.steps.get(selected).is_some_and(|s| {
            s.held == 0
                && !s.attempt.is_empty()
                && s.state != "ready"
                && (!s.provider.is_empty() || s.kind == "check")
        }) {
            visible.push(selected);
        }
        for (i, s) in snap.steps.iter().enumerate() {
            if visible.len() < PANES
                && s.held == 0
                && !visible.contains(&i)
                && s.state == "running"
                && !s.attempt.is_empty()
            {
                visible.push(i);
            }
        }
        for (i, slot) in self.slots.iter_mut().enumerate() {
            if let Some((n, _, _, _)) = slot.binding.as_ref()
                && !visible.contains(n)
                && !slot.clear(i, send)
            {
                return false;
            }
        }
        for n in visible {
            let s = &snap.steps[n];
            let Some(index) = self
                .slots
                .iter()
                .position(|b| b.binding.as_ref().is_some_and(|(j, ..)| *j == n))
                .or_else(|| self.slots.iter().position(|b| b.binding.is_none()))
            else {
                continue;
            };
            let slot = &mut self.slots[index];
            let Ok(text) = s.call(&snap.run, "terminal", &[]) else {
                if !slot.clear(index, send) {
                    return false;
                }
                continue;
            };
            if !slot.screen(index, n, s, text, send) {
                return false;
            }
        }
        true
    }
}
