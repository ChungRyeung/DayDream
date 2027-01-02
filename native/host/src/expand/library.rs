//! Versioned, content-pinned local definitions and immutable v1.1 fragment imports.
use super::*;
use crate::{flow::Version, read_json, save};
use dd_storage::Profile;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::path::Path;
mod legacy;
const BAD: &str = "SUBFLOW_VERSION_MISSING";
const DRIFT: &str = "SUBFLOW_VERSION_CHANGED";
const BOOK: &str = "subflows.json";
type Book = BTreeMap<String, Vec<Value>>;

fn hash(value: &Value) -> Result<String> {
    let bytes = serde_json::to_vec(value).map_err(|_| INVALID)?;
    Ok(format!("{:x}", Sha256::digest(bytes)))
}
fn load(base: &Path) -> Result<Book> {
    let path = base.join(BOOK);
    if !path.try_exists().map_err(|_| BAD)? {
        return Ok(Book::new());
    }
    read_json(&path)
}
fn pin(name: &str, version: u64, definition: &Value) -> Result<Version> {
    let digest = hash(&json!({"name":name,"version":version,"definition":definition}))?;
    Ok(Version {
        name: name.into(),
        version,
        digest,
    })
}
fn entry(book: &Book, name: &str, version: u64) -> Result<(Version, Value)> {
    let index = usize::try_from(version)
        .ok()
        .and_then(|x| x.checked_sub(1))
        .ok_or(BAD)?;
    let d = book
        .get(name)
        .and_then(|items| items.get(index))
        .ok_or(BAD)?;
    let p = pin(name, version, &d["definition"])?;
    if p.digest != d["digest"] {
        return Err(DRIFT.into());
    }
    Ok((p, d["definition"].clone()))
}
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= 80
        && !dd_pty::looks_secret(name)
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || "_-.".contains(c))
}
pub fn library(base: &Path, profile: &Profile, args: &[&str]) -> Result<String> {
    let mut book = load(base)?;
    let line = |p: &Version| format!("{}\t{}\t{}", p.name, p.version, p.digest);
    match args {
        ["list"] | [] => {
            let mut lines = vec![];
            for (name, items) in &book {
                for n in 1..=items.len() {
                    lines.push(line(&entry(&book, name, n as u64)?.0))
                }
            }
            for (_, raw) in profile.records("subflow-version")? {
                let v: Value = serde_json::from_str(&raw).map_err(|_| BAD)?;
                if let (Some(id), Some(n), Some(d)) = (
                    v["id"].as_str(),
                    v["version"].as_u64(),
                    v["digest"].as_str(),
                ) && valid_id(id)
                    && d.len() == 64
                    && d.bytes().all(|b| b.is_ascii_hexdigit())
                {
                    lines.push(format!("legacy/{id}\t{n}\t{d}"));
                }
            }
            Ok(lines.join("\n"))
        }
        [op @ ("show" | "inspect"), name, v] => {
            let (p, mut d) = entry(&book, name, v.parse().map_err(|_| BAD)?)?;
            if *op == "inspect" {
                // Do not change the stored definition or the pin. The editor
                // needs concrete terminal types behind every exposed alias.
                expand_for_editor(&book, name, &mut d)?;
            }
            serde_json::to_string_pretty(&json!({"pin":p,"definition":d}))
                .map_err(|_| INVALID.into())
        }
        ["interface", raw] => {
            if raw.len() > 128 * 1024 || dd_pty::looks_secret(raw) {
                return Err("SUBFLOW_INPUT".into());
            }
            let mut d: Value = serde_json::from_str(raw).map_err(|_| INLINE)?;
            let cfg: Inline = parse(&d)?;
            if cfg.nodes.is_empty()
                || cfg.nodes.len() > 16
                || cfg.edges.len() > 256
                || cfg.outputs.is_empty()
            {
                return Err(INLINE.into());
            }
            expand_for_editor(&book, "", &mut d)?;
            serde_json::to_string(&d).map_err(|_| INVALID.into())
        }
        ["save", name, raw] => {
            if !valid_name(name)
                || raw.len() > 256 * 1024
                || dd_pty::looks_secret(raw)
                || book.values().map(Vec::len).sum::<usize>() >= 256
            {
                return Err("SUBFLOW_INPUT".into());
            }
            let d: Value = serde_json::from_str(raw).map_err(|_| INLINE)?;
            let cfg: Inline = parse(&d)?;
            if cfg.nodes.is_empty()
                || cfg.nodes.len() > 16
                || cfg.edges.len() > 256
                || cfg.outputs.is_empty()
            {
                return Err(INLINE.into());
            }
            for n in &cfg.nodes {
                node_keys(n)?;
                if !matches!(
                    n["kind"].as_str(),
                    Some(
                        "Agent"
                            | "Condition"
                            | "Merge"
                            | "Human"
                            | "Settings"
                            | "Subflow"
                            | "FanOut"
                    )
                ) {
                    return Err(INLINE.into());
                }
            }
            let mut temp = d.clone();
            expand_for_editor(&book, name, &mut temp)?;
            let items = book.entry(name.to_string()).or_default();
            let p = pin(name, items.len() as u64 + 1, &d)?;
            items.push(json!({"digest":p.digest,"definition":d}));
            save(&base.join(BOOK), &book)?;
            Ok(line(&p))
        }
        _ => Err("SUBFLOW_COMMAND".into()),
    }
}
fn expand_for_editor(book: &Book, name: &str, doc: &mut Value) -> Result<()> {
    hydrate(book, doc, &mut vec![], &mut vec![name.to_string()])?;
    if doc["nodes"]
        .as_array()
        .is_some_and(|ns| ns.iter().any(|n| n["kind"] == "Subflow"))
    {
        super::nested::flatten(doc, 1)?;
    }
    Ok(())
}
fn hydrate(
    book: &Book,
    doc: &mut Value,
    versions: &mut Vec<Version>,
    stack: &mut Vec<String>,
) -> Result<()> {
    if stack.len() > 3 {
        return Err("SUBFLOW_DEPTH".into());
    }
    let nodes = doc["nodes"].as_array_mut().ok_or(INLINE)?;
    if nodes.len() > MAX_NODES {
        return Err(LIMIT.into());
    }
    for node in nodes {
        if node["kind"] != "Subflow" {
            continue;
        }
        let cfg = &mut node["config"];
        if cfg.get("name").is_some() {
            keys(cfg, &["name", "version", "digest"])?;
            let want: Version = parse(cfg)?;
            if stack.contains(&want.name) {
                return Err("RECURSIVE_SUBFLOW".into());
            }
            let (found, body) = entry(book, &want.name, want.version)?;
            if found.digest != want.digest {
                return Err(DRIFT.into());
            }
            if versions.len() >= MAX_NODES {
                return Err(LIMIT.into());
            }
            stack.push(found.name.clone());
            versions.push(found);
            *cfg = body;
        } else {
            stack.push(String::new())
        }
        hydrate(book, cfg, versions, stack)?;
        stack.pop();
    }
    Ok(())
}
pub fn resolve(base: &Path, profile: &Profile, raw: &str) -> Result<Flow> {
    if raw.len() > 1024 * 1024 {
        return Err(LIMIT.into());
    }
    let mut doc: Value = serde_json::from_str(raw).map_err(|_| INVALID)?;
    if !doc.is_object() {
        return Err(INVALID.into());
    }
    let mut pins = vec![];
    if doc
        .get("fragments")
        .is_some_and(|f| !f.as_array().is_some_and(Vec::is_empty))
    {
        let data = profile.records("subflow-version")?;
        legacy::verify(&mut doc, data, &mut pins)?;
    }
    if doc["nodes"]
        .as_array()
        .is_some_and(|ns| ns.iter().any(|n| n["kind"] == "Subflow"))
    {
        hydrate(&load(base)?, &mut doc, &mut pins, &mut vec![])?;
        super::nested::flatten(&mut doc, 0)?;
    }
    let mut flow = expand(&serde_json::to_string(&doc).map_err(|_| INVALID)?)?;
    flow.resolved.extend(pins);
    flow.validate()?;
    super::settings::verify_pins(&flow, profile)?;
    Ok(flow)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn outer(inner: Value) -> Value {
        json!({"nodes":[{"id":"child","kind":"Subflow","config":inner}],
               "inputs":{"request":["child.request"]},"outputs":{"plan":["child.plan"]}})
    }
    #[test]
    fn nested_version_is_pinned_not_latest() {
        let first = json!({"nodes":[{"kind":"Agent","id":"planner","config":{"provider":"ollama","role":"plan"}}],
                 "inputs":{"request":["planner.request"]},"outputs":{"plan":["planner.plan"]}});
        let p = pin("plan", 1, &first).unwrap();
        let second = outer(json!(p));
        let q = pin("outer", 1, &second).unwrap();
        let db = Book::from([
            (
                "plan".to_string(),
                vec![json!({"definition":first,"digest":p.digest}), json!({})],
            ),
            (
                "outer".to_string(),
                vec![json!({"definition":second,"digest":q.digest})],
            ),
        ]);
        let mut view = second.clone();
        expand_for_editor(&db, "outer", &mut view).unwrap();
        assert_eq!(view["nodes"][0]["kind"], "Agent");
        assert_eq!(view["inputs"]["request"][0], "child__planner.request");
        assert_eq!(view["outputs"]["plan"][0], "child__planner.plan");
        assert_eq!(entry(&db, "outer", 1).unwrap().1, second);
        let mut doc = outer(json!(q));
        let mut pins = vec![];
        hydrate(&db, &mut doc, &mut pins, &mut vec![]).unwrap();
        assert_eq!(pins.len(), 2);
        super::super::nested::flatten(&mut doc, 0).unwrap();
        assert_eq!(
            doc["nodes"][0]["config"]["nodes"][0]["id"],
            "child__planner"
        );
        assert_eq!(
            doc["nodes"][0]["config"]["inputs"]["request"][0],
            "child__planner.request"
        );
        assert_eq!(
            doc["nodes"][0]["config"]["outputs"]["plan"][0],
            "child__planner.plan"
        );
        let mut tampered = outer(json!(p));
        tampered["nodes"][0]["config"]["digest"] = json!("0".repeat(64));
        assert!(hydrate(&db, &mut tampered, &mut vec![], &mut vec![]).is_err());
        let mut recursive = outer(json!(p));
        assert!(hydrate(&db, &mut recursive, &mut vec![], &mut vec!["plan".into()]).is_err());
    }
    #[test]
    fn legacy_member_grant_digest_and_external_ports_are_immutable() {
        let config = json!({"role":"plan","provider":"ollama"});
        let mut row = json!({"name":"A","id":"old","version":1,"nodes":[{"id":"a","kind":"Agent","config":config}],
            "edges":[],"ports":[{"side":"in","ref":"a.request","type":"Request"}],"dependencies":[],
            "tasks":[{"role":"plan","writes":[]}],"files":["file.rs"],"tests":[],
            "limits":{"scope":"read_only","localOnly":true,"maxParallel":2,"timeoutSec":20,"maxCalls":3}});
        row["digest"] = json!(hash(&row).unwrap());
        let mut doc = json!({"nodes":[{"id":"in","kind":"Input","config":{}},{"id":"ws","kind":"Workspace","config":{"files":["file.rs"]}},
            {"id":"p","kind":"Agent","config":config}],"edges":[{"from":"in.request","to":"p.request"}],
            "fragments":[{"id":"old","version":1,"name":"A","digest":row["digest"],"members":{"a":"p"}}],
            "scope":"read_only","localOnly":true,"maxCalls":3,"maxParallel":2,"timeoutSec":20});
        let check = |mut doc: Value| {
            legacy::verify(
                &mut doc,
                vec![("old/1".into(), row.to_string())],
                &mut vec![],
            )
        };
        check(doc.clone()).unwrap();
        doc["nodes"][1]["config"]["files"] = json!(["different.rs"]);
        assert!(check(doc.clone()).is_err());
        doc["nodes"][1]["config"]["files"] = json!(["file.rs"]);
        doc["nodes"][2]["config"]["role"] = json!("code");
        assert!(check(doc.clone()).is_err());
        doc["nodes"][2]["config"]["role"] = json!("plan");
        doc["edges"] = json!([]);
        assert!(check(doc).is_err());
    }
}
