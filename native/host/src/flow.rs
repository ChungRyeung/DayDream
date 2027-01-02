//! Typed schema-1 DAG. A node is eligible only after every upstream
//! producer has completed. Files, approval and the final sink are bound.
use crate::{Result, one, valid_id};
use dd_engine::WorkflowGraph;
use dd_rules::V;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{collections::HashSet, path::PathBuf};

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct Flow {
    pub schema: u32,
    pub name: String,
    pub nodes: Vec<Node>,
    pub edges: Vec<Edge>,
    #[serde(default)]
    pub local_only: bool,
    #[serde(default)]
    pub scope: String,
    /// Terminal only for a PC output preview. Can never grant Apply.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop_at: Option<String>,
    #[serde(default = "default_parallel")]
    pub max_parallel: usize,
    #[serde(default = "default_calls")]
    pub max_calls: usize,
    #[serde(default, skip_serializing_if = "Value::is_null")]
    pub cost_plan: Value,
    #[serde(default = "default_timeout")]
    pub timeout_sec: u64,
    /// Provenance only. Resolved definitions are expanded into immutable
    /// nodes before a run is persisted; this list is never dereferenced.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub resolved: Vec<Version>,
    #[serde(default = "default_execution")]
    pub execution_version: u32,
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub answers: std::collections::BTreeMap<String, String>,
}
fn default_execution() -> u32 {
    1
}
#[derive(Serialize, Deserialize, Clone)]
pub struct Version {
    pub name: String,
    pub version: u64,
    pub digest: String,
}
fn default_parallel() -> usize {
    4
}
fn default_calls() -> usize {
    12
}
fn default_timeout() -> u64 {
    480
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Node {
    pub id: String,
    pub kind: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub x: i32,
    #[serde(default)]
    pub y: i32,
    pub config: Value,
}
impl Node {
    pub(crate) fn local_agent(&self) -> bool {
        self.kind == "Agent" && matches!(self.field("provider"), "ollama" | "lmstudio")
    }
    pub fn field(&self, name: &str) -> &str {
        self.config[name].as_str().unwrap_or("")
    }
    pub fn role(&self) -> &str {
        match self.kind.as_str() {
            "Agent" => self.field("role"),
            "Workspace" => "workspace",
            "Input" => "input",
            "Check" => "check",
            "Approval" => "approval",
            "Apply" => "apply",
            "Human" => "human",
            "Condition" => "condition",
            "Retry" => "retry",
            "Merge" => "merge",
            "Settings" => "settings",
            _ => "unsupported",
        }
    }
    pub fn label(&self) -> String {
        one(if self.label.is_empty() {
            self.role()
        } else {
            &self.label
        })
    }
}
#[derive(Serialize, Deserialize, Clone)]
pub struct Edge {
    pub from: String,
    pub to: String,
}
fn link(a: &str, b: &str, out: &str, input: &str) -> bool {
    matches!(
        (a, b, out, input),
        ("input", "plan" | "code" | "test", "request", "request")
            | (
                "workspace",
                "plan" | "code" | "test",
                "workspace",
                "workspace"
            )
            | ("plan", "code" | "test", "plan", "plan")
            | ("code" | "test", "check", "patch", "patches")
            | ("check", "review", "final", "target")
            | ("check", "approval" | "apply", "final", "final")
            | ("check", "approval" | "apply", "finalChecks", "checks")
            | ("review", "approval", "findings", "reviews")
            | ("plan", "approval", "plan", "summary")
            | ("approval", "apply", "approval", "approval")
            | (
                "input",
                "condition" | "merge",
                "request",
                "source" | "items"
            )
            | ("human", "condition" | "merge", "answer", "source" | "items")
            | (
                "human",
                "plan" | "code" | "test" | "review",
                "answer",
                "answer"
            )
            | ("plan", "condition" | "merge", "plan", "source" | "items")
            | ("merge", "condition", "results", "source")
            | ("code" | "test", "condition", "patch", "source")
            | ("check", "condition", "checks", "source")
            | (
                "condition",
                "plan" | "code" | "test" | "review" | "retry",
                "yes" | "no",
                "when"
            )
            | ("review", "merge", "findings", "items")
            | (
                "merge",
                "plan" | "code" | "test" | "review",
                "results",
                "results"
            )
            | ("plan", "retry", "plan", "analysis" | "replan")
            | ("retry", "check", "policy", "retry")
            | ("plan", "plan", "plan", "plan")
            | ("test" | "code", "test" | "code", "patch", "reference")
            | (
                "settings",
                "plan" | "code" | "test" | "review",
                "settings",
                "settings"
            )
            | ("workspace", "review", "workspace", "workspace")
            | ("input", "review", "request", "target")
            | ("plan", "review", "plan", "target")
            | ("code" | "test", "review", "patch", "target")
            | (
                "check",
                "review",
                "candidate" | "checks" | "finalChecks",
                "target"
            )
    )
}
pub const RESOURCE_FIELDS: [(&str, &str); 3] = [
    ("skills", "skill"),
    ("contexts", "context"),
    ("hooks", "hook"),
];
pub(crate) fn has_refs(c: &Value) -> bool {
    RESOURCE_FIELDS
        .iter()
        .map(|(k, _)| *k)
        .chain(["memoryIds"])
        .any(|k| {
            c.get(k)
                .is_some_and(|v| v.as_array().is_none_or(|a| !a.is_empty()))
        })
}
impl Flow {
    pub(crate) fn has_resources(&self) -> bool {
        self.nodes.iter().any(|n| has_refs(&n.config))
    }
    /// Validate effective recipients, after resolving settings overrides and
    /// expanding subflows. An imported graph cannot opt a hosted model into
    /// reading a file or a remembered project decision.
    fn resource_scope(&self) -> Result<()> {
        if !self.has_resources() {
            return Ok(());
        }
        let mut mixed = false;
        for (i, n) in self
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.kind == "Agent")
        {
            let effective = crate::expand::effective_settings(self, i)?;
            if !n.local_agent() {
                mixed = true;
                if has_refs(&effective) || has_refs(&n.config) {
                    return Err(format!("LOCAL_RESOURCE_ONLY {}", n.id));
                }
            }
            for key in RESOURCE_FIELDS.iter().map(|(k, _)| *k).chain(["memoryIds"]) {
                if effective[key].as_array().is_some_and(|a| a.len() > 16) {
                    return Err(format!("RESOURCE_LIMIT {} {key}", n.id));
                }
            }
        }
        // All-local graphs retain the existing local-only promise (including
        // remote and automation restrictions). A mixed graph never acquires it.
        if !mixed && !self.local_only {
            return Err("RESOURCE_REVIEW_REQUIRED".into());
        }
        Ok(())
    }
    pub fn paid(&self) -> bool {
        self.nodes
            .iter()
            .any(|n| crate::direct::supported(n.field("provider")))
    }
    pub fn bind(&mut self, base: &std::path::Path) -> Result<()> {
        self.validate()?;
        let root = self.files()?.0;
        for node in &mut self.nodes {
            if let Some(ids) = node
                .config
                .get_mut("memoryIds")
                .and_then(Value::as_array_mut)
            {
                for id in ids {
                    let p = crate::resources::memory::resolve(
                        base,
                        &root,
                        id.as_str().ok_or("REVIEW_MEMORY")?,
                    )?;
                    *id = Value::String(p.id);
                }
            }
            for (field, kind) in RESOURCE_FIELDS {
                if let Some(list) = node.config.get_mut(field).and_then(Value::as_array_mut) {
                    for key in list {
                        let binding = crate::resources::binding(
                            base,
                            kind,
                            key.as_str().ok_or("INVALID_RESOURCE")?,
                        )?;
                        *key = Value::String(binding);
                    }
                }
            }
        }
        if self.has_resources() {
            for (index, node) in self
                .nodes
                .iter()
                .enumerate()
                .filter(|(_, n)| n.local_agent())
            {
                let settings = crate::expand::effective_settings(self, index)?;
                for id in settings["memoryIds"].as_array().into_iter().flatten() {
                    crate::resources::memory::resolve(
                        base,
                        &root,
                        id.as_str().ok_or("REVIEW_MEMORY")?,
                    )?
                    .check_role(node.role())?;
                }
            }
        }
        Ok(())
    }
    pub fn idx(&self, id: &str) -> Result<usize> {
        self.nodes
            .iter()
            .position(|n| n.id == id)
            .ok_or_else(|| "NODE_NOT_FOUND".into())
    }
    pub fn parents(&self, id: &str) -> Vec<usize> {
        self.nodes
            .iter()
            .enumerate()
            .filter_map(|(i, n)| {
                self.edges
                    .iter()
                    .any(|e| {
                        e.to.split('.').next() == Some(id)
                            && e.from.split('.').next() == Some(&n.id)
                    })
                    .then_some(i)
            })
            .collect()
    }
    pub fn sources(&self, id: &str, port: &str) -> Vec<(usize, &str)> {
        self.edges
            .iter()
            .filter_map(|e| {
                if e.to.split_once('.')? != (id, port) {
                    return None;
                }
                let (source, signal) = e.from.split_once('.')?;
                Some((self.idx(source).ok()?, signal))
            })
            .collect()
    }
    pub fn policy_helper(&self, i: usize) -> bool {
        self.nodes[i].role() == "plan"
            && self.nodes.iter().filter(|n| n.kind == "Retry").any(|n| {
                ["analysis", "replan"]
                    .iter()
                    .any(|p| self.sources(&n.id, p).iter().any(|x| x.0 == i))
            })
    }
    // An advisory synthesis follows independent final reviews. It is never
    // a review vote and cannot stand in for any review or approval edge.
    fn valid_summary(&self, planner: &str, approval: &str) -> Result<bool> {
        let n = &self.nodes[self.idx(planner)?];
        if n.role() != "plan"
            || n.config["readOnly"] != true
            || n.config["orchestrator"] == true
            || !self.sources(planner, "when").is_empty()
            || self
                .edges
                .iter()
                .filter(|e| e.from.split_once('.').is_some_and(|(id, _)| id == planner))
                .count()
                != 1
        {
            return Ok(false);
        }
        let merged = self.sources(planner, "results");
        let &[(group, "results")] = merged.as_slice() else {
            return Ok(false);
        };
        if self.nodes[group].kind != "Merge" {
            return Ok(false);
        }
        let items = self.sources(&self.nodes[group].id, "items");
        let votes = self.sources(approval, "reviews");
        Ok(items.len()>=2&&items.iter().all(|&(i,port)|{
            let reviewer=&self.nodes[i];
            port=="findings"&&reviewer.role()=="review"&&votes.contains(&(i,port))
            &&matches!(self.sources(&reviewer.id,"target").as_slice(),[(j,"final")] if self.nodes[*j].kind=="Check")
        }))
    }
    pub fn reachable(&self, source: usize, target: usize) -> bool {
        let mut seen = HashSet::new();
        let mut work = vec![target];
        while let Some(i) = work.pop() {
            if i == source {
                return true;
            }
            if seen.insert(i) {
                work.extend(self.parents(&self.nodes[i].id))
            }
        }
        false
    }
    pub fn files(&self) -> Result<(PathBuf, Vec<String>)> {
        let ws = self
            .nodes
            .iter()
            .find(|n| n.kind == "Workspace")
            .ok_or("WORKSPACE_REQUIRED")?;
        if !matches!(ws.field("base"), "current" | "") {
            return Err("WORKSPACE_BASE_UNSUPPORTED".into());
        }
        let path = PathBuf::from(ws.field("dir"));
        let mut files = vec![];
        for key in ["files", "tests", "create", "moveTargets"] {
            if let Some(values) = ws.config.get(key) {
                for v in values.as_array().ok_or("FILES_REQUIRED")? {
                    let s = v.as_str().ok_or("INVALID_FILE")?;
                    if !files.iter().any(|f: &String| f == s) {
                        files.push(s.to_owned())
                    }
                }
            }
        }
        if files.is_empty() || files.len() > 48 {
            return Err("SELECT_PROJECT_FILES".into());
        }
        Ok((path, files))
    }
    pub fn validate(&self) -> Result<()> {
        if self.schema != 1
            || self.nodes.len() > 48
            || self.edges.len() > 256
            || self.name.len() > 512
            || !(1..=16).contains(&self.max_parallel)
            || !(1..=256).contains(&self.max_calls)
            || !(1..=86400).contains(&self.timeout_sec)
        {
            return Err("FLOW_LIMIT".into());
        }
        let mut ids = HashSet::new();
        for n in &self.nodes {
            if !valid_id(&n.id) || !ids.insert(&n.id) || !n.config.is_object() {
                return Err("INVALID_NODE".into());
            }
            n.validate_mode(self)?;
            for key in RESOURCE_FIELDS.iter().map(|(k, _)| *k).chain(["memoryIds"]) {
                if let Some(value) = n.config.get(key) {
                    if !matches!(n.kind.as_str(), "Agent" | "Settings") {
                        return Err("RESOURCE_NODE".into());
                    }
                    let values = value.as_array().ok_or("RESOURCE_REVIEW_REQUIRED")?;
                    if values.len() > 16
                        || values.iter().enumerate().any(|(i, v)| {
                            v.as_str().is_none_or(|s| {
                                s.is_empty() || s.len() > 256 || s.chars().any(char::is_control)
                            }) || values[..i].contains(v)
                        })
                    {
                        return Err("RESOURCE_REVIEW_REQUIRED".into());
                    }
                }
            }
            if n.kind == "Agent" {
                if !matches!(n.role(), "plan" | "code" | "test" | "review") {
                    return Err("UNSUPPORTED_ROLE".into());
                }
                let provider = n.field("provider");
                if !matches!(
                    provider,
                    "codex"
                        | "claude"
                        | "gemini"
                        | "ollama"
                        | "lmstudio"
                        | "manual"
                        | "antigravity"
                ) && !crate::direct::supported(provider)
                {
                    return Err("PROVIDER_UNAVAILABLE".into());
                }
                if self.local_only
                    && !matches!(provider, "ollama" | "lmstudio")
                    && !(provider == "manual" && n.field("executionMode") == "manual")
                {
                    return Err("LOCAL_ONLY".into());
                }
            } else if n.role() == "unsupported" {
                return Err(format!("UNSUPPORTED_NODE {}", one(&n.kind)));
            }
        }
        if !self.cost_plan.is_null() {
            let rates = dd_client::cost::rows(&self.cost_plan)?;
            let mut agents = self.nodes.iter().filter(|n| n.kind == "Agent");
            if rates.len() != agents.clone().count()
                || agents.any(|n| {
                    !rates.iter().any(|r| {
                        r["id"] == n.id
                            && r["provider"] == n.field("provider")
                            && r["model"] == n.field("model")
                    })
                })
            {
                return Err(dd_client::cost::CHANGED.into());
            }
        }
        let count = |s: &str| self.nodes.iter().filter(|n| n.kind == s).count();
        if count("Input") != 1
            || count("Workspace") != 1
            || count("Agent") == 0
            || !matches!(
                self.scope.as_str(),
                "applicable" | "proposal_only" | "read_only"
            )
            || count("Check") > 1
            || count("Approval")
                != usize::from(
                    self.scope == "applicable"
                        || self
                            .nodes
                            .iter()
                            .any(|n| n.kind == "Approval" && self.stop_at.as_ref() == Some(&n.id)),
                )
            || count("Apply") != usize::from(self.scope == "applicable")
            || (self.scope == "read_only"
                && (count("Check") != 0
                    || self
                        .nodes
                        .iter()
                        .any(|n| matches!(n.role(), "code" | "test"))))
        {
            return Err("INCOMPLETE_FLOW".into());
        }
        for e in &self.edges {
            let (a, o) = e.from.split_once('.').ok_or("BAD_PORT")?;
            let (b, i) = e.to.split_once('.').ok_or("BAD_PORT")?;
            if !link(
                self.nodes[self.idx(a)?].role(),
                self.nodes[self.idx(b)?].role(),
                o,
                i,
            ) {
                return Err("BAD_CONNECTION".into());
            }
            if i == "summary" && !self.valid_summary(a, b)? {
                return Err("INVALID_REVIEW_SUMMARY".into());
            }
        }
        crate::expand::validate_runtime(self)?;
        self.validate_output()?;
        self.resource_scope()?;
        crate::run::red_green::validate(self)?;
        self.graph()?;
        if self.scope != "applicable" {
            let check = self.nodes.iter().position(|n| n.kind == "Check");
            for (i, n) in self.nodes.iter().enumerate() {
                if (n.kind == "Agent" && self.parents(&n.id).is_empty())
                    || (matches!(n.role(), "code" | "test")
                        && check.is_some_and(|sink| !self.reachable(i, sink)))
                {
                    return Err(format!("DISCONNECTED {}", n.id));
                }
            }
            self.files()?;
            return Ok(());
        }
        let sink = self
            .nodes
            .iter()
            .position(|n| n.kind == "Apply")
            .ok_or("NO_SINK")?;
        let approval = self
            .nodes
            .iter()
            .position(|n| n.kind == "Approval")
            .ok_or("NO_APPROVAL")?;
        let check = self
            .nodes
            .iter()
            .position(|n| n.kind == "Check")
            .ok_or("NO_CHECK")?;
        for (i, n) in self.nodes.iter().enumerate() {
            if !self.reachable(i, sink)
                || (n.kind == "Agent" && self.parents(&n.id).is_empty())
                || (matches!(n.role(), "code" | "test") && !self.reachable(i, check))
            {
                return Err(format!("DISCONNECTED {}", n.id));
            }
        }
        if !self.reachable(check, approval) || !self.reachable(approval, sink) {
            return Err("NO_APPROVAL_PATH".into());
        }
        self.files()?;
        Ok(())
    }
    pub fn graph(&self) -> Result<WorkflowGraph> {
        let tasks = self
            .nodes
            .iter()
            .map(|n| {
                let inputs = self
                    .parents(&n.id)
                    .iter()
                    // Retry.when is a failure-only feedback control, not a
                    // prerequisite for the first pass. No other cycles allowed.
                    .filter(|&&i| !(n.kind == "Retry" && self.nodes[i].kind == "Condition"))
                    .map(|&i| V::from(self.nodes[i].id.clone()))
                    .collect();
                V::object([("id", n.id.clone().into()), ("after", V::Arr(inputs))])
            })
            .collect();
        WorkflowGraph::new(&V::object([("tasks", V::Arr(tasks))])).map_err(String::from)
    }
    pub fn eligible(&self, done: &[bool]) -> Result<Vec<usize>> {
        let mut graph = self.graph()?;
        let pending = |g: &mut WorkflowGraph, id: Option<&str>| -> Result<Vec<usize>> {
            let step = g.advance(id)?;
            step.get("ready")
                .and_then(V::list)
                .ok_or("NO_PROGRESS")?
                .iter()
                .map(|v| self.idx(v.text().unwrap_or("")))
                .collect()
        };
        let mut open = pending(&mut graph, None)?;
        let mut ready = vec![];
        while let Some(i) = open.pop() {
            if done[i] {
                open.extend(pending(&mut graph, Some(&self.nodes[i].id))?)
            } else {
                ready.push(i)
            }
        }
        ready.sort();
        Ok(ready)
    }
}
