//! Validation shared by import, run creation, bot launch and resume.
use super::*;

pub(super) fn dynamic(flow: &Flow) -> Result<bool> {
    if flow.execution_version == 2 {
        return Ok(true);
    }
    for n in &flow.nodes {
        let c = &n.config;
        match n.kind.as_str() {
            "Retry" | "Settings" | "Merge" => return Ok(true),
            "Agent" if c.get("repeat").is_some() => return Ok(true),
            "Human"
                if c["duringRun"] == true
                    || flow.edges.iter().any(|e| {
                        e.from == format!("{}.answer", n.id) && !e.to.ends_with(".source")
                    }) =>
            {
                return Ok(true);
            }
            "Condition"
                if flow
                    .sources(&n.id, "source")
                    .iter()
                    .any(|&(i, _)| !matches!(flow.nodes[i].kind.as_str(), "Input" | "Human")) =>
            {
                return Ok(true);
            }
            "Subflow"
                if c["nodes"]
                    .as_array()
                    .is_some_and(|ns| ns.iter().any(|x| x["kind"] != "Agent")) =>
            {
                return Ok(true);
            }
            _ => {}
        }
    }
    Ok(false)
}

pub fn evaluate(cfg: &Value, text: &str, checks: Option<bool>) -> Result<bool> {
    let rule: Condition = parse(cfg)?;
    match (rule.op.as_str(), checks) {
        ("passed", Some(ok)) => Ok(ok),
        ("failed", Some(ok)) => Ok(!ok),
        (_, None) => truth(&rule, text),
        _ => Err(ROUTE.into()),
    }
}
pub fn repeat(node: &Node, turn: u32, text: &str) -> Result<bool> {
    let Some(spec) = node.config.get("repeat") else {
        return Ok(false);
    };
    keys(spec, &["limit", "until"])?;
    let max = spec["limit"]
        .as_u64()
        .filter(|v| (1..=8).contains(v))
        .ok_or("REPEAT_LIMIT")?;
    let stop = spec
        .get("until")
        .map(|cfg| evaluate(cfg, text, None))
        .transpose()?
        .unwrap_or(false);
    Ok(!stop && u64::from(turn) < max)
}

pub fn response(n: &Node, value: &str) -> Result<()> {
    let cfg: Human = parse(&n.config)?;
    if value.trim().is_empty()
        || value.chars().count() > 2048
        || value.contains('\0')
        || dd_pty::looks_secret(value)
        || (!cfg.choices.is_empty() && !cfg.choices.iter().any(|s| s == value))
    {
        return Err("INVALID_ANSWER".into());
    }
    Ok(())
}

fn single<'a>(flow: &'a Flow, id: &str, port: &str) -> Result<(usize, &'a str)> {
    match flow.sources(id, port).as_slice() {
        [item] => Ok(*item),
        _ => Err(ROUTE.into()),
    }
}
fn retry(flow: &Flow, n: &Node) -> Result<()> {
    let c = &n.config;
    keys(c, &["limit", "role", "timeoutSec"])?;
    if !matches!(n.field("role"), "auto" | "code" | "test" | "")
        || !c["limit"].as_u64().is_some_and(|l| l <= 3)
        || c.get("timeoutSec")
            .is_some_and(|v| !matches!(v.as_u64(), Some(1..=1800)))
    {
        return Err("INVALID_RETRY".into());
    }
    let target = flow
        .nodes
        .iter()
        .find(|node| node.kind == "Check")
        .ok_or("NO_CHECK")?;
    if single(flow, &target.id, "retry")?.0 != flow.idx(&n.id)? {
        return Err(ROUTE.into());
    }
    if let Some(&(guard, side)) = flow.sources(&n.id, "when").first() {
        let route = &flow.nodes[guard];
        if single(flow, &route.id, "source")?.0 != flow.idx(&target.id)?
            || !matches!(
                (route.field("op"), side),
                ("failed", "yes") | ("passed", "no")
            )
        {
            return Err("RETRY_FAILURE_ONLY".into());
        }
    }
    for port in ["analysis", "replan"] {
        if !flow.sources(&n.id, port).is_empty() {
            let helper = single(flow, &n.id, port)?.0;
            let planner = &flow.nodes[helper];
            if flow
                .edges
                .iter()
                .filter(|e| e.from.split_once('.').is_some_and(|x| x.0 == planner.id))
                .count()
                != 1
                || !matches!(planner.field("provider"), "ollama" | "lmstudio" | "manual")
                || flow.parents(&planner.id).iter().any(|&j| {
                    !matches!(
                        flow.nodes[j].kind.as_str(),
                        "Input" | "Workspace" | "Settings" | "Human"
                    )
                })
            {
                return Err("EXCLUSIVE_RETRY_PLANNER".into());
            }
        }
    }
    Ok(())
}

