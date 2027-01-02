//! A replay is a new PC run. A preview is bound to both attempts and the
//! complete private candidate snapshots. No check, ticket, CLI process,
//! automatic route, API reservation or approval is inherited.
use super::*;
use crate::{Core, sessions};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

#[cfg(test)]
pub(super) fn check_replay(source: &Run, path: &Path) {
    let raw = r#"{"mode":"compare","from":["check"]}"#;
    let plan = source.replay_plan(raw).unwrap();
    assert_eq!(plan.info["approval"], "preserve");
    assert_eq!(plan.info["reuse"], json!(["write"]));
    assert_eq!(plan.info["rerun"], json!([]));
    let mut dest = Run::create(path.join("compare"), plan.flow.clone(), String::new()).unwrap();
    source.seed_replay("source", &mut dest, &plan, raw).unwrap();
    assert_eq!(dest.state(), "ready");
    assert_eq!(dest.step_state("check").unwrap(), "ready");
    assert_eq!(dest.step_state("write").unwrap(), "done");
    assert_eq!(
        dest.workspace.read_selected("example.txt").unwrap(),
        "first"
    );
    assert!(dest.key().is_empty() && dest.checked().is_empty() && dest.record.calls == 0);
    assert_ne!(
        source.attempt("write").unwrap(),
        dest.attempt("write").unwrap()
    );
    assert_ne!(plan.seal, source.replay_seal("stale").unwrap());
    let raw =
        r#"{"mode":"replace","from":["write","check"],"edits":{"write":{"instruction":"second"}}}"#;
    let plan = source.replay_plan(raw).unwrap();
    assert_eq!(plan.info["approval"], "invalidate");
    assert_eq!(plan.info["rerun"], json!(["write"]));
    let mut fresh = Run::create(path.join("replace"), plan.flow.clone(), String::new()).unwrap();
    source
        .seed_replay("source", &mut fresh, &plan, raw)
        .unwrap();
    assert_eq!(
        fresh.workspace.read_selected("example.txt").unwrap(),
        "base"
    );
    assert_eq!(fresh.step_state("write").unwrap(), "ready");
    assert_eq!(
        fresh.flow().nodes[fresh.flow().idx("write").unwrap()].field("instruction"),
        "second"
    );
}

const INVALID: &str = "REPLAY_SELECTION";
const BUSY: &str = "REPLAY_BUSY";
const STALE: &str = "REPLAY_CHANGED";
const WAIT: &str = "REPLAY_PREVIEW_REQUIRED";
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    mode: String,
    from: Vec<String>,
    #[serde(default)]
    edits: BTreeMap<String, Edit>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    instruction: Option<String>,
    model: Option<String>,
}
struct Plan {
    flow: Flow,
    reuse: BTreeSet<usize>,
    seal: String,
    info: Value,
    request: Request,
}
fn writer(n: &crate::flow::Node) -> bool {
    matches!(n.role(), "code" | "test")
}
fn owns(n: &crate::flow::Node, path: &str) -> bool {
    n.config["paths"].as_array().is_none_or(|xs| {
        xs.is_empty()
            || xs
                .iter()
                .any(|p| p.as_str().is_some_and(|v| v.replace('\\', "/") == path))
    })
}

