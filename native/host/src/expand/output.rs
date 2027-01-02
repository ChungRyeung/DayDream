//! Select an output from the editor by walking *only* incoming edges. Keep
//! the serialized graph until after projection so that library references,
//! pinned fragments and policy fields still go through the normal resolver.
use super::{BTreeSet, Flow, MAX_EDGES, MAX_NODES, Result, Value, parts};
use serde_json::json;

const INVALID: &str = "INVALID_OUTPUT";
impl Flow {
    pub(crate) fn pc_output_or_tools(&self) -> bool {
        self.stop_at.is_some()
            || self
                .nodes
                .iter()
                .any(|n| n.config.get("localSteps").is_some())
    }
    pub(crate) fn validate_output(&self) -> Result<()> {
        let Some(id) = &self.stop_at else {
            return Ok(());
        };
        let sink = self.idx(id)?;
        let checked = self.nodes.iter().any(|n| n.kind == "Check");
        let writing = self
            .nodes
            .iter()
            .any(|n| matches!(n.role(), "code" | "test"));
        if id.len() > 40
            || !matches!(
                self.nodes[sink].kind.as_str(),
                "Agent" | "Merge" | "Check" | "Approval"
            )
            || self.scope
                != if checked || writing {
                    "proposal_only"
                } else {
                    "read_only"
                }
            || self.nodes.iter().enumerate().any(|(i, n)| {
                (!matches!(n.kind.as_str(), "Input" | "Workspace") && !self.reachable(i, sink))
                    || (!checked
                        && (n.kind == "Approval"
                            || (n.kind == "Input"
                                && n.config["targets"]
                                    .as_array()
                                    .is_some_and(|a| !a.is_empty()))))
            })
        {
            return Err(INVALID.into());
        }
        Ok(())
    }
}