pub fn validate_runtime(flow: &Flow) -> Result<()> {
    if !matches!(flow.execution_version, 1 | 2)
        || flow.resolved.len() > MAX_NODES
        || flow.resolved.iter().any(|p| {
            p.version == 0
                || p.name.is_empty()
                || p.name.len() > 320
                || p.digest.len() != 64
                || !p.digest.bytes().all(|b| b.is_ascii_hexdigit())
        })
    {
        return Err(INVALID.into());
    }
    let mut seen = BTreeSet::new();
    for e in &flow.edges {
        if !seen.insert((&e.from, &e.to)) {
            return Err("DUPLICATE_EDGE".into());
        }
        let (id, port) = parts(&e.to)?;
        if (port == "source" && flow.nodes[flow.idx(id)?].kind != "Condition")
            || (port == "items" && flow.nodes[flow.idx(id)?].kind != "Merge")
        {
            return Err(ROUTE.into());
        }
    }
    for id in flow.answers.keys() {
        if flow.nodes[flow.idx(id)?].kind != "Human" {
            return Err(ROUTE.into());
        }
    }
    for n in &flow.nodes {
        let c = &n.config;
        let id = &n.id;
        if flow.sources(id, "when").len() > 1 {
            return Err(ROUTE.into());
        }
        match n.kind.as_str() {
            "Agent" => {
                repeat(n, 0, "")?;
                for key in ["readPaths", "paths", "sendPaths"] {
                    if let Some(paths) = c.get(key) {
                        let allowed = flow.files()?.1;
                        let values = paths.as_array().ok_or("INVALID_PATHS")?;
                        if values.iter().any(|v| !allowed.iter().any(|p| v == p)) {
                            return Err("INVALID_PATHS".into());
                        }
                    }
                }
            }
            "Condition" => {
                let (i, _) = single(flow, id, "source")?;
                evaluate(c, "", (flow.nodes[i].kind == "Check").then_some(false))?;
            }
            "Human" => {
                let h: Human = parse(c)?;
                if h.question.trim().is_empty()
                    || h.question.chars().count() > 1024
                    || dd_pty::looks_secret(&h.question)
                    || h.choices.len() > 12
                    || h.choices.iter().any(|v| {
                        v.trim().is_empty() || v.chars().count() > 256 || dd_pty::looks_secret(v)
                    })
                    || h.advisor.is_some_and(|s| s != "off")
                {
                    return Err("INVALID_QUESTION".into());
                }
                if let Some(value) = flow.answers.get(id) {
                    if h.during_run {
                        return Err("LIVE_ANSWER_REQUIRED".into());
                    }
                    response(n, value)?;
                }
            }
            "Merge" => {
                keys(c, &[])?;
                if flow.sources(id, "items").is_empty() {
                    return Err("MERGE_WIRING".into());
                }
            }
            "Retry" => retry(flow, n)?,
            "Settings" => {
                keys(c, &["skills", "contexts", "hooks", "context", "memoryIds"])?;
                if c.get("memoryIds")
                    .is_some_and(|v| !v.as_array().is_some_and(Vec::is_empty))
                {
                    return Err("REVIEW_MEMORY".into());
                }
                if n.field("context").len() > 16384
                    || dd_pty::looks_secret(n.field("context"))
                    || crate::flow::RESOURCE_FIELDS.iter().any(|&(k, _)| {
                        c.get(k).is_some_and(|v| {
                            v.as_array()
                                .is_none_or(|a| a.len() > 16 || (!a.is_empty() && !flow.local_only))
                        })
                    })
                {
                    return Err("RESOURCE_REVIEW_REQUIRED".into());
                }
            }
            "Check" => {
                flow.groups()?;
            }
            _ => {}
        }
    }
    Ok(())
}