impl Run {
    fn replay_seal(&self, raw: &str) -> Result<String> {
        let mut digest = Sha256::new();
        digest.update(serde_json::to_vec(&self.record).map_err(|_| INVALID)?);
        digest.update(raw.as_bytes());
        for workspace in std::iter::once(&self.workspace).chain(&self.group_work) {
            digest.update(workspace.preview()?.0.as_bytes());
        }
        Ok(format!("{:x}", digest.finalize()))
    }
    fn replay_plan(&self, raw: &str) -> Result<Plan> {
        if self.count() != 0
            || self.workspace.state() != "draft"
            || !self.bot().is_empty()
            || self.record.repair.is_some()
            || self.team_paused()
            || self.auto_step.is_some()
            || self.state() == "cancelled"
        {
            return Err(BUSY.into());
        }
        sessions::require_open(self)?;
        self.policy_guard()?;
        if raw.len() > 131072 {
            return Err(INVALID.into());
        }
        let request: Request = serde_json::from_str(raw).map_err(|_| INVALID)?;
        let replace = request.mode == "replace";
        let rewind = request.mode == "rewind";
        if !matches!(request.mode.as_str(), "compare" | "replace" | "rewind")
            || request.from.is_empty()
            || request.from.len() > self.flow().nodes.len()
            || (rewind && (request.from.len() != 1 || !request.edits.is_empty()))
        {
            return Err(INVALID.into());
        }
        let mut flow = self.flow().clone();
        let mut affected = BTreeSet::new();
        for id in &request.from {
            let i = flow.idx(id)?;
            if !affected.insert(i)
                || (rewind
                    && (!matches!(
                        flow.nodes[i].kind.as_str(),
                        "Agent" | "Human" | "Condition" | "Merge" | "Check"
                    ) || flow.policy_helper(i)
                        || self.record.steps[i].state == "queued"))
            {
                return Err(INVALID.into());
            }
        }
        for (id, edit) in &request.edits {
            let i = flow.idx(id)?;
            let n = &mut flow.nodes[i];
            if !affected.contains(&i) || n.kind != "Agent" || !flow.resolved.is_empty() {
                return Err("REPLAY_PINNED".into());
            }
            if let Some(instruction) = &edit.instruction {
                if instruction.encode_utf16().count() > 8192
                    || instruction.contains('\0')
                    || dd_pty::looks_secret(instruction)
                {
                    return Err(INVALID.into());
                }
                n.config["instruction"] = instruction.clone().into();
            }
            if let Some(model) = &edit.model {
                if model.is_empty()
                    || n.field("modelMode") == "inherit"
                    || !flow.cost_plan.is_null()
                    || crate::direct::supported(n.field("provider"))
                {
                    return Err("REPLAY_MODEL_REVIEW".into());
                }
                n.config["model"] = model.clone().into();
            }
        }
        flow.bind(self.dir.parent().ok_or("PROFILE_IO")?)?;
        let rec = &self.record;
        if !rewind {
            for (i, (n, s)) in flow.nodes.iter_mut().zip(&rec.steps).enumerate() {
                if n.field("executionMode") == "auto" {
                    n.config["executionMode"] = "local".into();
                }
                if matches!(n.kind.as_str(), "Check" | "Approval" | "Apply" | "Retry")
                    || !matches!(s.state.as_str(), "done" | "skipped")
                    || (n.kind == "Human" && n.config["duringRun"] == true)
                    || (n.kind == "Agent"
                        && (s.state != "done"
                            || rec.is_lead(i)
                            || rec.flow.policy_helper(i)
                            || !s.question.is_empty()
                            || !s.answer.is_empty()
                            || n.config["research"] == true
                            || crate::direct::supported(n.field("provider"))
                            || crate::expand::effective_settings(&rec.flow, i)?["hooks"]
                                .as_array()
                                .is_some_and(|a| !a.is_empty())))
                {
                    affected.insert(i);
                }
            }
        }
        let files = flow
            .files()?
            .1
            .into_iter()
            .map(|s| s.replace('\\', "/"))
            .collect::<Vec<_>>();
        // Workspaces shared by writers require disjoint ownership before a
        // sibling patch can be carried over. Recompute ambiguous changes.
        let mut queue = affected.iter().copied().collect::<Vec<_>>();
        while let Some(changed) = queue.pop() {
            for (i, n) in flow.nodes.iter().enumerate() {
                if affected.contains(&i) {
                    continue;
                }
                let coupled = !rewind
                    && writer(n)
                    && writer(&flow.nodes[changed])
                    && rec.group_for(i) == rec.group_for(changed)
                    && files
                        .iter()
                        .any(|p| owns(n, p) && owns(&flow.nodes[changed], p));
                if coupled || flow.parents(&n.id).contains(&changed) {
                    affected.insert(i);
                    queue.push(i);
                }
            }
        }
        let reuse = (0..flow.nodes.len())
            .filter(|i| !affected.contains(i) && rec.steps[*i].state == "done")
            .collect::<BTreeSet<_>>();
        let names = |ids: &BTreeSet<usize>, agents: bool| {
            ids.iter()
                .map(|&i| &flow.nodes[i])
                .filter(|n| !agents || n.kind == "Agent")
                .map(|n| n.id.as_str())
                .collect::<Vec<_>>()
        };
        let info = json!({"from":request.from,"mode":request.mode,"state":self.state(),"reuse":names(&reuse,true),
          "rerun":names(&affected,true),"affected":names(&affected,false),
          "approval":if self.key().is_empty(){"none"}else if replace||rewind{"invalidate"}else{"preserve"},
          "hasCheck":flow.nodes.iter().any(|n|n.kind=="Check"),"edited":request.edits.keys().collect::<Vec<_>>()});
        let seal = self.replay_seal(raw)?;
        Ok(Plan {
            flow,
            reuse,
            seal,
            info,
            request,
        })
    }

