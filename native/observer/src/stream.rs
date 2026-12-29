//! PC pipe version 2. A stream is owned by one window and one immutable run.
//! No message can issue a command, supply an executable or send PTY input.
use super::*;
use std::{collections::HashSet, str::Split};

pub const MAX_PACKET: usize = 2 * 1024 * 1024;
pub const HELLO: &str = "H\t2";
pub const READY: &str = "READY\t2";

#[derive(Debug, Default)]
pub struct Graph {
    pub saved: bool,
    pub run: String,
    pub title: String,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
}
#[derive(Debug)]
pub struct Node {
    pub id: String,
    pub name: String,
    pub provider: String,
    pub state: String,
    pub x: i32,
    pub y: i32,
    pub attempt: String,
    pub parent: String,
    pub model: String,
}
#[derive(Debug)]
pub struct Edge {
    pub from: usize,
    pub to: usize,
    pub label: String,
}
#[derive(Default)]
pub struct Mirror {
    graph: Graph,
    observer: Observer,
    nodes: [Option<usize>; PANES],
    epochs: [u64; PANES],
}

#[derive(Eq, PartialEq, Debug)]
pub enum Change {
    Graph,
    Select(usize),
    Sessions,
    Output,
    Ignored,
}
type Parsed<T> = Result<T, Error>;
fn require(ok: bool) -> Parsed<()> {
    if ok { Ok(()) } else { Err(Error::InvalidPage) }
}
struct Fields<'a>(Split<'a, char>);
impl<'a> Fields<'a> {
    fn field(&mut self) -> Parsed<&'a str> {
        self.0.next().ok_or(Error::InvalidPage)
    }
    fn int<T: std::str::FromStr>(&mut self) -> Parsed<T> {
        self.field()?.parse().map_err(|_| Error::InvalidPage)
    }
    fn index(&mut self, len: usize) -> Parsed<usize> {
        let i = self.int()?;
        require(i < len)?;
        Ok(i)
    }
    fn flag(&mut self) -> Parsed<bool> {
        match self.field()? {
            "1" => Ok(true),
            "0" => Ok(false),
            _ => Err(Error::InvalidPage),
        }
    }
    fn finish(&mut self) -> Parsed<()> {
        require(self.0.next().is_none())
    }
    fn string(&mut self) -> Parsed<String> {
        let v = decode(self.field()?, 512)?;
        let s = String::from_utf8(v).map_err(|_| Error::InvalidPage)?;
        require(!s.chars().any(char::is_control))?;
        Ok(s)
    }
    fn id(&mut self) -> Parsed<String> {
        let s = self.string()?;
        require(!s.is_empty())?;
        Ok(s)
    }
}

pub fn decode(hex: &str, max: usize) -> Parsed<Vec<u8>> {
    if hex == "-" {
        return Ok(vec![]);
    }
    require(!hex.is_empty() && hex.len().is_multiple_of(2) && hex.len() / 2 <= max)?;
    fn digit(c: u8) -> Parsed<u8> {
        match c {
            b'0'..=b'9' => Ok(c - b'0'),
            b'a'..=b'f' => Ok(c - b'a' + 10),
            _ => Err(Error::InvalidPage),
        }
    }
    hex.as_bytes()
        .as_chunks::<2>()
        .0
        .iter()
        .map(|c| Ok(digit(c[0])? * 16 + digit(c[1])?))
        .collect()
}
impl Graph {
    fn parse(f: &mut Fields<'_>) -> Parsed<Self> {
        let run = f.id()?;
        let title = f.string()?;
        let n = f.index(257)?;
        let e = f.index(1025)?;
        require(n > 0)?;
        let mut nodes = Vec::with_capacity(n);
        let mut ids = HashSet::with_capacity(n);
        for _ in 0..n {
            let id = f.id()?;
            require(ids.insert(id.clone()))?;
            let node = Node {
                id,
                name: f.string()?,
                provider: f.string()?,
                state: f.string()?,
                x: f.int()?,
                y: f.int()?,
                attempt: f.string()?,
                parent: f.string()?,
                model: f.string()?,
            };
            require(node.x.unsigned_abs() <= 1_000_000 && node.y.unsigned_abs() <= 1_000_000)?;
            nodes.push(node)
        }
        let mut edges = Vec::with_capacity(e);
        for _ in 0..e {
            edges.push(Edge {
                from: f.index(n)?,
                to: f.index(n)?,
                label: f.string()?,
            })
        }
        f.finish()?;
        Ok(Self {
            saved: false,
            run,
            title,
            nodes,
            edges,
        })
    }
}

