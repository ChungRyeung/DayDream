//! Typed routing and expansion. Preserve v1 static compilation for existing
//! request/answer templates. Runtime graphs retain every guarded branch.
#![forbid(unsafe_code)]
mod library;
mod nested;
mod output;
mod runtime;
mod settings;
use crate::{
    Result,
    flow::{Edge, Flow, Node},
    valid_id,
};
pub use library::{library, resolve};
pub(crate) use output::project_output;
pub use runtime::{evaluate, repeat, response, validate_runtime};
use serde::{Deserialize, de::DeserializeOwned};
use serde_json::Value;
pub(crate) use settings::effective_settings;
use std::collections::{BTreeMap, BTreeSet};
const INVALID: &str = "INVALID_FLOW";
const LIMIT: &str = "FLOW_LIMIT";
const ROUTE: &str = "INVALID_BRANCH";
const UNSUPPORTED: &str = "UNSUPPORTED_WORKFLOW_LOGIC";
const INLINE: &str = "INVALID_INLINE_SUBFLOW";
const MAX_NODES: usize = 48;
const MAX_EDGES: usize = 256;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Condition {
    op: String,
    #[serde(default)]
    value: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Human {
    question: String,
    #[serde(default)]
    choices: Vec<String>,
    #[serde(default)]
    during_run: bool,
    advisor: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Team {
    agents: Vec<Value>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Inline {
    nodes: Vec<Value>,
    #[serde(default)]
    edges: Vec<Value>,
    inputs: BTreeMap<String, Vec<String>>,
    outputs: BTreeMap<String, Vec<String>>,
}
fn parse<T: DeserializeOwned>(v: &Value) -> Result<T> {
    serde_json::from_value(v.clone()).map_err(|_| UNSUPPORTED.into())
}
fn parts(port: &str) -> Result<(&str, &str)> {
    let (node, key) = port.split_once('.').ok_or("BAD_PORT")?;
    if !valid_id(node) || !valid_id(key) {
        return Err("BAD_PORT".into());
    }
    Ok((node, key))
}
fn keys(v: &Value, allowed: &[&str]) -> Result<()> {
    if !v
        .as_object()
        .is_some_and(|o| o.keys().all(|k| allowed.contains(&k.as_str())))
    {
        return Err(UNSUPPORTED.into());
    }
    Ok(())
}
fn unknown_routing(value: &Value) -> bool {
    value.as_object().is_some_and(|o| {
        o.keys().any(|k| {
            matches!(
                k.to_ascii_lowercase().as_str(),
                "when"
                    | "if"
                    | "unless"
                    | "condition"
                    | "conditions"
                    | "branch"
                    | "branches"
                    | "fanout"
                    | "fan_out"
                    | "subflow"
                    | "subflows"
                    | "retry"
                    | "retries"
                    | "loop"
                    | "repeat"
                    | "foreach"
                    | "templates"
                    | "expansion"
            )
        })
    })
}
fn node_keys(v: &Value) -> Result<()> {
    keys(v, &["id", "kind", "label", "x", "y", "config"])?;
    let c = &v["config"];
    match v["kind"].as_str() {
        Some("Agent") => {
            // Restrictive path policies and inherited settings cannot be
            // implemented by silently discarding them during expansion.
            keys(
                c,
                &[
                    "role",
                    "provider",
                    "model",
                    "instruction",
                    "skills",
                    "contexts",
                    "hooks",
                    "required",
                    "paths",
                    "repeat",
                    "readOnly",
                    "group",
                    "groupId",
                    "groupAttempts",
                    "readPaths",
                    "sendPaths",
                    "orchestrator",
                    "task",
                    "context",
                    "effort",
                    "executionMode",
                    "outputTokens",
                    "localSteps",
                    "localCheck",
                    "localDetail",
                    "research",
                    "inheritance",
                    "skillsMode",
                    "memoryIdsMode",
                    "contextMode",
                    "hooksMode",
                    "modelMode",
                    "memoryIds",
                ],
            )?;
        }
        Some("Check") => {
            keys(
                c,
                &[
                    "mode",
                    "minSuccess",
                    "requireTest",
                    "requireTool",
                    "join",
                    "redGreen",
                    "testId",
                    "assertion",
                    "expected",
                    "proofRows",
                    "testModule",
                    "newTest",
                    "proofRunner",
                ],
            )?;
        }
        Some("Input") => keys(c, &["goal", "targets"])?,
        Some("Workspace") => keys(
            c,
            &["dir", "base", "files", "tests", "create", "moveTargets"],
        )?,
        Some("Approval") => keys(c, &[])?,
        Some("Apply") => keys(c, &["postTest"])?,
        Some("Human" | "Condition" | "FanOut" | "Subflow" | "Merge" | "Settings" | "Retry") => {}
        _ => return Err(UNSUPPORTED.into()),
    }
    Ok(())
}
fn truth(op: &Condition, text: &str) -> Result<bool> {
    let v = &op.value;
    if v.chars().count() > 1024
        || v.chars().any(char::is_control)
        || (op.op != "nonempty" && v.trim().is_empty())
    {
        return Err(ROUTE.into());
    }
    match op.op.as_str() {
        "equals" => Ok(text == v),
        "contains" => Ok(text.contains(v)),
        "not_contains" => Ok(!text.contains(v)),
        "nonempty" => Ok(!text
            .trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}')
            .is_empty()),
        _ => Err(UNSUPPORTED.into()),
    }
}
fn answer<'a>(human: &Node, answers: &'a BTreeMap<String, String>) -> Result<&'a str> {
    let cfg: Human = parse(&human.config)?;
    let value = answers.get(&human.id).ok_or("ANSWER_REQUIRED")?;
    if cfg.during_run || cfg.advisor.is_some_and(|s| s != "off") {
        return Err(UNSUPPORTED.into());
    }
    if cfg.question.trim().is_empty()
        || cfg.question.chars().count() > 1024
        || cfg.choices.len() > 12
        || cfg
            .choices
            .iter()
            .any(|c| c.trim().is_empty() || c.chars().count() > 256)
        || (!cfg.choices.is_empty() && !cfg.choices.contains(value))
        || value.trim().is_empty()
        || value.chars().count() > 2048
        || dd_pty::looks_secret(value)
    {
        return Err("INVALID_ANSWER".into());
    }
    Ok(value)
}
// Guard targets are entire agents or whole agent-only blocks. A disabled
// producer may leave a final aggregation, never a live consumer with a
// missing dependency.
fn disabled(flow: &Flow, answers: &BTreeMap<String, String>) -> Result<BTreeSet<String>> {
    let mut seen = BTreeSet::new();
    let mut used = BTreeSet::new();
    let mut skip = BTreeSet::new();
    for n in flow.nodes.iter().filter(|n| n.kind == "Condition") {
        let rule: Condition = parse(&n.config)?;
        let mut inputs = flow
            .edges
            .iter()
            .filter(|e| parts(&e.to).is_ok_and(|(id, _)| id == n.id));
        let input = inputs.next().ok_or(ROUTE)?;
        if inputs.next().is_some() || parts(&input.to)?.1 != "source" {
            return Err(ROUTE.into());
        }
        let (source, port) = parts(&input.from)?;
        let from = &flow.nodes[flow.idx(source)?];
        let actual = match (from.kind.as_str(), port) {
            ("Input", "request") => from.config["goal"].as_str().ok_or(ROUTE)?,
            ("Human", "answer") => {
                used.insert(&from.id);
                answer(from, answers)?
            }
            _ => return Err("DYNAMIC_CONDITION_UNSUPPORTED".into()),
        };
        let yes = truth(&rule, actual)?;
        let mut targets = 0;
        for e in &flow.edges {
            let (id, side) = parts(&e.from)?;
            if id != n.id {
                continue;
            }
            let (target, when) = parts(&e.to)?;
            let dest = &flow.nodes[flow.idx(target)?];
            if !matches!(side, "yes" | "no")
                || when != "when"
                || !matches!(dest.kind.as_str(), "Agent" | "FanOut" | "Subflow")
                || !seen.insert(target)
            {
                return Err(ROUTE.into());
            }
            targets += 1;
            if yes != (side == "yes") {
                skip.insert(target.to_owned());
            }
        }
        if targets == 0 {
            return Err(ROUTE.into());
        }
    }
    if used.len() != answers.len()
        || used.len() != flow.nodes.iter().filter(|n| n.kind == "Human").count()
    {
        return Err(ROUTE.into());
    }
    Ok(skip)
}