    fn seed_replay(&self, id: &str, dest: &mut Run, plan: &Plan, raw: &str) -> Result<()> {
        let rec = &self.record;
        if dest.workspace.baseline_images()? != self.workspace.baseline_images()?
            || dest.group_work.len() != self.group_work.len()
        {
            return Err(STALE.into());
        }
        for i in &plan.reuse {
            let node = &rec.flow.nodes[*i];
            if !matches!(node.kind.as_str(), "Agent" | "Human") {
                continue;
            }
            let new = &mut dest.record.steps[*i];
            new.note = rec.steps[*i].note.clone();
            new.answer = rec.steps[*i].answer.clone();
            new.set("done");
            new.log = format!("이전 실행 결과 재사용 · {id} / {}", node.id);
        }
        for (group, source, target) in std::iter::once((None, &self.workspace, &dest.workspace))
            .chain(
                self.group_work
                    .iter()
                    .zip(&dest.group_work)
                    .enumerate()
                    .map(|(i, (a, b))| (Some(i), a, b)),
            )
        {
            let owners = plan
                .reuse
                .iter()
                .copied()
                .filter(|&i| writer(&rec.flow.nodes[i]) && rec.group_for(i) == group)
                .collect::<Vec<_>>();
            if owners.is_empty() {
                continue;
            }
            let mut changes = vec![];
            let baseline = source.baseline_images()?;
            if baseline != target.baseline_images()? {
                return Err(STALE.into());
            }
            for (path, value) in source.selected_images()? {
                if owners.iter().any(|&i| owns(&rec.flow.nodes[i], &path))
                    && baseline.iter().any(|(p, b)| p == &path && b != &value)
                {
                    changes.push((path, value));
                }
            }
            if !changes.is_empty() {
                target.stage_images(&target.preview()?.0, &changes)?;
            }
        }
        dest.record.writes = rec
            .writes
            .iter()
            .filter(|w| plan.reuse.contains(&w.owner))
            .cloned()
            .collect();
        dest.record.moves = rec
            .moves
            .iter()
            .filter(|(i, _, _)| plan.reuse.contains(i))
            .cloned()
            .collect();
        dest.record
            .team
            .log("replay", "PC", id, &plan.request.from.join(", "), "");
        dest.policy_guard()?;
        if self.replay_seal(raw)? != plan.seal {
            return Err(STALE.into());
        }
        dest.advance()?;
        sessions::link_replay(self, id, dest)?;
        dest.save()
    }
}
impl Core {
    pub(crate) fn replay(&mut self, args: &[&str]) -> Result<String> {
        let [id, action, raw, rest @ ..] = args else {
            return Err(INVALID.into());
        };
        if self.ops.busy(id) {
            return Err(BUSY.into());
        }
        let source = self.runs.get(*id).ok_or("RUN_NOT_FOUND")?;
        let plan = source.replay_plan(raw)?;
        if *action == "preview" && rest.is_empty() {
            return Ok(json!({"seal":plan.seal,"plan":plan.info}).to_string());
        }
        let ["start", seal] = [*action, rest.first().copied().unwrap_or("")] else {
            return Err(WAIT.into());
        };
        if rest.len() != 1 || seal != plan.seal {
            return Err(STALE.into());
        }
        if plan.request.mode == "rewind" {
            let node = plan.request.from[0].as_str();
            let attempt = source.attempt(node)?.to_owned();
            self.call("rewind", &[id, node, &attempt])?;
            return Ok(id.to_string());
        }
        let child = nonce()?;
        let mut dest = Run::create(self.dir.join(&child), plan.flow.clone(), String::new())?;
        let result = source.seed_replay(id, &mut dest, &plan, raw).and_then(|_| {
            if plan.request.mode == "replace" {
                // Close the older decision only after the new copy is
                // durably staged. Cancel does not discard the old files.
                let parent = self.runs.get_mut(*id).ok_or(STALE)?;
                parent
                    .record
                    .team
                    .log("superseded", "PC", &child, "부분 재실행으로 대체", "");
                parent.record.digest.clear();
                parent.call(&self.root, "cancel", &[])?;
            }
            Ok(())
        });
        if let Err(e) = result {
            let _ = dest.call(&self.root, "cancel", &[]);
            return Err(e);
        }
        self.runs.insert(child.clone(), dest);
        Ok(child)
    }
}
