//! Revalidate flattened fragment instances against the exact stored version.
//! Do not silently substitute the head or accept a changed resource grant.
use super::*;
const PORT: &str = "SUBFLOW_PORT_CHANGED";
const SCOPE: &str = "SUBFLOW_SCOPE";

fn arr<'a>(v: &'a Value, key: &str) -> Result<&'a [Value]> {
    v[key].as_array().map(Vec::as_slice).ok_or(BAD.into())
}
fn text<'a>(v: &'a Value, key: &str) -> Result<&'a str> {
    v[key].as_str().ok_or(BAD.into())
}
fn num(v: &Value, key: &str) -> Result<u64> {
    v[key].as_u64().ok_or(BAD.into())
}
fn project(map: &Value, raw: &str) -> Result<String> {
    let (id, port) = parts(raw)?;
    Ok(format!("{}.{}", text(map, id)?, port))
}
fn endpoint_type(n: &Value, port: &str) -> Result<&'static str> {
    Ok(match (text(n, "kind")?, port) {
        ("Condition", "yes" | "no") => "branch",
        ("Retry", "policy") => "retry",
        ("Input", "request") => "request",
        ("Workspace", "workspace") => "workspace",
        ("Settings", "settings") => "settings",
        ("Human", "answer") => "answer",
        ("Merge", "results") => "results",
        ("Agent", "findings") => "findings",
        ("Agent", "patch") => "patch",
        ("Agent", "plan") => "plan",
        ("Check", "finalChecks") => "finalChecks",
        ("Check", "candidate") => "candidate",
        ("Check", "checks") => "checks",
        ("Check", "final") => "final",
        _ => return Err(PORT.into()),
    })
}
fn check(
    doc: &Value,
    data: &BTreeMap<String, String>,
    pins: &mut Vec<Version>,
    p: &Value,
    depth: u8,
) -> Result<()> {
    if depth > 3 || pins.len() >= MAX_NODES {
        return Err(LIMIT.into());
    }
    let id = text(p, "id")?;
    let version = num(p, "version")?;
    let raw = data.get(&format!("{id}/{version}")).ok_or(BAD)?;
    let mut row: Value = serde_json::from_str(raw).map_err(|_| BAD)?;
    let digest = row
        .as_object_mut()
        .ok_or(BAD)?
        .remove("digest")
        .ok_or(DRIFT)?;
    if row["id"] != id
        || row["version"] != version
        || row["name"] != p["name"]
        || digest != p["digest"]
        || digest != hash(&row)?
    {
        return Err(DRIFT.into());
    }
    pins.push(Version {
        name: format!("legacy/{id}"),
        version,
        digest: text(p, "digest")?.to_owned(),
    });
    let map = &p["members"];
    let nodes = arr(doc, "nodes")?;
    let find = |id: &str| nodes.iter().find(|n| n["id"] == id).ok_or(DRIFT);
    let mut ids = BTreeSet::new();
    for wanted in arr(&row, "nodes")? {
        let mapped = text(map, text(wanted, "id")?)?;
        let node = find(mapped)?;
        if !ids.insert(mapped)
            || node["kind"] != wanted["kind"]
            || node["config"] != wanted["config"]
        {
            return Err(DRIFT.into());
        }
    }
    if ids.is_empty() || ids.len() != map.as_object().ok_or(DRIFT)?.len() {
        return Err(DRIFT.into());
    }
    let mut inner = BTreeSet::new();
    for edge in arr(&row, "edges")? {
        inner.insert((
            project(map, text(edge, "from")?)?,
            project(map, text(edge, "to")?)?,
        ));
    }
    let mut outside = vec![];
    for edge in arr(&row, "ports")? {
        outside.push((project(map, text(edge, "ref")?)?, edge));
    }
    for e in arr(doc, "edges")? {
        let from = text(e, "from")?;
        let to = text(e, "to")?;
        let (a, signal) = parts(from)?;
        let b = parts(to)?.0;
        let incoming = match (ids.contains(a), ids.contains(b)) {
            (false, false) => continue,
            (true, true) => {
                if !inner.remove(&(from.to_owned(), to.to_owned())) {
                    return Err(DRIFT.into());
                }
                continue;
            }
            (_, incoming) => incoming,
        };
        let source = find(a)?;
        let ty = endpoint_type(source, signal)?;
        let side = if incoming { "in" } else { "out" };
        let target = if incoming { to } else { from };
        let i = outside
            .iter()
            .position(|(r, port)| {
                r == target
                    && port["side"] == side
                    && port["type"].as_str().is_some_and(|t| {
                        t.eq_ignore_ascii_case(ty) || (ty == "retry" && t == "RetryPolicy")
                    })
            })
            .ok_or(PORT)?;
        let (_, port) = outside.swap_remove(i);
        if incoming
            && source["kind"] == "Settings"
            && port["settingsHash"] != hash(&source["config"])?
        {
            return Err(PORT.into());
        }
    }
    if !inner.is_empty() || outside.iter().any(|(_, port)| port["side"] == "in") {
        return Err(PORT.into());
    }
    let cap = &row["limits"];
    let tasks = arr(&row, "tasks")?;
    if (cap["localOnly"] == true && doc["localOnly"] != true)
        || num(doc, "maxCalls")? > num(cap, "maxCalls")?
        || num(doc, "timeoutSec")? > num(cap, "timeoutSec")?
        || tasks.len() as u64 > num(doc, "maxCalls")?
        || (tasks.len() as u64).min(num(doc, "maxParallel")?) > num(cap, "maxParallel")?
    {
        return Err("SUBFLOW_BUDGET".into());
    }
    let ws = &nodes
        .iter()
        .find(|n| n["kind"] == "Workspace")
        .ok_or(SCOPE)?["config"];
    for kind in ["files", "tests"] {
        let granted = arr(&row, kind)?;
        let selected = ws[kind]
            .as_array()
            .into_iter()
            .flatten()
            .map(|p| p.as_str().ok_or(SCOPE).map(|s| s.replace('\\', "/")))
            .collect::<std::result::Result<BTreeSet<_>, _>>()?;
        if selected.iter().any(|s| !granted.iter().any(|p| p == s)) {
            return Err(SCOPE.into());
        }
        for task in tasks
            .iter()
            .filter(|t| (t["role"] == "test") == (kind == "tests"))
        {
            for path in arr(task, "writes")? {
                if cap["scope"] == "read_only"
                    || doc["scope"] == "read_only"
                    || (cap["scope"] != "applicable" && doc["scope"] == "applicable")
                    || !selected.contains(path.as_str().ok_or(SCOPE)?)
                {
                    return Err(SCOPE.into());
                }
            }
        }
    }
    for dep in arr(&row, "dependencies")? {
        let mut nested = dep.clone();
        for name in nested["members"].as_object_mut().ok_or(DRIFT)?.values_mut() {
            *name = Value::String(text(map, name.as_str().ok_or(DRIFT)?)?.to_owned())
        }
        check(doc, data, pins, &nested, depth + 1)?;
    }
    Ok(())
}
pub(super) fn verify(
    doc: &mut Value,
    data: Vec<(String, String)>,
    pins: &mut Vec<Version>,
) -> Result<()> {
    let rows = data.into_iter().collect();
    for p in arr(doc, "fragments")? {
        check(doc, &rows, pins, p, 1)?
    }
    doc.as_object_mut().ok_or(INVALID)?.remove("fragments");
    Ok(())
}