struct Ports {
    inputs: BTreeMap<String, Vec<String>>,
    outputs: BTreeMap<String, Vec<String>>,
    members: Vec<String>,
    fan: bool,
}
fn local(id: &str, endpoint: &str, members: &[String]) -> Result<String> {
    let (node, port) = parts(endpoint)?;
    if !members.iter().any(|m| m == node) {
        return Err(INLINE.into());
    }
    Ok(format!("{id}__{node}.{port}"))
}
fn endpoints(raw: &str, blocks: &BTreeMap<String, Ports>, incoming: bool) -> Result<Vec<String>> {
    let (id, port) = parts(raw)?;
    let Some(block) = blocks.get(id) else {
        return Ok(vec![raw.into()]);
    };
    if block.fan || (incoming && port == "when") {
        return Ok(block
            .members
            .iter()
            .map(|m| format!("{id}__{m}.{port}"))
            .collect());
    }
    let mapping = if incoming {
        &block.inputs
    } else {
        &block.outputs
    };
    let refs = mapping.get(port).ok_or(INLINE)?;
    if refs.is_empty() || refs.len() > 16 {
        return Err(INLINE.into());
    }
    refs.iter().map(|s| local(id, s, &block.members)).collect()
}
fn append(flow: &mut Flow, from: String, to: String) -> Result<()> {
    if flow.edges.len() >= MAX_EDGES {
        return Err(LIMIT.into());
    }
    if flow.edges.iter().any(|e| e.from == from && e.to == to) {
        return Err("DUPLICATE_EDGE".into());
    }
    flow.edges.push(Edge { from, to });
    Ok(())
}
fn block(flow: &mut Flow, node: &Node, edges: &[Edge]) -> Result<Ports> {
    let fan = node.kind == "FanOut";
    let spec = if fan {
        let team: Team = parse(&node.config)?;
        if team.agents.len() < 2 {
            return Err(INLINE.into());
        }
        Inline {
            nodes: team.agents,
            inputs: BTreeMap::new(),
            outputs: BTreeMap::new(),
            edges: vec![],
        }
    } else {
        parse(&node.config)?
    };
    if spec.nodes.is_empty()
        || spec.nodes.len() > 16
        || spec.edges.len() > MAX_EDGES
        || flow.nodes.len() + spec.nodes.len() > MAX_NODES
    {
        return Err(LIMIT.into());
    }
    let mut members = vec![];
    let mut role = None;
    for (index, child) in spec.nodes.iter().enumerate() {
        node_keys(child)?;
        let mut agent: Node = parse(child)?;
        if (agent.kind != "Agent"
            && (fan
                || !matches!(
                    agent.kind.as_str(),
                    "Condition" | "Merge" | "Human" | "Settings"
                )))
            || !valid_id(&agent.id)
            || members.contains(&agent.id)
        {
            return Err(INLINE.into());
        }
        if fan && role.as_ref().is_some_and(|r: &String| r != agent.role()) {
            return Err("MIXED_FANOUT_ROLES".into());
        }
        role = Some(agent.role().to_owned());
        members.push(agent.id.clone());
        agent.id = format!("{}__{}", node.id, agent.id);
        agent.x = node.x.checked_add(agent.x).ok_or(LIMIT)?;
        let offset = if fan && child.get("y").is_none() {
            index as i32 * 160
        } else {
            agent.y
        };
        agent.y = node.y.checked_add(offset).ok_or(LIMIT)?;
        flow.nodes.push(agent);
    }
    for e in &spec.edges {
        keys(e, &["from", "to"])?;
        let inner: Edge = parse(e)?;
        append(
            flow,
            local(&node.id, &inner.from, &members)?,
            local(&node.id, &inner.to, &members)?,
        )?;
    }
    for (map, input) in [(&spec.inputs, true), (&spec.outputs, false)] {
        for key in map.keys() {
            let exposed = format!("{}.{key}", node.id);
            if key == "when"
                || !valid_id(key)
                || !edges.iter().any(|e| {
                    if input {
                        e.to == exposed
                    } else {
                        e.from == exposed
                    }
                })
            {
                return Err(INLINE.into());
            }
        }
    }
    Ok(Ports {
        members,
        inputs: spec.inputs,
        outputs: spec.outputs,
        fan,
    })
}