impl Mirror {
    pub fn graph(&self) -> &Graph {
        &self.graph
    }
    pub fn pane(&self, slot: usize) -> Option<&Pane> {
        self.observer.pane(slot)
    }
    pub fn node(&self, slot: usize) -> Option<usize> {
        self.nodes.get(slot).copied().flatten()
    }
    pub fn slots(&self) -> impl Iterator<Item = usize> + '_ {
        (0..PANES).filter(|&slot| self.nodes[slot].is_some())
    }
    /// Change only the local viewport, with no feedback to a PTY.
    pub fn scroll(&mut self, slot: usize, delta: isize) {
        if let Some(Some(pane)) = self.observer.panes.get_mut(slot) {
            let current = pane.terminal.screen().scrollback();
            pane.terminal
                .scrollback(current.saturating_add_signed(delta));
        }
    }
    fn detach(&mut self, i: usize) {
        self.observer.panes[i] = None;
        self.nodes[i] = None;
    }
    fn graph_update(&mut self, next: Graph) -> Parsed<Change> {
        if !self.graph.run.is_empty() {
            require(
                self.graph.saved == next.saved
                    && self.graph.run == next.run
                    && self.graph.nodes.len() == next.nodes.len()
                    && self
                        .graph
                        .nodes
                        .iter()
                        .zip(&next.nodes)
                        .all(|(a, b)| a.id == b.id),
            )?;
            for i in 0..PANES {
                if let Some(node) = self.nodes[i]
                    && self.graph.nodes[node].attempt != next.nodes[node].attempt
                {
                    self.detach(i);
                }
            }
        }
        self.graph = next;
        Ok(Change::Graph)
    }
    /// Process one complete, bounded, newline-free message. The caller must
    /// discard the entire connection on a malformed or uncorrelated message.
    pub fn apply(&mut self, line: &str) -> Parsed<Change> {
        require(line.len() <= MAX_PACKET)?;
        let mut f = Fields(line.split('\t'));
        let tag = f.field()?;
        if tag == "G" || tag == "F" {
            let mut next = Graph::parse(&mut f)?;
            next.saved = tag == "F";
            return self.graph_update(next);
        }
        let n = self.graph.nodes.len();
        require(n != 0)?;
        if tag == "S" {
            let node = f.index(n)?;
            f.finish()?;
            return Ok(Change::Select(node));
        }
        require(!self.graph.saved)?;
        let slot = f.index(PANES)?;
        let epoch = f.int::<u64>()?;
        let nonzero = NonZeroU64::new(epoch).ok_or(Error::InvalidPage)?;
        if epoch < self.epochs[slot] {
            return Ok(Change::Ignored);
        }
        match tag {
            "B" => {
                require(epoch > self.epochs[slot])?;
                let i = f.index(n)?;
                let node = &self.graph.nodes[i];
                require(!node.attempt.is_empty())?;
                let target = Binding {
                    run: RunId(self.graph.run.clone()),
                    node: NodeId(node.id.clone()),
                    role: RoleId(node.id.clone()),
                    attempt: AttemptId(node.attempt.clone()),
                    session: SessionId(f.id()?),
                    call: CallId(f.id()?),
                    epoch: nonzero,
                };
                let cols = f.int()?;
                let rows = f.int()?;
                let through = f.int()?;
                f.finish()?;
                require((2..=420).contains(&cols) && (1..=190).contains(&rows))?;
                self.observer.snapshot(slot, target, cols, rows, through)?;
                self.epochs[slot] = epoch;
                self.nodes[slot] = Some(i);
                Ok(Change::Sessions)
            }
            "U" => {
                f.finish()?;
                require(epoch > self.epochs[slot])?;
                self.epochs[slot] = epoch;
                self.detach(slot);
                Ok(Change::Sessions)
            }
            "P" => {
                let pane = self.observer.panes[slot]
                    .as_mut()
                    .ok_or(Error::UnknownPane)?;
                require(epoch == self.epochs[slot] && f.int::<u64>()? == pane.cursor)?;
                let cursor = f.int()?;
                let state = match f.field()? {
                    "starting" => State::Starting,
                    "running" => State::Running,
                    "exited" => State::Exited,
                    "failed" => State::Failed,
                    _ => return Err(Error::InvalidPage),
                };
                let more = f.flag()?;
                let skipped = f.flag()?;
                let data = decode(f.field()?, PAGE_BYTES)?;
                f.finish()?;
                let role = pane.target.role.clone();
                let call = pane.target.call.clone();
                pane.append(Frame {
                    role: &role,
                    call: &call,
                    cursor,
                    state,
                    data: &data,
                    more,
                    skipped,
                })?;
                Ok(Change::Output)
            }
            _ => Err(Error::InvalidPage),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const GRAPH: &str = "G\t72\t74\t1\t0\t61\t41\t63\t73\t-4\t42\t62\t-\t-";
    #[test]
    fn saved_view_is_graph_only() {
        let mut m = Mirror::default();
        m.apply(&GRAPH.replacen('G', "F", 1)).unwrap();
        assert!(m.graph().saved);
        assert_eq!(m.apply("S\t0"), Ok(Change::Select(0)));
        assert!(m.apply("B\t0\t1\t0\t73\t63\t24\t12\t0").is_err());
        assert!(m.apply(GRAPH).is_err());
    }
    #[test]
    fn ordered_pages_and_immutable_graph() {
        let mut m = Mirror::default();
        assert!(m.apply("S\t0").is_err());
        m.apply(GRAPH).unwrap();
        assert!(m.apply("S\t1").is_err());
        assert!(m.apply(&GRAPH.replacen("72", "73", 1)).is_err());
        assert!(m.apply(&GRAPH.replace("61", "62")).is_err());
        m.apply("B\t3\t1\t0\t736573\t63\t70\t17\t2").unwrap();
        assert!(m.pane(3).unwrap().replaying());
        m.apply("P\t3\t1\t0\t1\trunning\t1\t0\ted").unwrap();
        m.apply("P\t3\t1\t1\t2\trunning\t0\t0\t959c").unwrap();
        assert_eq!(m.pane(3).unwrap().terminal().lines()[0], "한");
        assert!(!m.pane(3).unwrap().replaying());
        assert!(m.apply("P\t3\t1\t0\t1\trunning\t0\t0\t41").is_err());
        m.apply("U\t3\t2").unwrap();
        assert_eq!(
            m.apply("P\t3\t1\t2\t3\trunning\t0\t0\t41"),
            Ok(Change::Ignored)
        );
        assert_eq!(m.slots().count(), 0);
        assert!(
            m.apply("B\t3\t1\t0\t736573\t63\t70\t17\t0")
                .is_ok_and(|r| r == Change::Ignored)
        );
    }
    #[test]
    fn malformed_limits_and_attempt_switch() {
        let mut m = Mirror::default();
        for cmd in [
            "",
            "H\t2",
            "G\t72\t74\t9999\t1",
            "G\t7g",
            "G\t72\t74\t1\t0",
            "P\t0\t0",
            "input\t41",
        ] {
            assert!(m.apply(cmd).is_err())
        }
        m.apply(GRAPH).unwrap();
        m.apply("B\t0\t1\t0\t73\t63\t24\t12\t0").unwrap();
        m.apply(&GRAPH.replace("62", "63")).unwrap();
        assert!(m.pane(0).is_none());
        assert!(decode("12fe", 1).is_err());
        assert!(decode("0g", 8).is_err());
    }
}
