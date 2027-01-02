//! Stateful PC workflow controller. Never executes input as shell code.
#![forbid(unsafe_code)]
use dd_rules::V;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
mod access;
mod automation;
pub use automation::Cron;
mod commands;
mod file_groups;
mod graph;
pub use graph::Graph as WorkflowGraph;
mod journal;
mod policy;
mod remote;
mod repository;
mod session;
mod workspace;
pub use session::session_decision;
type Result<T> = std::result::Result<T, &'static str>;
fn require(b: bool, e: &'static str) -> Result<()> {
    b.then_some(()).ok_or(e)
}
fn text<'a>(v: &'a V, k: &str) -> Result<&'a str> {
    v.get(k).and_then(V::text).ok_or("INVALID_INPUT")
}
fn id<'a>(v: &'a V, k: &str) -> Result<&'a str> {
    text(v, k).and_then(|s| {
        if s.is_empty() || s.len() > 512 {
            Err("INVALID_INPUT")
        } else {
            Ok(s)
        }
    })
}
fn list<'a>(v: &'a V, k: &str) -> Result<&'a [V]> {
    v.get(k).and_then(V::list).ok_or("INVALID_INPUT")
}
fn integer(v: &V, k: &str) -> Result<i64> {
    v.get(k)
        .and_then(V::num)
        .filter(|n| *n >= 0)
        .ok_or("INVALID_INPUT")
}
fn flag(v: &V, k: &str) -> Result<bool> {
    v.get(k).and_then(V::flag).ok_or("INVALID_INPUT")
}

#[derive(Default)]
struct Run {
    graph: graph::Graph,
    slots: graph::Slots,
    budget: policy::Budget,
    retries: policy::Retries,
    cancelled: bool,
}

/// A host owns all in-flight runs and child registrations of a daemon.
/// Commands are ordered on one private stream. Dropped replies are never retried.
///
/// ```
/// use dd_engine::Controller;
/// use dd_rules::V;
/// let mut host=Controller::default();
/// let args=V::object([("run",1_i64.into())]);
/// assert!(host.apply("begin",&args).is_ok());
/// assert!(host.apply("begin",&args).is_err());
/// ```
#[derive(Default)]
pub struct Controller {
    remote: remote::Sessions,
    runs: HashMap<i64, Run>,
    children: HashMap<i64, i64>,
    timers: HashMap<i64, (i64, Instant)>,
    notices: Vec<(i64, &'static str)>,
}
impl Controller {
    /// Execute one command and reject stale run or task identifiers.
    pub fn apply(&mut self, op: &str, v: &V) -> Result<V> {
        let yes = V::Bool(true);
        let run = integer(v, "run")?;
        match op {
            op if run == 0 && op.starts_with("access.") => return access::evaluate(op, v),
            op if run == 0 && op.starts_with("remote.") => return self.remote.evaluate(op, v),
            op if run == 0 && op.starts_with("automation.") => return automation::evaluate(op, v),
            op if run == 0 && op.starts_with("commands.") => return commands::evaluate(op, v),
            op if run == 0 && op.starts_with("groups.") => return file_groups::evaluate(op, v),
            op if run == 0 && op.starts_with("journal.") => return journal::evaluate(op, v),
            "repository" if run == 0 => return repository::capture(v),
            "begin" => {
                require(
                    run > 0 && !self.runs.contains_key(&run) && self.runs.len() < 1024,
                    "STALE_ATTEMPT",
                )?;
                self.runs.insert(run, Run::default());
                return Ok(yes);
            }
            "finish" => {
                self.runs.remove(&run);
                self.timers.retain(|_, (r, _)| *r != run);
                return Ok(yes);
            }
            "reap" => {
                let pid = integer(v, "pid")?;
                require(self.children.get(&pid) == Some(&run), "JOB_UNKNOWN")?;
                self.children.remove(&pid);
                return Ok(yes);
            }
            "disarm" => {
                self.timers.remove(&integer(v, "ticket")?);
                return Ok(yes);
            }
            "admit" => return dd_rules::evaluate("resource.schedule", v).ok_or("INVALID_INPUT"),
            _ => {}
        }
        if run != 0 {
            let state = self.runs.get_mut(&run).ok_or("STALE_ATTEMPT")?;
            if op == "cancel" {
                state.cancelled = true;
                self.timers.retain(|_, (r, _)| *r != run);
                return Ok(yes);
            }
            require(!state.cancelled, "CANCELLED")?;
        }
        match op {
            "register" => {
                let pid = integer(v, "pid")?;
                require(
                    pid > 0 && pid <= u32::MAX as i64 && !self.children.contains_key(&pid),
                    "JOB_UNKNOWN",
                )?;
                self.children.insert(pid, run);
                return Ok(yes);
            }
            "arm" => {
                let ms = integer(v, "ms")?;
                let token = integer(v, "ticket")?;
                require(
                    (1..=86_400_000).contains(&ms) && !self.timers.contains_key(&token),
                    "TIMEOUT",
                )?;
                self.timers.insert(
                    token,
                    (run, Instant::now() + Duration::from_millis(ms as u64)),
                );
                return Ok(yes);
            }
            "workspace" => return policy::workspace(v),
            "copy" => return workspace::copy(v),
            "provider" => return policy::provider(v),
            _ => {}
        }
        let state = self.runs.get_mut(&run).ok_or("STALE_ATTEMPT")?;
        match op {
            "dag" => {
                require(state.graph.complete(), "STALE_ATTEMPT")?;
                graph::fragments(v)?;
                state.graph = graph::Graph::new(v)?;
                state.retries = policy::Retries::default();
                state.graph.advance(None)
            }
            "done" => state.graph.advance(Some(id(v, "task")?)),
            "slot" => Ok(state.slots.take(v)?.into()),
            "release" => {
                if let Some(grant) = state.slots.release(integer(v, "ticket")?) {
                    self.notices.push((grant, "ready"));
                }
                Ok(yes)
            }
            "reserve" => state.budget.reserve(v),
            "retry" => state.retries.decide(v),
            _ => Err("INVALID_INPUT"),
        }
    }
    /// Emit only once. Return the next monotonic wake-up interval, if any.
    pub fn poll(&mut self, mut send: impl FnMut(i64, &str)) -> Option<Duration> {
        for (ticket, reason) in self.notices.drain(..) {
            send(ticket, reason)
        }
        let now = Instant::now();
        self.timers.retain(|&ticket, (_, when)| {
            if *when > now {
                return true;
            }
            send(ticket, "timeout");
            false
        });
        self.timers
            .values()
            .map(|(_, t)| t.saturating_duration_since(now))
            .min()
    }
}
