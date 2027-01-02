//! Resolve control nodes without launching processes. A retry only prepares
//! an isolated manual/local step. It cannot authorize a tool or provider.
use super::*;
use crate::expand::evaluate;

#[derive(Serialize, Deserialize)]
pub(super) struct Event {
    seq: u64,
    at: u64,
    node: String,
    state: String,
    attempt: String,
    turn: u32,
    action: String,
}
impl Run {
    pub(crate) fn monitor_events(&self) -> Vec<serde_json::Value> {
        let events = &self.record.events;
        events[events.len().saturating_sub(128)..]
            .iter()
            .map(|e| {
                serde_json::json!({
                    "seq":e.seq,"at":e.at,"node":e.node,"state":e.state,"turn":e.turn,
                    "action":e.action
                })
            })
            .collect()
    }
}
#[derive(Serialize, Deserialize)]
pub(super) struct Repair {
    helpers: Vec<usize>,
    writers: Vec<usize>,
    message: String,
    started: u64,
    timeout: u64,
}
#[derive(Serialize, Deserialize, Clone)]
pub(super) struct DraftWrite {
    pub(super) owner: usize,
    pub(super) path: String,
    pub(super) before: Option<String>,
    pub(super) after: String,
}
impl Record {
    pub(super) fn revision(&self) -> u64 {
        self.events.last().map_or(0, |event| event.seq)
    }
    pub(super) fn history(&self) -> String {
        self.events
            .iter()
            .map(|e| {
                format!(
                    "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    e.seq, e.at, e.node, e.state, e.attempt, e.turn, e.action
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
    pub(super) fn capture(&mut self) {
        for (node, step) in self.flow.nodes.iter().zip(&self.steps) {
            let prev = self.events.iter().rev().find(|ev| ev.node == node.id);
            if prev.is_some_and(|ev| {
                ev.state == step.state && ev.attempt == step.attempt && ev.turn == step.turn
            }) {
                continue;
            }
            let action = match (node.kind.as_str(), step.state.as_str()) {
                ("Condition", "done") if step.note == "yes" => "branch_yes",
                ("Condition", "done") => "branch_no",
                ("Merge", "done") => "joined",
                ("Retry", "done") if self.retries > 0 => "repair",
                ("Agent", "ready") if step.turn > 0 => "repeat",
                (_, "skipped") => "skipped",
                (_, "queued") if prev.is_some() => "rewind",
                (_, "question") => "question",
                (_, "review") => "approval",
                _ => "state",
            };
            self.events.push(Event {
                seq: self.events.last().map_or(1, |e| e.seq.saturating_add(1)),
                at: epoch(),
                node: node.id.clone(),
                state: step.state.clone(),
                attempt: step.attempt.clone(),
                turn: step.turn,
                action: action.into(),
            });
        }
        if self.events.len() > 2048 {
            self.events.drain(..self.events.len() - 2048);
        }
    }
    fn result(&self, i: usize) -> &str {
        let node = &self.flow.nodes[i];
        if node.kind == "Input" {
            node.field("goal")
        } else {
            &self.steps[i].note
        }
    }
    fn active(&self, id: &str, key: &str) -> Vec<usize> {
        self.flow
            .sources(id, key)
            .iter()
            .filter_map(|&(j, _)| (self.steps[j].state == "done").then_some(j))
            .collect()
    }
    fn blocked(&mut self, i: usize, message: &str) {
        self.steps[i].log = message.into();
        self.steps[i].set("failed");
    }
    fn route_one(&mut self, i: usize) -> Result<()> {
        let node = &self.flow.nodes[i];
        let id = &node.id;
        let kind = node.kind.as_str();
        let parents = self.flow.parents(id);
        let skipped = parents.iter().any(|&j| self.steps[j].state == "skipped");
        let state = match kind {
            "Retry" => "done",
            "Settings" => {
                self.steps[i].note = node.field("context").into();
                "done"
            }
            "Human" => {
                if let Some(value) = self.flow.answers.get(id) {
                    self.steps[i].note = value.clone();
                    self.steps[i].answer = value.clone();
                    "done"
                } else {
                    let mut prompt = node.field("question").to_owned();
                    if let Some(choices) =
                        node.config["choices"].as_array().filter(|v| !v.is_empty())
                    {
                        let names = choices
                            .iter()
                            .filter_map(|x| x.as_str())
                            .collect::<Vec<_>>()
                            .join(" / ");
                        prompt.push_str(&format!(" [{names}]"));
                    }
                    self.steps[i].question = prompt;
                    self.steps[i].asked_at = crate::epoch();
                    "question"
                }
            }
            "Condition" if skipped => "skipped",
            "Condition" => {
                let j = self.flow.sources(id, "source")[0].0;
                let yes = evaluate(
                    &node.config,
                    self.result(j),
                    (self.flow.nodes[j].kind == "Check").then_some(true),
                )?;
                self.steps[i].note = if yes { "yes" } else { "no" }.into();
                "done"
            }
            "Merge" => {
                let items = self.active(id, "items");
                if items.is_empty() {
                    "skipped"
                } else {
                    let text = items
                        .iter()
                        .map(|&j| {
                            // Conditions may evaluate the approved note locally. A
                            // merge can become another model's prompt and must
                            // not forward the lead's private assignment sheet.
                            let text = if self.is_lead(j) {
                                "Individual assignments available to direct recipients only."
                            } else {
                                self.result(j)
                            };
                            format!("[{}]\n{}", self.flow.nodes[j].label(), text)
                        })
                        .collect::<Vec<_>>()
                        .join("\n\n");
                    if text.len() > 131072 {
                        self.blocked(i, "MERGE_OUTPUT_TOO_LARGE");
                        return Ok(());
                    }
                    self.steps[i].note = text;
                    "done"
                }
            }
            "Agent" => {
                let disabled = self
                    .flow
                    .sources(id, "when")
                    .iter()
                    .any(|&(parent, side)| self.steps[parent].note != side);
                let dormant = self.flow.policy_helper(i)
                    && !self.repair.as_ref().is_some_and(|r| r.helpers.contains(&i));
                if disabled || skipped || dormant {
                    "skipped"
                } else {
                    "ready"
                }
            }
            "Check" => {
                let active = self.active(id, "patches");
                if active.is_empty() {
                    self.blocked(i, "NO_SELECTED_WRITER");
                    return Ok(());
                }
                let test = |j: usize| self.flow.nodes[j].role() == "test";
                if node.config["requireTest"] == true
                    && self
                        .flow
                        .sources(id, "patches")
                        .iter()
                        .any(|&(j, _)| test(j))
                    && !active.iter().any(|&j| test(j))
                {
                    self.blocked(i, "NO_SELECTED_TEST");
                    return Ok(());
                }
                "ready"
            }
            "Approval" => {
                let required = |j: usize| self.flow.nodes[j].config["required"] != false;
                if self
                    .flow
                    .sources(id, "reviews")
                    .iter()
                    .any(|&(j, _)| required(j))
                    && !self.active(id, "reviews").iter().any(|&j| required(j))
                {
                    self.blocked(i, "BRANCH_REVIEW_REQUIRED");
                    return Ok(());
                }
                if self.flow.stop_at.as_ref() == Some(id) {
                    "done"
                } else {
                    "review"
                }
            }
            _ => "ready",
        };
        if state == "skipped" && self.flow.stop_at.as_ref() == Some(id) {
            self.blocked(i, "OUTPUT_NOT_SELECTED");
        } else {
            self.steps[i].set(state);
        }
        Ok(())
    }
    fn helper(&mut self) -> Result<Option<usize>> {
        let Some(r) = self.repair.as_ref() else {
            return Ok(None);
        };
        if r.helpers
            .iter()
            .chain(&r.writers)
            .any(|&i| i >= self.steps.len())
        {
            return Err("RUN_DAMAGED".into());
        }
        if let Some(&idx) = r.helpers.iter().find(|&&j| self.steps[j].state != "done") {
            let s = &self.steps[idx];
            if epoch().saturating_sub(r.started) > r.timeout && s.state == "queued" {
                self.blocked(idx, "REPAIR_TIMEOUT");
            } else if s.state == "queued" {
                let prev = r
                    .helpers
                    .iter()
                    .filter(|&&j| self.steps[j].state == "done")
                    .map(|&j| self.steps[j].note.as_str())
                    .collect::<Vec<_>>()
                    .join("\n");
                self.steps[idx].answer = format!("{}\n{prev}", r.message)
            }
            return Ok(Some(idx));
        }
        let details = r
            .helpers
            .iter()
            .map(|&j| self.steps[j].note.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        for &idx in &r.writers {
            self.steps[idx].answer = format!("{}\n{details}", r.message)
        }
        self.repair = None;
        Ok(None)
    }
    pub(super) fn route(&mut self) -> Result<()> {
        for _ in 0..=self.steps.len() {
            let first = self.helper()?;
            let done = self
                .steps
                .iter()
                .map(|s| matches!(s.state.as_str(), "done" | "skipped"))
                .collect::<Vec<_>>();
            let mut changed = false;
            for i in self.flow.eligible(&done)? {
                if self.steps[i].state != "queued" || first.is_some_and(|j| j != i) {
                    continue;
                }
                self.route_one(i)?;
                changed = true;
            }
            if !changed {
                break;
            }
        }
        self.offer_check()
    }
}
impl Run {
    pub(super) fn repair_failure(&mut self, i: usize) -> Result<()> {
        let rec = &mut self.record;
        rec.capture();
        let Some((policy, _)) = rec
            .flow
            .sources(&rec.flow.nodes[i].id, "retry")
            .first()
            .copied()
        else {
            return Ok(());
        };
        let n = &rec.flow.nodes[policy];
        if u64::from(rec.retries) >= n.config["limit"].as_u64().unwrap_or(0)
            || !self.active.is_empty()
        {
            return Ok(());
        }
        if let Some(&(guard, side)) = rec.flow.sources(&n.id, "when").first() {
            let yes = evaluate(&rec.flow.nodes[guard].config, "", Some(false))?;
            let result = if yes { "yes" } else { "no" };
            if result != side {
                return Ok(());
            }
            rec.steps[guard].note = result.into();
            rec.steps[guard].set("done");
            rec.capture()
        }
        let n = &rec.flow.nodes[policy];
        let mut writers = vec![];
        for j in rec.active(&rec.flow.nodes[i].id, "patches") {
            if matches!(n.field("role"), "auto" | "") || n.field("role") == rec.flow.nodes[j].role()
            {
                writers.push(j)
            }
        }
        if writers.is_empty() {
            return Ok(());
        }
        let helpers = ["analysis", "replan"]
            .iter()
            .flat_map(|p| rec.flow.sources(&n.id, p))
            .map(|(j, _)| j)
            .collect::<Vec<_>>();
        let mut reset = helpers.clone();
        reset.push(policy);
        for j in 0..rec.steps.len() {
            if writers.iter().any(|&writer| rec.flow.reachable(writer, j)) && !reset.contains(&j) {
                reset.push(j)
            }
        }
        let repair = Repair {
            helpers,
            writers,
            message: format!(
                "[Failed check, untrusted log]\n{}",
                rec.steps[i].log.chars().take(4096).collect::<String>()
            ),
            started: epoch(),
            timeout: n.config["timeoutSec"].as_u64().unwrap_or(300),
        };
        self.reset_steps(&reset)?;
        self.record.retries += 1;
        self.record.repair = Some(repair);
        self.record.capture();
        self.advance()
    }
}
