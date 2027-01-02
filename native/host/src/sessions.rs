//! Continuations are new executions. Do not reuse an approval, CLI process,
//! paid ticket, vendor session identifier, or result from a verifier.
use super::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
mod sources;
pub(crate) use sources::delivery;

#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default)]
struct Context {
    basket: Vec<sources::Item>,
    delivered: Vec<sources::Item>,
    parent: String,
    root: String,
    lifecycle: String,
    revision: u64,
    pins: Vec<Pin>,
    exclude: Vec<String>,
    queue: Vec<Queued>,
}
#[derive(Serialize, Deserialize)]
struct Version {
    name: String,
    created: u64,
    flow: Flow,
}
fn digest(v: &Version) -> Result<String> {
    dd_owner::ntfs::digest(&serde_json::to_vec(v).map_err(|_| "LIBRARY_FORMAT")?)
        .map_err(|_| "LIBRARY_IO".into())
}
fn versions(base: &Path) -> Result<Vec<(String, Version)>> {
    let mut entries = vec![];
    for f in fs::read_dir(base).map_err(|_| "LIBRARY_IO")?.flatten() {
        let n = f.file_name().to_string_lossy().into_owned();
        let Some(id) = n
            .strip_prefix("flow-")
            .and_then(|v| v.strip_suffix(".json"))
            .filter(|id| id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit()))
        else {
            continue;
        };
        let v: Version = read_json(&f.path())?;
        if id != digest(&v)? {
            return Err("VERSION_CHANGED".into());
        }
        entries.push((id.to_owned(), v))
    }
    entries.sort_by_key(|(_, v)| std::cmp::Reverse(v.created));
    Ok(entries)
}
fn watch_version(id: &str, v: &Version) -> Value {
    json!({
        "id":id,"version":1,"name":one(&v.name),"scope":v.flow.scope,
        "updatedAt":super::compat::time(v.created),"nodes":v.flow.nodes.len()
    })
}
pub(super) fn watch_versions(base: &Path) -> Result<Value> {
    let entries = versions(base)?;
    let rows = entries
        .iter()
        .take(512)
        .map(|(id, v)| watch_version(id, v))
        .collect::<Vec<_>>();
    Ok(json!({"flows":rows,"truncated":entries.len()>rows.len()}))
}
pub(super) fn watch_graph(base: &Path, id: &str, detail: bool) -> Result<Value> {
    if id.len() != 64 || !id.bytes().all(|c| c.is_ascii_hexdigit()) {
        return Err("NOT_FOUND".into());
    }
    let version: Version =
        read_json(&base.join(format!("flow-{id}.json"))).map_err(|_| "NOT_FOUND")?;
    if digest(&version)? != id {
        return Err("VERSION_CHANGED".into());
    }
    let mut row = watch_version(id, &version);
    if detail {
        row["graph"] = super::compat::nodes_view(&version.flow)
    }
    Ok(row)
}
/// Translate only user instructions, current project paths and explicit roles.
/// Old credentials, worktree IDs, tool grants, model output and completed checks
/// are never interpreted as authorization for a new run.
fn old_recipe(input: &Value) -> Result<Flow> {
    let recipe = input["recipe"].as_str().ok_or("LEGACY_NEEDS_REVIEW")?;
    let scope = input["scope"].as_str().ok_or("LEGACY_SCOPE")?;
    let team = &input["team"];
    let roles = &team["roles"];
    if input["sourceRange"].is_object()
        || input["profile"].is_string()
        || input.get("maxCostUsd").is_some()
        || !compatible_local_limit(input)
    {
        return Err("LEGACY_NEEDS_REVIEW".into());
    }
    let local = input["localOnly"] == true || input["localInference"] == true;
    let goal = text(input["goal"].as_str().ok_or("INVALID_GOAL")?, 8192)?;
    let readonly = scope == "read_only";
    let compete = recipe == "best-of-n";
    let agents: &[(&str, &str)] = match (recipe, readonly) {
        ("single", false) if input["costPlan"]["rates"][0]["id"] == "single" => {
            &[("single", "code")]
        }
        ("single", true) if input["costPlan"]["rates"][0]["id"] == "single" => {
            &[("single", "review")]
        }
        ("single", false) => &[("code", "code")],
        ("single", true) => &[("review", "review")],
        ("plan-and-code", false) => &[("plan", "plan"), ("code", "code")],
        ("fix-and-test", false) => &[("code", "code"), ("test", "test")],
        ("best-of-n", false) => &[("A", "code"), ("B", "code")],
        ("local-to-review", true) => &[("review", "review"), ("coverage", "review")],
        _ => return Err("LEGACY_NEEDS_REVIEW".into()),
    };
    if roles
        .as_object()
        .is_some_and(|xs| xs.keys().any(|id| !agents.iter().any(|(a, _)| id == a)))
    {
        return Err("LEGACY_ROLE_REVIEW".into());
    }
    let mut nodes = vec![
        json!({"id":"input","kind":"Input","config":{"goal":goal}}),
        json!({"id":"workspace","kind":"Workspace","config":{"dir":input["dir"],"files":input["files"],"tests":input["tests"],"base":"current"}}),
    ];
    let mut edges = vec![];
    let mut edge = |from: &str, to: &str| edges.push(json!({"from":from,"to":to}));
    for &(id, role) in agents {
        let selected = &roles[id];
        let provider = selected["provider"]
            .as_str()
            .or(input["provider"].as_str())
            .unwrap_or("manual");
        if provider == "isolated" || crate::direct::supported(provider) {
            return Err("LEGACY_ROUTE_REVIEW".into());
        }
        let model = selected["model"]
            .as_str()
            .or(input["model"].as_str())
            .unwrap_or("");
        let mut config = json!({"role":role,"provider":provider,"model":model,"instruction":""});
        for k in ["skills", "hooks", "contexts", "memoryIds", "tools"] {
            if [selected, input]
                .iter()
                .any(|s| s[k].as_array().is_some_and(|v| !v.is_empty()))
            {
                return Err("LEGACY_RESOURCE_REVIEW".into());
            }
        }
        for field in [
            "required",
            "effort",
            "outputTokens",
            "localSteps",
            "localCheck",
            "localDetail",
            "instruction",
            "context",
        ] {
            if let Some(value) = selected
                .get(field)
                .or_else(|| input.get(field).filter(|_| recipe == "single"))
            {
                config[field] = value.clone();
            }
        }
        if config.get("localSteps").is_some()
            && (input["localInference"] == true
                || input.get("session").is_some()
                || input["nativeCodex"] == true)
        {
            return Err("LOCAL_TOOLS_PC_REQUIRED".into());
        }
        for (from, to) in [
            ("readPaths", "readPaths"),
            ("sendPaths", "sendPaths"),
            ("writePaths", "paths"),
        ] {
            if let Some(paths) = selected.get(from) {
                config[to] = paths.clone()
            }
        }
        if compete {
            config["groupId"] = id.into()
        }
        nodes.push(json!({"id":id,"kind":"Agent","config":config}));
        edge(
            "input.request",
            &format!(
                "{id}.{}",
                if role == "review" {
                    "target"
                } else {
                    "request"
                }
            ),
        );
        edge("workspace.workspace", &format!("{id}.workspace"));
        if matches!(role, "test" | "code") {
            edge(&format!("{id}.patch"), "verify.patches")
        }
    }
    if recipe == "plan-and-code" {
        edge("plan.plan", "code.plan")
    }
    if !readonly {
        let cfg = if compete {
            json!({"mode":"compete","minSuccess":team["minSuccess"].as_u64().unwrap_or(1),"join":"all_settled","requireTool":true})
        } else {
            json!({"mode":"integrate","minSuccess":1,"requireTest":recipe=="fix-and-test"})
        };
        nodes.push(json!({"id":"verify","kind":"Check","config":cfg}));
    }
    if scope == "applicable" {
        nodes.push(json!({"id":"approve","kind":"Approval","config":{}}));
        nodes.push(json!({"id":"publish","kind":"Apply","config":{"postTest":false}}));
        for (a, b) in [
            ("verify.final", "approve.final"),
            ("verify.finalChecks", "approve.checks"),
            ("verify.final", "publish.final"),
            ("verify.finalChecks", "publish.checks"),
            ("approve.approval", "publish.approval"),
        ] {
            edge(a, b)
        }
    }
    let mut graph = json!({"schema":1,"scope":scope,"name":"DayDream · continued","localOnly":local,
     "maxCalls":team["maxCalls"].as_u64().unwrap_or(12),"timeoutSec":team["timeoutSec"].as_u64().unwrap_or(480),
     "edges":edges,"nodes":nodes});
    if let Some(plan) = input.get("costPlan") {
        graph["costPlan"] = plan.clone();
    }
    let flow = expand::expand(&graph.to_string())?;
    flow.validate()?;
    Ok(flow)
}
// Legacy team.maxCostUsd was a routing constraint, including the web
// launcher's default 0. Its sole permitted route was strictly local.
fn compatible_local_limit(input: &Value) -> bool {
    input["team"].get("maxCostUsd").is_none_or(|value| {
        input["localOnly"] == true && value.as_f64().is_some_and(|v| v.is_finite() && v >= 0.)
    })
}
impl Core {
    pub(super) fn library(&mut self, op: &str, args: &[&str]) -> Result<String> {
        match (op, args) {
            ("legacy", ["list"]) => return self.profile.history().map_err(String::from),
            ("legacy", ["preview" | "resume", id, ..]) => {
                let raw = self.profile.legacy_run(id)?;
                let run: Value = serde_json::from_str(&raw).map_err(|_| "LEGACY_FORMAT")?;
                let input = &run["input"];
                let mut flow = if input["graph"].is_object() {
                    if input.get("maxCostUsd").is_some() || !compatible_local_limit(input) {
                        return Err("LEGACY_NEEDS_REVIEW".into());
                    }
                    let mut graph = input["graph"].clone();
                    if let Some(plan) = input.get("costPlan") {
                        if graph.get("costPlan").is_some_and(|p| p != plan) {
                            return Err(dd_client::cost::CHANGED.into());
                        }
                        graph["costPlan"] = plan.clone();
                    }
                    expand::resolve(&self.dir, &self.profile, &graph.to_string())?
                } else {
                    old_recipe(input)?
                };
                if (input["localOnly"] == true || input["localInference"] == true)
                    && !flow.local_only
                    || input["scope"] != flow.scope
                    || flow.files()?.0 != Path::new(input["dir"].as_str().ok_or("NO_PROJECT")?)
                {
                    return Err("LEGACY_SCOPE_CHANGED".into());
                }
                for p in flow.files()?.1 {
                    if !["files", "tests"].iter().any(|k| {
                        input[*k]
                            .as_array()
                            .is_some_and(|xs| xs.iter().any(|x| x == &p))
                    }) {
                        return Err("LEGACY_FILE_SCOPE".into());
                    }
                }
                if let [_, _, msg] = args {
                    let n = flow
                        .nodes
                        .iter_mut()
                        .find(|n| n.kind == "Input")
                        .ok_or("NO_GOAL")?;
                    let prev = n.field("goal").chars().take(2048).collect::<String>();
                    n.config["goal"] = format!(
                        "{}\n\n[DayDream context]\n{}",
                        text(msg, 8192)?,
                        text(&prev, 8192)?
                    )
                    .into()
                }
                let preview = serde_json::to_string_pretty(&flow).map_err(|_| "LEGACY_FORMAT")?;
                if dd_pty::looks_secret(&preview) {
                    return Err("PRIVATE_RECORD".into());
                }
                if args[0] == "preview" {
                    return Ok(preview);
                }
                let new = self.create(flow, String::new())?;
                save_ctx(
                    &self.runs[&new],
                    &Context {
                        parent: format!("legacy-{}", one(id)),
                        root: new.clone(),
                        ..Context::default()
                    },
                )?;
                return Ok(new);
            }
            ("legacy", _) => return Err("LEGACY_COMMAND".into()),
            ("library", ["capture" | "save", name, source]) => {
                let mut flow = if args[0] == "capture" {
                    let run = self.runs.get(*source).ok_or("RUN_NOT_FOUND")?;
                    if !run.bot().is_empty() {
                        return Err("BOT_TEMPLATE_DENIED".into());
                    }
                    run.flow().clone()
                } else {
                    expand::resolve(&self.dir, &self.profile, source)?
                };
                flow.bind(&self.dir)?;
                let v = Version {
                    name: text(name, 128)?,
                    created: epoch(),
                    flow,
                };
                if dd_pty::looks_secret(&serde_json::to_string(&v).map_err(|_| "LIBRARY_FORMAT")?) {
                    return Err("PRIVATE_RECORD".into());
                }
                let id = digest(&v)?;
                let path = self.dir.join(format!("flow-{id}.json"));
                if !path.try_exists().map_err(|_| "LIBRARY_IO")? {
                    save(&path, &v)?
                }
                return Ok(id);
            }
            _ => {}
        }
        let versions = versions(&self.dir)?;
        let old = self.profile.records("flow-version")?;
        if args == ["list"] {
            let mut rows = versions
                .iter()
                .map(|(id, v)| format!("{id}\t{}\t{}", v.created, one(&v.name)))
                .collect::<Vec<_>>();
            for (k, raw) in old {
                if let Ok(v) = serde_json::from_str::<Value>(&raw)
                    && v["graph"].is_object()
                    && valid_id(&k)
                {
                    rows.push(format!(
                        "old-{k}\tv{}\t{}",
                        v["version"],
                        one(v["name"].as_str().unwrap_or("legacy"))
                    ))
                }
            }
            return Ok(rows.join("\n"));
        }
        let [cmd @ ("show" | "run"), id] = args else {
            return Err("LIBRARY_COMMAND".into());
        };
        let flow = if let Some(k) = id.strip_prefix("old-") {
            let (_, raw) = old
                .into_iter()
                .find(|(key, _)| key == k)
                .ok_or("UNKNOWN_VERSION")?;
            let v: Value = serde_json::from_str(&raw).map_err(|_| "LIBRARY_FORMAT")?;
            let graph = v["graph"].to_string();
            if dd_pty::looks_secret(&graph) {
                return Err("PRIVATE_RECORD".into());
            }
            expand::resolve(&self.dir, &self.profile, &graph)?
        } else {
            versions
                .into_iter()
                .find(|(key, _)| key == id)
                .ok_or("UNKNOWN_VERSION")?
                .1
                .flow
        };
        if *cmd == "run" {
            self.create(flow, String::new())
        } else {
            serde_json::to_string_pretty(&flow).map_err(|_| "LIBRARY_FORMAT".into())
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
struct Pin {
    id: String,
    expires: u64,
    text: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Queued {
    id: String,
    text: String,
    revision: u64,
}
#[derive(Serialize, Deserialize)]
struct Point {
    created: u64,
    label: String,
    images: Vec<(String, Option<String>)>,
}
fn text(s: &str, max: usize) -> Result<String> {
    if s.trim().is_empty() || s.len() > max || s.contains('\0') || dd_pty::looks_secret(s) {
        return Err("INVALID_OR_PRIVATE_TEXT".into());
    }
    Ok(s.to_string())
}
fn key(s: &str) -> Result<&str> {
    if !valid_id(s) || s.contains(':') || s.len() > 80 {
        return Err("INVALID_NAME".into());
    }
    Ok(s)
}
fn context(r: &Run) -> Result<Context> {
    let p = r.folder().join("context.json");
    if p.try_exists().map_err(|_| "CONTEXT_IO")? {
        read_json(&p)
    } else {
        Ok(Context::default())
    }
}
fn save_ctx(r: &Run, c: &Context) -> Result<()> {
    save(&r.folder().join("context.json"), c)
}
pub(crate) fn link_replay(source: &Run, id: &str, dest: &Run) -> Result<()> {
    let c = context(source)?;
    let child = Context {
        parent: id.to_owned(),
        root: if c.root.is_empty() {
            id.to_owned()
        } else {
            c.root
        },
        exclude: c.exclude,
        ..Context::default()
    };
    save_ctx(dest, &child)
}
/// PC monitor only. Exclude instructions, pin text, queue entries and paths.
pub(super) fn watch_context(r: &Run) -> Result<Value> {
    let c = context(r)?;
    let now = epoch();
    Ok(json!({
        "lifecycle": if c.lifecycle.is_empty() { "open" } else { &c.lifecycle },
        "revision":c.revision,"pinnedCount":c.pins.iter().filter(|p| p.expires == 0 || p.expires > now).count(),
        "excludedCount":c.exclude.len(),"queuedCount":c.queue.len(),
        "hasParent":!c.parent.is_empty(),"redacted":true
    }))
}
pub(super) fn require_open(r: &Run) -> Result<()> {
    if matches!(context(r)?.lifecycle.as_str(), "" | "open") {
        Ok(())
    } else {
        Err("SESSION_CLOSED".into())
    }
}
fn goal(flow: &Flow) -> &str {
    flow.nodes
        .iter()
        .find(|n| n.kind == "Input")
        .map(|n| n.field("goal"))
        .unwrap_or("")
}
fn inherit(r: &Run, ctx: &Context, instruction: &str) -> Result<Flow> {
    let mut flow = r.flow().clone();
    let mut input = text(instruction, 8192)?;
    // Input is shared with EVERY recipient. Never re-broadcast a role's
    // local memory or answers to the entire mixed team on a continuation.
    let scoped = !flow.local_only || !ctx.basket.is_empty();
    if !scoped && !ctx.exclude.iter().any(|x| x == "history") {
        let data: Value = read_json(&r.folder().join("run.json"))?;
        let mut prior = goal(&flow)
            .split("\n\n[DayDream context]")
            .next()
            .unwrap_or("")
            .chars()
            .take(2048)
            .collect::<String>();
        let steps = data["steps"].as_array().ok_or("RUN_DAMAGED")?;
        for (n, s) in flow.nodes.iter().zip(steps) {
            if n.kind != "Agent" || ctx.exclude.contains(&n.id) {
                continue;
            }
            for field in ["note", "answer"] {
                if let Some(msg) = s[field]
                    .as_str()
                    .filter(|s| !s.is_empty() && !dd_pty::looks_secret(s))
                {
                    prior.push_str(&format!(
                        "\n{} · {}",
                        n.label(),
                        msg.chars().take(1024).collect::<String>()
                    ));
                }
            }
        }
        if !dd_pty::looks_secret(&prior) {
            input.push_str(&format!(
                "\n\n[DayDream context]\n{}",
                prior.chars().take(4096).collect::<String>()
            ));
        }
    }
    for pin in &ctx.pins {
        if !scoped && !ctx.exclude.contains(&pin.id) && (pin.expires == 0 || pin.expires > epoch())
        {
            input.push_str(&format!("\n[Pin] {}", pin.text))
        }
    }
    for n in &mut flow.nodes {
        if n.kind == "Agent"
            && let Some(c) = n.config.as_object_mut()
        {
            c.remove("executionMode");
        }
        if n.kind == "Input" {
            n.config["goal"] = input.clone().into()
        }
        if n.kind == "Workspace" {
            for k in ["files", "tests"] {
                if let Some(items) = n.config.get_mut(k).and_then(Value::as_array_mut) {
                    items.retain(|v| !ctx.exclude.iter().any(|x| Some(x.as_str()) == v.as_str()))
                }
            }
        }
        for field in flow::RESOURCE_FIELDS
            .iter()
            .map(|(name, _)| *name)
            .chain(["memoryIds"])
        {
            if let Some(items) = n.config.get_mut(field).and_then(Value::as_array_mut) {
                items.retain(|v| {
                    !ctx.exclude.iter().any(|x| {
                        v.as_str().is_some_and(|s| {
                            s.split('@').next() == Some(x) || s.rsplit(':').next() == Some(x)
                        })
                    })
                })
            }
        }
    }
    flow.validate()?;
    Ok(flow)
}
fn describe(c: &Context, id: &str, run: &Run) -> String {
    let mut out = format!(
        "{} · {} · #{}\n{}\n{}\n",
        id,
        if c.lifecycle.is_empty() {
            "open"
        } else {
            &c.lifecycle
        },
        c.revision,
        run.workspace().root().display(),
        one(goal(run.flow()))
    );
    if !c.parent.is_empty() {
        out.push_str(&format!("이전 실행  {}\n", c.parent))
    }
    for p in &c.pins {
        out.push_str(&format!(
            "기억  {}  {}  {}\n",
            p.id,
            p.expires,
            one(&p.text)
        ))
    }
    for p in &c.exclude {
        out.push_str(&format!("제외  {p}\n"))
    }
    for q in &c.queue {
        out.push_str(&format!("대기  {}  {}\n", q.id, one(&q.text)))
    }
    out
}
fn points(r: &Run) -> Result<Vec<(String, Point)>> {
    let mut out = vec![];
    for entry in fs::read_dir(r.folder()).map_err(|_| "POINT_IO")?.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if let Some(id) = name
            .strip_prefix("point-")
            .and_then(|n| n.strip_suffix(".json"))
            .filter(|x| x.len() == 32 && key(x).is_ok())
        {
            out.push((id.to_owned(), read_json::<Point>(&entry.path())?))
        }
    }
    out.sort_by_key(|(_, p)| std::cmp::Reverse(p.created));
    Ok(out)
}
impl Core {
    pub(super) fn session(&mut self, args: &[&str]) -> Result<String> {
        self.session_inner(args, None)
    }
    fn session_inner(&mut self, args: &[&str], consume: Option<&str>) -> Result<String> {
        if args == ["list"] {
            let mut rows = vec![];
            for (id, r) in &self.runs {
                let c = context(r)?;
                if c.lifecycle == "deleted" {
                    continue;
                }
                rows.push((
                    r.created(),
                    format!("{}\t{}\t{}\t{}", r.line(id), c.parent, c.root, c.lifecycle),
                ))
            }
            rows.sort_by_key(|x| std::cmp::Reverse(x.0));
            return Ok(rows.into_iter().map(|r| r.1).collect::<Vec<_>>().join("\n"));
        }
        let [op, id, values @ ..] = args else {
            return Err("SESSION_COMMAND".into());
        };
        let r = self.runs.get(*id).ok_or("RUN_NOT_FOUND")?;
        if matches!(*op, "queue" | "preview" | "fork" | "next" | "restore") {
            r.policy_guard()?;
        }
        if r.pending_selection() && matches!(*op, "checkpoint" | "fork" | "restore") {
            return Err("SELECT_CANDIDATE_FIRST".into());
        }
        if self.ops.busy(id) && !matches!(*op, "show" | "points" | "list") {
            return Err("JOB_PENDING".into());
        }
        let mut c = context(r)?;
        c.pins.retain(|p| p.expires == 0 || p.expires > epoch());
        if c.lifecycle == "deleted" {
            return Err("SESSION_DELETED".into());
        }
        let open = c.lifecycle.is_empty() || c.lifecycle == "open";
        match (*op, values) {
            ("show", []) => return Ok(describe(&c, id, r)),
            ("points", []) => {
                return Ok(points(r)?
                    .into_iter()
                    .map(|(id, p)| format!("{id}\t{}\t{}", p.created, one(&p.label)))
                    .collect::<Vec<_>>()
                    .join("\n"));
            }
            ("close", []) if open && r.count() == 0 && c.queue.is_empty() && r.bot().is_empty() => {
                c.lifecycle = "closed".into()
            }
            ("archive", []) if c.lifecycle == "closed" => c.lifecycle = "archived".into(),
            ("reopen", []) if !open => c.lifecycle = "open".into(),
            ("forget", [confirm]) if c.lifecycle == "archived" && confirm == id => {
                c = Context {
                    lifecycle: "deleted".into(),
                    ..Context::default()
                };
            }
            _ if !open => return Err("SESSION_CLOSED".into()),
            ("sources" | "source" | "attach" | "detach" | "clear-sources", _) => {
                r.policy_guard()?;
                return sources::command(r, id, &mut c, op, values);
            }
            ("compose", [msg]) => {
                r.policy_guard()?;
                return Ok(sources::plan(r, &c, msg)?.to_string());
            }
            ("pin", [msg, hours]) if c.pins.len() < 16 => {
                let n = hours
                    .parse::<u64>()
                    .ok()
                    .filter(|n| (1..=8760).contains(n))
                    .ok_or("INVALID_HOURS")?;
                c.pins
                    .retain(|p| p.text.split_whitespace().ne(msg.split_whitespace()));
                c.pins.push(Pin {
                    id: nonce()?,
                    expires: epoch() + 3600 * n,
                    text: text(msg, 2048)?,
                });
            }
            ("unpin", [item]) => c.pins.retain(|p| p.id != *item),
            ("exclude", [source]) if c.exclude.len() < 48 => {
                let source = text(source, 1024)?;
                if !c.exclude.contains(&source) {
                    c.exclude.push(source)
                }
            }
            ("include", [source]) => c.exclude.retain(|s| s != source),
            ("queue", [msg])
                if c.queue.len() < 12
                    && !r.flow().paid()
                    && r.bot().is_empty()
                    && r.workspace().state() == "draft"
                    && r.flow().scope == "applicable"
                    && r.state() != "cancelled" =>
            {
                let q = Queued {
                    id: nonce()?,
                    text: text(msg, 8192)?,
                    revision: c.revision,
                };
                let name = q.id.clone();
                c.queue.push(q);
                save_ctx(r, &c)?;
                return Ok(name);
            }
            ("dequeue", [k]) => {
                c.queue.retain(|q| q.id != *k);
                save_ctx(r, &c)?;
                return Ok("OK".into());
            }
            ("checkpoint", [label]) if r.count() == 0 && points(r)?.len() < 12 => {
                let p = Point {
                    created: epoch(),
                    label: text(label, 128)?,
                    images: r.workspace().selected_images()?,
                };
                let name = nonce()?;
                save(&r.folder().join(format!("point-{name}.json")), &p)?;
                return Ok(name);
            }
            ("preview", [msg]) => {
                return serde_json::to_string_pretty(&inherit(r, &c, msg)?)
                    .map_err(|_| "SESSION_PLAN".into());
            }
            ("next" | "fork", [msg] | [msg, _]) | ("restore", [_, msg]) => {
                if r.count() > 0 || !r.bot().is_empty() {
                    return Err("SESSION_BUSY".into());
                }
                if matches!(*op, "next" | "fork") && values.len() == 2 {
                    if sources::plan(r, &c, msg)?["stamp"] != values[1] {
                        return Err("CONTEXT_REVIEW_CHANGED".into());
                    }
                } else if !c.basket.is_empty() {
                    return Err("CONTEXT_REVIEW_REQUIRED".into());
                }
                let flow = inherit(r, &c, msg)?;
                let files = flow.files()?.1;
                let images = match *op {
                    "restore" => {
                        let name = key(values[0])?;
                        let point: Point =
                            read_json(&r.folder().join(format!("point-{name}.json")))?;
                        Some(point.images)
                    }
                    "fork" => Some(r.workspace().selected_images()?),
                    _ => None,
                };
                let mut child = Context {
                    delivered: c.basket.clone(),
                    parent: id.to_string(),
                    root: if c.root.is_empty() {
                        id.to_string()
                    } else {
                        c.root.clone()
                    },
                    pins: if c.basket.is_empty() {
                        c.pins.clone()
                    } else {
                        vec![]
                    },
                    exclude: c.exclude.clone(),
                    ..Context::default()
                };
                if *op == "next" {
                    child.queue = c
                        .queue
                        .iter()
                        .filter(|q| Some(q.id.as_str()) != consume)
                        .cloned()
                        .collect();
                    for q in &mut child.queue {
                        q.revision = if q.revision == c.revision {
                            0
                        } else {
                            u64::MAX
                        }
                    }
                }
                let name = self.create(flow, String::new())?;
                let result = (|| -> Result<()> {
                    let dest = self.runs.get(&name).ok_or("RUN_NOT_FOUND")?;
                    if let Some(images) = images {
                        let mut edits = vec![];
                        for (path, value) in images {
                            if !files.iter().any(|f| f.replace('\\', "/") == path) {
                                continue;
                            }
                            if let Some(value) = value {
                                edits.push((path, value))
                            } else {
                                dest.workspace().unstage_file(&path)?
                            }
                        }
                        if !edits.is_empty() {
                            dest.workspace().edit_selected(&edits)?
                        }
                    }
                    dest.policy_guard()?;
                    save_ctx(dest, &child)?;
                    if *op == "next" {
                        c.queue.clear();
                        save_ctx(self.runs.get(*id).ok_or("RUN_NOT_FOUND")?, &c)?
                    }
                    Ok(())
                })();
                if let Err(e) = result {
                    let _ = self.call("cancel", &[&name]);
                    return Err(e);
                }
                return Ok(name);
            }
            _ => return Err("SESSION_ACTION_UNAVAILABLE".into()),
        }
        c.revision += 1;
        save_ctx(r, &c)?;
        Ok(describe(&c, id, r))
    }
    pub(super) fn advance_queue(&mut self, id: &str) -> Result<()> {
        let r = self.runs.get(id).ok_or("RUN_NOT_FOUND")?;
        let ctx = context(r)?;
        if ctx.queue.first().is_none_or(|q| q.revision != ctx.revision) {
            return Ok(());
        }
        let q = &ctx.queue[0];
        self.session_inner(&["next", id, &q.text], Some(&q.id))?;
        Ok(())
    }
}
#[cfg(test)]
mod recipes {
    use super::*;
    #[test]
    fn web_legacy_roles_preserve_verified_options() {
        let mut input = json!({"goal":"inspect","dir":"C:\\project","files":["value.py"],"tests":["value.py"],"recipe":"single","scope":"proposal_only","provider":"ollama","model":"local","localOnly":true,"localSteps":3,"localCheck":true,"localDetail":true,"outputTokens":768});
        let f = old_recipe(&input).unwrap();
        let c = &f.nodes[f.idx("code").unwrap()].config;
        for field in ["localSteps", "localCheck", "localDetail", "outputTokens"] {
            assert_eq!(c[field], input[field]);
        }
        input["localInference"] = true.into();
        assert!(old_recipe(&input).is_err());
        input = json!({"goal":"review","dir":"C:\\project","files":["value.py"],"tests":[],"recipe":"local-to-review","scope":"read_only","provider":"ollama","model":"local","localOnly":true,"team":{"roles":{"coverage":{"outputTokens":1024,"required":false}}}});
        let f = old_recipe(&input).unwrap();
        let c = &f.nodes[f.idx("coverage").unwrap()].config;
        assert_eq!(c["required"], false);
        assert_eq!(c["outputTokens"], 1024);
        input["team"]["roles"]["review"] = json!({"outputTokens":5000});
        assert!(old_recipe(&input).is_err());
    }
    #[test]
    fn legacy_single_cost_plan_keeps_binding_and_local_guard() {
        let mut input = json!({"goal":"inspect","dir":"C:\\project","files":["value.py"],"tests":[],"recipe":"single","scope":"proposal_only","provider":"ollama","model":"local","localOnly":true,"team":{"maxCalls":4,"maxCostUsd":0},
            "costPlan":{"limit":100,"rates":[{"id":"single","provider":"ollama","model":"local","input":10,"output":5,"inputRate":1,"outputRate":2}]}});
        let f = old_recipe(&input).unwrap();
        assert!(f.local_only);
        assert_eq!(f.cost_plan, input["costPlan"]);
        input["localOnly"] = false.into();
        assert!(old_recipe(&input).is_err());
    }
    #[test]
    fn restore_each_recipe_with_its_scope_and_role_limits() {
        for (recipe, scope) in [
            ("single", "proposal_only"),
            ("single", "read_only"),
            ("plan-and-code", "applicable"),
            ("fix-and-test", "applicable"),
            ("best-of-n", "applicable"),
            ("local-to-review", "read_only"),
        ] {
            let input = json!({"goal":"inspect","dir":"C:\\project","files":["value.py"],"tests":[],"recipe":recipe,"scope":scope,"provider":"ollama","localOnly":true,"team":{"maxCalls":4}});
            let f = old_recipe(&input).unwrap_or_else(|e| panic!("{recipe} {scope} {e}"));
            assert_eq!(f.scope, scope);
            assert_eq!(f.max_calls, 4);
            assert_eq!(
                scope == "applicable",
                f.nodes.iter().any(|n| n.kind == "Apply")
            );
        }
    }
}