pub(crate) fn project_output(raw: &str, id: &str) -> Result<String> {
    if raw.len() > 1024 * 1024 {
        return Err(INVALID.into());
    }
    let mut graph: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    let flow: Flow = serde_json::from_str(raw).map_err(|_| INVALID)?;
    if flow.nodes.len() > MAX_NODES
        || flow.edges.len() > MAX_EDGES
        || flow
            .nodes
            .iter()
            .map(|n| &n.id)
            .collect::<BTreeSet<_>>()
            .len()
            != flow.nodes.len()
    {
        return Err(INVALID.into());
    }
    let target = flow.idx(id)?;
    let end = &flow.nodes[target];
    if !matches!(
        end.kind.as_str(),
        "Agent" | "Merge" | "Check" | "Approval" | "Apply"
    ) {
        return Err(INVALID.into());
    }
    let mut stack = vec![target];
    let mut keep = BTreeSet::new();
    while let Some(i) = stack.pop() {
        let node = &flow.nodes[i];
        if keep.insert(node.id.as_str()) {
            stack.extend(flow.parents(&node.id));
        }
    }
    for kind in ["Workspace", "Input"] {
        let roots = flow
            .nodes
            .iter()
            .filter(|n| n.kind == kind)
            .collect::<Vec<_>>();
        let [root] = roots.as_slice() else {
            return Err(INVALID.into());
        };
        keep.insert(&root.id);
    }
    let apply = end.kind == "Apply";
    if apply
        && (flow.scope != "applicable"
            || graph.get("stopAt").is_some()
            || flow.nodes.iter().any(|n| {
                !keep.contains(n.id.as_str())
                    && n.role() == "review"
                    && n.config["required"] != false
            }))
    {
        return Err("BRANCH_REVIEW_REQUIRED".into());
    }
    if let Some(items) = graph.get_mut("fragments").and_then(Value::as_array_mut) {
        let mut retained = vec![];
        for f in items.iter() {
            let members = f["members"].as_object().ok_or(INVALID)?;
            let kept = members
                .values()
                .filter(|x| x.as_str().is_some_and(|k| keep.contains(k)))
                .count();
            if kept > 0 {
                if kept != members.len() {
                    return Err("PINNED_SUBFLOW_OUTPUT".into());
                }
                retained.push(f.clone());
            }
        }
        *items = retained;
    }
    if let Some(answers) = graph.get_mut("answers").and_then(Value::as_object_mut) {
        answers.retain(|id, _| keep.contains(id.as_str()));
    }
    if let Some(rates) = graph
        .get_mut("costPlan")
        .and_then(|c| c.get_mut("rates"))
        .and_then(Value::as_array_mut)
    {
        rates.retain(|r| r["id"].as_str().is_some_and(|k| keep.contains(k)));
    }
    for edge in &flow.edges {
        let (from, _) = parts(&edge.from)?;
        let (to, _) = parts(&edge.to)?;
        if keep.contains(to) && !keep.contains(from) {
            return Err(INVALID.into());
        }
    }
    graph["edges"].as_array_mut().ok_or(INVALID)?.retain(|e| {
        e["to"]
            .as_str()
            .and_then(|s| s.split_once('.'))
            .is_some_and(|(name, _)| keep.contains(name))
    });
    let nodes = graph["nodes"].as_array_mut().ok_or(INVALID)?;
    nodes.retain(|n| n["id"].as_str().is_some_and(|k| keep.contains(k)));
    if nodes.iter().any(|n| !n["config"].is_object()) {
        return Err(INVALID.into());
    }
    if !apply {
        let checked = nodes.iter().any(|n| n["kind"] == "Check");
        let authors = flow
            .nodes
            .iter()
            .filter(|n| keep.contains(n.id.as_str()) && matches!(n.role(), "code" | "test"))
            .collect::<Vec<_>>();
        // A nested block may have writers even without a direct agent.
        let proposal = checked
            || !authors.is_empty()
            || nodes.iter().any(|n| {
                matches!(n["kind"].as_str(), Some("Subflow" | "FanOut"))
                    && flow.scope != "read_only"
            });
        if proposal && flow.scope == "read_only" {
            return Err("READ_ONLY".into());
        }
        if !checked {
            let mut discarded = BTreeSet::new();
            let nested = nodes
                .iter()
                .any(|n| matches!(n["kind"].as_str(), Some("Subflow" | "FanOut")));
            for n in nodes.iter_mut() {
                if n["kind"] == "Input" {
                    n["config"]["targets"] = json!([]);
                }
                if n["kind"] != "Workspace" || nested {
                    continue;
                }
                for (key, role) in [("create", "test"), ("moveTargets", "code")] {
                    if let Some(paths) = n["config"].get_mut(key).and_then(Value::as_array_mut) {
                        paths.retain(|p| {
                            let owned = authors.iter().any(|a| {
                                a.role() == role
                                    && a.config["paths"]
                                        .as_array()
                                        .is_none_or(|xs| xs.is_empty() || xs.contains(p))
                            });
                            if !owned && let Some(path) = p.as_str() {
                                discarded.insert(path.to_owned());
                            }
                            owned
                        });
                    }
                }
            }
            for agent in nodes.iter_mut().filter(|n| n["kind"] == "Agent") {
                for key in ["readPaths", "sendPaths"] {
                    if let Some(paths) = agent["config"]
                        .get_mut(key)
                        .and_then(Value::as_array_mut)
                        .filter(|a| !a.is_empty())
                    {
                        paths.retain(|p| p.as_str().is_some_and(|s| !discarded.contains(s)));
                        if paths.is_empty() {
                            return Err("OUTPUT_PATH_SCOPE".into());
                        }
                    }
                }
            }
        }
        if flow.has_resources()
            && flow
                .nodes
                .iter()
                .filter(|n| keep.contains(n.id.as_str()) && n.kind == "Agent")
                .all(|n| n.local_agent())
            && !nodes
                .iter()
                .any(|n| matches!(n["kind"].as_str(), Some("Subflow" | "FanOut")))
        {
            graph["localOnly"] = true.into();
        }
        graph["scope"] = if proposal {
            "proposal_only"
        } else {
            "read_only"
        }
        .into();
        graph["stopAt"] = id.into();
    }
    serde_json::to_string(&graph).map_err(|_| INVALID.into())
}