/// Expand a single static, inline local graph. Stored runs use ordinary Flow
/// without live references to templates or access to the original answers.
pub fn expand(raw: &str) -> Result<Flow> {
    if raw.len() > 1024 * 1024 {
        return Err(LIMIT.into());
    }
    let mut flow: Flow = serde_json::from_str(raw).map_err(|_| INVALID)?;
    let doc: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    if doc.get("stopAt").is_some_and(|id| !id.is_string()) {
        return Err("INVALID_OUTPUT".into());
    }
    if doc.get("costPlan").is_some_and(Value::is_null) {
        return Err(dd_client::cost::INVALID.into());
    }
    if doc.get("maxCostUsd").is_some() || doc["team"].get("maxCostUsd").is_some() {
        return Err("기존 실행별 비용 계획을 자동으로 변경할 수 없습니다. 직접 API 프로젝트 예산을 먼저 검토하세요.".into());
    }
    if doc
        .get("fragments")
        .is_some_and(|f| !f.as_array().is_some_and(Vec::is_empty))
        || unknown_routing(&doc)
    {
        return Err(UNSUPPORTED.into());
    }
    if flow.nodes.len() > MAX_NODES || flow.edges.len() > MAX_EDGES {
        return Err(LIMIT.into());
    }
    if flow.nodes.iter().any(|n| {
        n.role() == "unsupported"
            && !matches!(
                n.kind.as_str(),
                "Condition" | "Human" | "FanOut" | "Subflow"
            )
    }) {
        return Err(UNSUPPORTED.into());
    }
    let dynamic = runtime::dynamic(&flow)?;
    if !dynamic
        && !flow.nodes.iter().any(|n| {
            matches!(
                n.kind.as_str(),
                "Condition" | "Human" | "FanOut" | "Subflow"
            )
        })
    {
        // Serde preserves compatibility with plain graphs that carry layout
        // metadata. Never discard control fields masquerading as metadata.
        for n in doc["nodes"].as_array().ok_or(INVALID)? {
            if unknown_routing(n) || unknown_routing(&n["config"]) {
                return Err(UNSUPPORTED.into());
            }
        }
        for e in doc["edges"].as_array().ok_or(INVALID)? {
            if unknown_routing(e) {
                return Err(UNSUPPORTED.into());
            }
        }
        if doc
            .get("answers")
            .is_some_and(|v| !v.as_object().is_some_and(|o| o.is_empty()))
        {
            return Err(UNSUPPORTED.into());
        }
        crate::run::red_green::validate(&flow)?;
        return Ok(flow);
    }
    if !flow.local_only && flow.execution_version != 2 {
        return Err("LOCAL_EXPANSION_ONLY".into());
    }
    keys(
        &doc,
        &[
            "name",
            "schema",
            "scope",
            "localOnly",
            "maxParallel",
            "maxCalls",
            "costPlan",
            "timeoutSec",
            "nodes",
            "edges",
            "answers",
            "fragments",
            "resolved",
            "executionVersion",
            "stopAt",
        ],
    )?;
    for n in doc["nodes"].as_array().ok_or(INVALID)? {
        node_keys(n)?
    }
    for e in doc["edges"].as_array().ok_or(INVALID)? {
        keys(e, &["from", "to"])?
    }
    let mut roles = BTreeMap::new();
    for n in &flow.nodes {
        if !valid_id(&n.id) || roles.insert(n.id.clone(), n.kind.clone()).is_some() {
            return Err(INVALID.into());
        }
    }
    let answers = doc
        .get("answers")
        .map(parse)
        .transpose()?
        .unwrap_or_default();
    let skip = if dynamic {
        BTreeSet::new()
    } else {
        let skip = disabled(&flow, &answers)?;
        flow.answers.clear();
        skip
    };
    let mut blocks = BTreeMap::new();
    let mut dropped = BTreeSet::new();
    let mut generated = BTreeSet::new();
    let nodes = std::mem::take(&mut flow.nodes);
    let edges = std::mem::take(&mut flow.edges);
    for node in nodes {
        let first = flow.nodes.len();
        match node.kind.as_str() {
            "Condition" | "Human" if !dynamic => continue,
            "FanOut" | "Subflow" => {
                let ports = block(&mut flow, &node, &edges)?;
                blocks.insert(node.id.clone(), ports);
            }
            _ => flow.nodes.push(node.clone()),
        }
        for new in &flow.nodes[first..] {
            if (node.id != new.id && roles.contains_key(&new.id))
                || !generated.insert(new.id.clone())
            {
                return Err("NODE_COLLISION".into());
            }
            if skip.contains(&node.id) {
                dropped.insert(new.id.clone());
            }
        }
    }
    for e in edges {
        let origin = roles.get(parts(&e.from)?.0).ok_or(INLINE)?.as_str();
        let target = roles.get(parts(&e.to)?.0).ok_or(INLINE)?.as_str();
        // disabled() consumed and validated every edge touching a Condition.
        if !dynamic && (origin == "Condition" || target == "Condition") {
            continue;
        }
        if !dynamic && (origin == "Human" || target == "Human") {
            return Err(ROUTE.into());
        }
        let outputs = endpoints(&e.from, &blocks, false)?;
        let inputs = endpoints(&e.to, &blocks, true)?;
        for a in &outputs {
            for b in &inputs {
                append(&mut flow, a.clone(), b.clone())?
            }
        }
    }
    flow.validate()?;
    if !dropped.is_empty() {
        for e in &flow.edges {
            let (a, _) = parts(&e.from)?;
            let (b, p) = parts(&e.to)?;
            if dropped.contains(a) && !dropped.contains(b) && !matches!(p, "patches" | "reviews") {
                return Err("BRANCH_DEPENDENCY".into());
            }
        }
        let required_review = |n: &Node| n.role() == "review" && n.config["required"] != false;
        let had_review = flow.nodes.iter().any(required_review);
        flow.nodes.retain(|n| !dropped.contains(&n.id));
        // Static v1 choices have already been validated against the complete
        // price list. Keep the cap and remove only unreachable agent rates.
        if let Some(rates) = flow
            .cost_plan
            .get_mut("rates")
            .and_then(Value::as_array_mut)
        {
            rates.retain(|r| !dropped.contains(r["id"].as_str().unwrap_or_default()));
        }
        flow.edges.retain(|e| {
            [&e.from, &e.to]
                .into_iter()
                .all(|s| parts(s).is_ok_and(|(id, _)| !dropped.contains(id)))
        });
        if had_review && !flow.nodes.iter().any(required_review) {
            return Err("BRANCH_REVIEW_REQUIRED".into());
        }
        flow.validate()?;
    }
    Ok(flow)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn agent(id: &str, role: &str) -> Value {
        json!({"kind":"Agent","id":id,"config":{"provider":"ollama","role":role}})
    }
    fn edge(from: &str, to: &str) -> Value {
        json!({"from":from,"to":to})
    }
    fn draft() -> Value {
        json!({"schema":1,"name":"Example","scope":"applicable","localOnly":true,
        "nodes":[
            {"kind":"Input","id":"goal","config":{"goal":"write tests"}},
            {"kind":"Workspace","id":"ws","config":{"dir":"C:\\example","files":["lib.rs"]}},
            agent("team","code"),
            {"kind":"Check","id":"check","config":{}},
            {"kind":"Approval","id":"approval","config":{}},
            {"kind":"Apply","id":"end","config":{}}
        ],"edges":[
            edge("goal.request","team.request"),edge("ws.workspace","team.workspace"),
            edge("team.patch","check.patches"),edge("check.final","approval.final"),
            edge("approval.approval","end.approval")
        ]})
    }
    fn fan() -> Value {
        json!({"kind":"FanOut","id":"team","config":{
        "agents":[agent("one","code"),agent("two","code")]}})
    }
    fn branch() -> Value {
        let mut graph = draft();
        let nodes = graph["nodes"].as_array_mut().unwrap();
        nodes.push(
            json!({"kind":"Condition","id":"route","config":{"op":"contains","value":"tests"}}),
        );
        nodes.push(agent("alternate", "code"));
        let edges = graph["edges"].as_array_mut().unwrap();
        edges.extend([
            edge("goal.request", "route.source"),
            edge("route.yes", "team.when"),
            edge("route.no", "alternate.when"),
            edge("goal.request", "alternate.request"),
            edge("ws.workspace", "alternate.workspace"),
            edge("alternate.patch", "check.patches"),
        ]);
        graph
    }
    #[test]
    fn standard_passthrough_and_dynamic_rejection() {
        let plain = draft();
        let flow = expand(&plain.to_string()).unwrap();
        assert_eq!(flow.nodes.len(), 6);
        let mut guarded = plain;
        guarded["edges"][0]["when"] = json!("foo");
        assert!(expand(&guarded.to_string()).is_err());
        let mut x = branch();
        x["localOnly"] = false.into();
        assert!(expand(&x.to_string()).is_err());
        x["localOnly"] = true.into();
        x["edges"][5]["from"] = "check.checks".into();
        assert!(expand(&x.to_string()).is_err());
        x["fragments"] = json!([{"id":"old"}]);
        assert!(expand(&x.to_string()).is_err());
    }
    #[test]
    fn choices_and_both_routes() {
        let mut x = branch();
        x["nodes"][2] = fan();
        let f = expand(&x.to_string()).unwrap();
        assert_eq!(f.parents("check").len(), 2);
        assert!(f.idx("team__two").is_ok() && f.idx("alternate").is_err());
        x["nodes"][0]["config"]["goal"] = "write docs".into();
        let f = expand(&x.to_string()).unwrap();
        assert!(f.idx("alternate").is_ok() && f.idx("team__two").is_err());
        x["nodes"]
            .as_array_mut()
            .unwrap()
            .push(json!({"kind":"Human","id":"pick","config":{
            "question":"Which task?","choices":["docs","tests"]}}));
        x["edges"][5]["from"] = "pick.answer".into();
        assert!(expand(&x.to_string()).is_err());
        x["answers"] = json!({"pick":"outside"});
        assert!(expand(&x.to_string()).is_err());
        x["answers"] = json!({"pick":"tests"});
        assert!(expand(&x.to_string()).unwrap().idx("team__one").is_ok());
    }
    #[test]
    fn inline_ports_and_order() {
        let mut x = draft();
        x["nodes"][2] = json!({"kind":"Subflow","id":"team","config":{
            "nodes":[agent("plan","plan"),agent("do","code")],
            "edges":[edge("plan.plan","do.plan")],
            "inputs":{"request":["plan.request"],"workspace":["do.workspace"]},
            "outputs":{"patch":["do.patch"]}
        }});
        let f = expand(&x.to_string()).unwrap();
        let i = f.idx("team__plan").unwrap();
        let j = f.idx("team__do").unwrap();
        let mut done = f
            .nodes
            .iter()
            .map(|n| matches!(n.kind.as_str(), "Input" | "Workspace"))
            .collect::<Vec<_>>();
        assert_eq!(f.eligible(&done).unwrap(), [i]);
        done[i] = true;
        assert_eq!(f.eligible(&done).unwrap(), [j]);
        x["nodes"][2]["config"]["edges"][0]["to"] = "check.patches".into();
        assert!(expand(&x.to_string()).is_err());
        x["nodes"][2]["config"]["nodes"][1] = fan();
        assert!(expand(&x.to_string()).is_err());
    }
    #[test]
    fn reject_dormant_invalid_roles_oversize_and_script_metadata() {
        let mut x = branch();
        x["nodes"][7]["config"]["provider"] = "codex".into();
        assert!(expand(&x.to_string()).is_err());
        let mut x = draft();
        x["nodes"][2] = fan();
        x["nodes"][2]["config"]["agents"][0]["config"]["role"] = "plan".into();
        assert!(expand(&x.to_string()).is_err());
        x["nodes"][2]["config"]["agents"] =
            Value::Array((0..17).map(|n| agent(&format!("n{n}"), "code")).collect());
        assert!(expand(&x.to_string()).is_err());
        x["nodes"][2] = fan();
        x["nodes"][2]["config"]["command"] = "ignored".into();
        assert!(expand(&x.to_string()).is_err());
    }
}
