//! An Input target is an exact test ID, never a runner option or a log
//! substring. Only the checker worker can populate a receipt. Bind it to the
//! exact copy, run step and pinned target set before exposing an approval.
use super::*;
use serde_json::json;
mod baseline;
use baseline::Cases;
pub(super) use baseline::inspect;
use std::{collections::BTreeSet, sync::mpsc};
#[cfg(test)]
mod tests;
const INVALID: &str = "INVALID_TARGETS";
const REQUIRED: &str = "TARGET_EVIDENCE_REQUIRED";
const BAD: &str = "CHECK_EVIDENCE";
pub(super) fn cargo(log: &str) -> Result<BTreeSet<String>> {
    let mut suite = None;
    let mut ids = BTreeSet::new();
    for line in log.lines() {
        if let Some(text) = line.strip_prefix("running ") {
            let (n, unit) = text.split_once(' ').ok_or(BAD)?;
            if suite.is_some() || !matches!(unit, "test" | "tests") {
                return Err(BAD.into());
            }
            suite = Some((n.parse::<usize>().map_err(|_| BAD)?, ids.len()));
        } else if let Some(rest) = line.strip_prefix("test result: ") {
            let (n, start) = suite.take().ok_or(BAD)?;
            if n != ids.len() - start
                || !rest.starts_with(&format!(
                    "ok. {n} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;"
                ))
            {
                return Err(BAD.into());
            }
        } else if let Some(name) = line.strip_prefix("test ") {
            let name = name.strip_suffix(" ... ok").ok_or(BAD)?;
            if suite.is_none() || name.is_empty() || !ids.insert(name.to_owned()) {
                return Err(BAD.into());
            }
        }
    }
    if suite.is_some() || ids.is_empty() {
        return Err(BAD.into());
    }
    Ok(ids)
}
pub(super) fn ids(flow: &Flow) -> Result<Vec<String>> {
    let Some(v) = flow
        .nodes
        .iter()
        .find(|n| n.kind == "Input")
        .and_then(|n| n.config.get("targets"))
    else {
        return Ok(vec![]);
    };
    let items = v.as_array().filter(|v| v.len() <= 128).ok_or(INVALID)?;
    let mut result = Vec::new();
    for item in items {
        let name = item.as_str().ok_or(INVALID)?.trim();
        if name.is_empty()
            || name.chars().count() > 300
            || name.chars().any(char::is_control)
            || dd_pty::looks_secret(name)
            || result.iter().any(|n| n == name)
        {
            return Err(INVALID.into());
        }
        result.push(name.to_string());
    }
    Ok(result)
}
pub(super) fn instructions(flow: &Flow, task: &mut String) -> Result<()> {
    let targets = ids(flow)?;
    if !targets.is_empty() {
        task.push_str(&format!("\nRequired test IDs: {}\n", json!(targets)));
    }
    Ok(())
}
pub(super) fn validate(flow: &Flow) -> Result<()> {
    if ids(flow)?.is_empty() {
        return Ok(());
    }
    if !flow.nodes.iter().any(|n| n.kind == "Check") || tests(flow)?.is_empty() {
        return Err("TARGET_CHECK_REQUIRED".into());
    }
    Ok(())
}
pub(super) fn tests(flow: &Flow) -> Result<Vec<String>> {
    let ws = &flow
        .nodes
        .iter()
        .find(|n| n.kind == "Workspace")
        .ok_or(INVALID)?
        .config;
    let mut paths = Vec::new();
    for field in ["tests", "create"] {
        if let Some(values) = ws.get(field) {
            for v in values.as_array().ok_or(INVALID)? {
                let path = v.as_str().ok_or(INVALID)?.replace('\\', "/");
                if paths.contains(&path) {
                    return Err(INVALID.into());
                }
                paths.push(path);
            }
        }
    }
    Ok(paths)
}
#[derive(Serialize, Deserialize, Default)]
pub(super) struct Receipt {
    baseline: String,
    before: Cases,
    after: Cases,
    #[serde(default)]
    accepted: String,
    targets: Vec<String>,
    executed: BTreeSet<String>,
    runner: String,
    hash: String,
    attempt: String,
    candidate: bool,
}
pub(super) struct Reporter {
    runner: String,
    hash: String,
    targets: Vec<String>,
    tx: mpsc::Sender<Receipt>,
}
impl Reporter {
    pub(super) fn submit(
        &self,
        baseline: &str,
        base: BTreeSet<String>,
        executed: BTreeSet<String>,
    ) -> Result<String> {
        self.compare(
            baseline,
            baseline::passing(base),
            baseline::passing(executed),
        )
    }
    pub(super) fn compare(&self, baseline: &str, before: Cases, after: Cases) -> Result<String> {
        let executed: BTreeSet<String> = after.keys().cloned().collect();
        if baseline.is_empty()
            || before.is_empty()
            || before.len() > 4096
            || before.keys().any(|s| {
                s.len() > 2048 || s.chars().any(char::is_control) || dd_pty::looks_secret(s)
            })
        {
            return Err(BAD.into());
        }
        if executed.is_empty()
            || executed.len() > 4096
            || executed.iter().any(|s| {
                s.trim() != s
                    || s.is_empty()
                    || s.len() > 2048
                    || s.chars().any(char::is_control)
                    || dd_pty::looks_secret(s)
            })
        {
            return Err(BAD.into());
        }
        let executed = web_ids(&self.runner, executed, &self.targets)?;
        let missing = self
            .targets
            .iter()
            .filter(|s| !executed.contains(*s))
            .cloned()
            .collect::<Vec<_>>();
        let count = executed.len();
        let remaining = after.values().filter(|cause| !cause.is_empty()).count();
        let status = baseline::compare(&self.runner, &self.targets, &before, &after);
        self.tx
            .send(Receipt {
                baseline: baseline.into(),
                before,
                after,
                targets: self.targets.clone(),
                executed,
                runner: self.runner.clone(),
                hash: self.hash.clone(),
                ..Receipt::default()
            })
            .map_err(|_| REQUIRED)?;
        if !missing.is_empty() {
            return Err(format!(
                "CHECK_FAILED 1\nTARGET_MISSING {}",
                missing.join(", ")
            ));
        }
        status.map_err(|reason| format!("CHECK_FAILED 1\n{reason}"))?;
        Ok(format!(
            "{} · {}개 실행 · 목표 {}개 통과 · 기존 실패 {remaining}개",
            self.runner,
            count,
            self.targets.len()
        ))
    }
}
impl Run {
    pub(super) fn accept_existing(&mut self, key: &str) -> Result<String> {
        let rec = &mut self.record;
        if rec.state != "review"
            || key.is_empty()
            || key != rec.digest
            || self.workspace.preview()?.0 != rec.checked
            || !self.active.is_empty()
        {
            return Err("STALE_CONFIRMATION".into());
        }
        rec.require_decision()?;
        rec.require_targets(&rec.checked)?;
        let receipt = rec.target_receipt.as_mut().ok_or(REQUIRED)?;
        if !receipt.after.values().any(|c| !c.is_empty()) {
            return Err("NO_EXISTING_FAILURE".into());
        }
        receipt.accepted = key.into();
        if let Err(e) = self.save() {
            if let Some(r) = self.record.target_receipt.as_mut() {
                r.accepted.clear()
            }
            return Err(e);
        }
        self.target_report()
    }
    pub(crate) fn post_targets(&self) -> Result<Vec<String>> {
        ids(self.flow())
    }
    pub(super) fn reporter(&mut self, tool: &str, hash: &str) -> Result<Option<Reporter>> {
        let targets = ids(self.flow())?;
        if targets.is_empty() {
            return Ok(None);
        }
        let (tx, rx) = mpsc::channel();
        self.target_rx = Some(rx);
        self.record.target_receipt = None;
        Ok(Some(Reporter {
            runner: tool.into(),
            hash: hash.into(),
            targets,
            tx,
        }))
    }
    pub(super) fn collect_targets(&mut self, i: usize, result: jobs::Output) -> jobs::Output {
        if self.flow().nodes[i].kind != "Check" || ids(self.flow())?.is_empty() {
            return result;
        }
        if let Some(mut receipt) = self.target_rx.take().and_then(|rx| rx.try_recv().ok()) {
            receipt.attempt = self.record.steps[i].attempt.clone();
            receipt.candidate = self.group_check.is_some();
            if self.checking.as_ref() != Some(&receipt.hash) {
                return Err(REQUIRED.into());
            }
            self.record.target_receipt = Some(receipt);
        } else if result.is_ok() {
            return Err(REQUIRED.into());
        }
        result
    }
    pub(super) fn target_report(&self) -> Result<String> {
        let required = ids(self.flow())?;
        let r = self.record.target_receipt.as_ref();
        let current = !required.is_empty()
            && self.record.require_targets(&self.record.checked).is_ok()
            && self
                .workspace
                .preview()
                .is_ok_and(|(h, _)| h == self.record.checked);
        let absent = required
            .iter()
            .filter(|s| r.is_none_or(|r| !r.executed.contains(*s)))
            .collect::<Vec<_>>();
        let blank = BTreeSet::new();
        let mut existing = Vec::new();
        let mut failed = Vec::new();
        let mut fixed = Vec::new();
        if let Some(r) = r {
            for (name, cause) in &r.after {
                if !cause.is_empty() {
                    failed.push(name);
                    if r.before.get(name) == Some(cause) {
                        existing.push(name)
                    }
                } else if r.before.get(name).is_some_and(|s| !s.is_empty()) {
                    fixed.push(name)
                }
            }
        }
        serde_json::to_string(&json!({
            "baseline":r.map_or("",|r|&r.baseline),"failed":failed,"existing":existing,"fixed":fixed,
            "accepted":r.is_some_and(|r| !r.accepted.is_empty()&&r.accepted==self.record.digest),
            "targets":required,"executed":r.map_or(&blank,|r|&r.executed),"missing":absent,
            "current":current,"runner":r.map_or("",|r|&r.runner),"hash":r.map_or("",|r|&r.hash),
            "candidate":r.is_some_and(|r|r.candidate)
        }))
        .map_err(|_| BAD.into())
    }
}
pub(crate) fn check_post_targets(
    tool: &str,
    tests: &[String],
    report: &str,
    targets: &[String],
) -> Result<()> {
    if targets.is_empty() {
        return Ok(());
    }
    let passed = super::red_green::passed(tool, tests, report)?;
    let names = web_ids(tool, passed, targets)?;
    if targets.iter().any(|s| !names.contains(s)) {
        return Err("TARGET_MISSING".into());
    }
    Ok(())
}
impl Record {
    pub(super) fn require_existing_consent(&self) -> Result<()> {
        if let Some(receipt) = self.target_receipt.as_ref()
            && receipt.after.values().any(|cause| !cause.is_empty())
            && (self.digest.is_empty() || receipt.accepted != self.digest)
        {
            return Err("EXISTING_FAILURE_CONFIRMATION".into());
        }
        Ok(())
    }
    pub(super) fn require_targets(&self, hash: &str) -> Result<()> {
        let targets = ids(&self.flow)?;
        if targets.is_empty() {
            return Ok(());
        }
        let receipt = self.target_receipt.as_ref().ok_or(REQUIRED)?;
        baseline::compare(&receipt.runner, &targets, &receipt.before, &receipt.after)?;
        if receipt.baseline.is_empty()
            || web_ids(
                &receipt.runner,
                receipt.after.keys().cloned().collect(),
                &targets,
            )? != receipt.executed
        {
            return Err(REQUIRED.into());
        }
        let i = self
            .flow
            .nodes
            .iter()
            .position(|n| n.kind == "Check")
            .ok_or(REQUIRED)?;
        if hash.is_empty()
            || receipt.hash != hash
            || receipt.targets != targets
            || self.steps[i].attempt != receipt.attempt
            || receipt.candidate
            || receipt
                .targets
                .iter()
                .any(|id| !receipt.executed.contains(id))
        {
            return Err(REQUIRED.into());
        }
        Ok(())
    }
}
// Accept web report spellings only as exact, unambiguous conversions of
// collected identifiers. A substring or an unqualified method never suffices.
fn web_ids(tool: &str, ids: BTreeSet<String>, wanted: &[String]) -> Result<BTreeSet<String>> {
    let mut result = BTreeSet::new();
    for id in ids {
        let web = match tool {
            "pytest" | "vitest" => id.split_once("::").map(|(source, name)| {
                let module = if tool == "pytest" {
                    source.trim_end_matches(".py").replace('/', ".")
                } else {
                    source.to_string()
                };
                format!("{module} :: {name}")
            }),
            "python" => id
                .rsplit_once('.')
                .map(|(module, name)| format!("{module} :: {name}")),
            _ => None,
        };
        let selected = web
            .filter(|alt| wanted.contains(alt) && !wanted.contains(&id))
            .unwrap_or(id);
        if !result.insert(selected) {
            return Err(BAD.into());
        }
    }
    Ok(result)
}
