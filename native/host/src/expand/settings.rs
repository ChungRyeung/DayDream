//! Resolve the same project / recipe / linked precedence as web/graph.js.
//! Keep the source nodes intact for editable graphs and repeat the resolution
//! when building the task, after local resource IDs have been pinned.
use super::{Flow, Node, Result, Value, keys, valid_id};
use dd_storage::Profile;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, BTreeSet};

const SETTINGS: &str = "INVALID_SETTINGS";
const VERSION: &str = "SETTING_VERSION_CHANGED";
const MODE: &str = "INVALID_SETTING_MODE";
const LIMIT: &str = "CONTEXT_LIMIT";
const SOURCES: [&str; 4] = ["skills", "contexts", "memoryIds", "hooks"];
#[cfg(test)]
mod tests;

fn values<'a>(config: &'a Value, key: &str) -> Result<&'a [Value]> {
    match config.get(key) {
        None => Ok(&[]),
        Some(v) => v
            .as_array()
            .map(Vec::as_slice)
            .ok_or_else(|| SETTINGS.into()),
    }
}
fn validate_material(config: &Value) -> Result<()> {
    for field in SOURCES {
        let entries = values(config, field)?;
        let mut seen = BTreeSet::new();
        if entries.len() > 16
            || entries.iter().any(|x| {
                !x.as_str().is_some_and(|s| {
                    !s.trim().is_empty()
                        && s.len() <= 8192
                        && !s.chars().any(char::is_control)
                        && seen.insert(s)
                })
            })
        {
            return Err("INVALID_RESOURCE".into());
        }
    }
    if config.get("context").is_some_and(|v| {
        !v.as_str().is_some_and(|s| {
            s.encode_utf16().count() <= 16384 && !s.contains('\0') && !dd_pty::looks_secret(s)
        })
    }) {
        return Err(SETTINGS.into());
    }
    Ok(())
}
fn layer(n: &Node) -> u8 {
    match n.field("settingsLayer") {
        "project" => 0,
        "recipe" => 1,
        _ => 2,
    }
}
fn inherited<'a>(node: &'a Node, field: &str) -> &'a str {
    let key = match field {
        "skills" => "skillsMode",
        "hooks" => "hooksMode",
        "memoryIds" => "memoryIdsMode",
        _ => "contextMode",
    };
    match node.field(key) {
        "" | "default" => match node.field("inheritance") {
            "" => "inherit",
            // A general clear never turns off an agent's direct hooks.
            "empty" if field == "hooks" => "replace",
            value => value,
        },
        mode => mode,
    }
}
pub(crate) fn effective_settings(flow: &Flow, agent: usize) -> Result<Value> {
    let node = flow
        .nodes
        .get(agent)
        .filter(|n| n.kind == "Agent")
        .ok_or(SETTINGS)?;
    let mut parents: Vec<_> = flow
        .sources(&node.id, "settings")
        .iter()
        .map(|&(i, _)| &flow.nodes[i])
        .collect();
    if parents.iter().any(|n| n.kind != "Settings") {
        return Err(SETTINGS.into());
    }
    parents.sort_by_key(|s| (layer(s), s.id.as_str()));
    match node.field("modelMode") {
        "inherit" => {
            let provider = node.field("provider");
            let expected = parents.iter().rev().find_map(|s| {
                s.field("modelDefault")
                    .split_once('=')
                    .filter(|(p, _)| *p == provider)
                    .map(|(_, m)| m)
            });
            if expected != Some(node.field("model")) || node.field("model").is_empty() {
                return Err("SETTING_MODEL_CHANGED".into());
            }
        }
        "empty" if !node.field("model").is_empty() => return Err("SETTING_MODEL_CHANGED".into()),
        _ => {}
    }
    let mode = inherited(node, "context");
    let text = parents
        .iter()
        .filter(|_| mode == "inherit")
        .map(|p| p.field("context"))
        .chain((mode != "empty").then(|| node.field("context")))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join("\n");
    if text.encode_utf16().count() > 16384 {
        return Err(LIMIT.into());
    }
    let mut out = json!({"context":text});
    for field in SOURCES {
        let mode = inherited(node, field);
        let mut entries = vec![];
        let mut seen = BTreeSet::new();
        for cfg in parents
            .iter()
            .filter(|s| {
                mode == "inherit" || (field == "hooks" && s.config["optionalHooks"] != true)
            })
            .map(|p| &p.config)
            .chain((mode != "empty").then_some(&node.config))
        {
            for key in values(cfg, field)? {
                if seen.insert(key.as_str().ok_or(SETTINGS)?) {
                    entries.push(key.clone())
                }
            }
        }
        if entries.len() > 16 {
            return Err(LIMIT.into());
        }
        out[field] = Value::Array(entries);
    }
    Ok(out)
}

pub(super) fn validate_agent(flow: &Flow, index: usize) -> Result<()> {
    let n = &flow.nodes[index];
    let c = &n.config;
    validate_material(c)?;
    for key in ["required", "research", "readOnly"] {
        if c.get(key).is_some_and(|v| !v.is_boolean()) {
            return Err("INVALID_AGENT_OPTION".into());
        }
    }
    if c["required"] == false && n.role() != "review" {
        return Err("MANDATORY_ROLE".into());
    }
    if c.get("groupId").is_some_and(|v| {
        !v.as_str().is_some_and(|s| {
            s.is_empty()
                || (s.len() <= 32
                    && s.as_bytes()[0].is_ascii_alphabetic()
                    && s.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b)))
        })
    }) || c
        .get("groupAttempts")
        .is_some_and(|v| !matches!(v.as_u64(), Some(0..=3)))
    {
        return Err("INVALID_CANDIDATE_GROUP".into());
    }
    for k in [
        "inheritance",
        "modelMode",
        "contextMode",
        "memoryIdsMode",
        "skillsMode",
        "hooksMode",
    ] {
        if let Some(m) = c.get(k)
            && !(matches!(m.as_str(), Some("inherit" | "replace" | "empty"))
                || (m == "default" && !matches!(k, "inheritance" | "modelMode")))
        {
            return Err(MODE.into());
        }
    }
    let provider = n.field("provider");
    let local = matches!(provider, "ollama" | "lmstudio");
    if c.get("model").is_some_and(|v| {
        !v.as_str().is_some_and(|m| {
            m.encode_utf16().count() <= 256
                && m.trim() == m
                && !m.starts_with('-')
                && !m.chars().any(char::is_control)
                && !dd_pty::looks_secret(m)
        })
    }) {
        return Err("INVALID_MODEL".into());
    }
    if c.get("effort").is_some_and(|x| {
        !matches!(
            x.as_str(),
            Some("low" | "medium" | "high" | "xhigh" | "max")
        ) || !matches!(provider, "codex" | "claude")
            || (provider == "codex" && x == "max")
            || n.field("model").is_empty()
    }) {
        return Err("UNSUPPORTED_EFFORT".into());
    }
    if c.get("outputTokens")
        .is_some_and(|v| !local || !matches!(v.as_u64(), Some(256..=4096)))
    {
        return Err("UNSUPPORTED_OUTPUT_LIMIT".into());
    }
    if c["research"] == true
        && (!local || n.role() != "plan" || c["readOnly"] != true || c["orchestrator"] == true)
    {
        return Err("RESEARCH_SCOPE".into());
    }
    if ["localSteps", "localCheck", "localDetail"]
        .iter()
        .any(|k| c.get(*k).is_some())
    {
        if !local
            || n.field("model").is_empty()
            || !matches!(n.role(), "code" | "test")
            || !matches!(c["localSteps"].as_u64(), Some(2..=6))
            || c.get("localCheck").is_some_and(|v| v != true)
            || c.get("localDetail")
                .is_some_and(|v| v != true || c["localCheck"] != true)
        {
            return Err("LOCAL_TOOLS_PC_REQUIRED".into());
        }
        if c["localCheck"] == true {
            let ws = flow
                .nodes
                .iter()
                .find(|n| n.kind == "Workspace")
                .ok_or("WORKSPACE_REQUIRED")?;
            let tests = values(&ws.config, "tests")?;
            let read = values(c, "readPaths")?;
            let send = values(c, "sendPaths")?;
            if tests.is_empty()
                || tests.iter().any(|path| {
                    (!read.is_empty() && !read.contains(path))
                        || (!send.is_empty() && !send.contains(path))
                })
            {
                return Err("LOCAL_OUT_OF_SCOPE".into());
            }
        }
    }
    effective_settings(flow, index)?;
    Ok(())
}

pub(super) fn validate_setting(n: &Node) -> Result<()> {
    let c = &n.config;
    keys(
        c,
        &[
            "skills",
            "contexts",
            "hooks",
            "context",
            "memoryIds",
            "optionalHooks",
            "modelDefault",
            "settingsLayer",
            "settingPin",
            "autoDefault",
            "autoTargets",
        ],
    )?;
    validate_material(c)?;
    if c.get("settingsLayer")
        .is_some_and(|v| !matches!(v.as_str(), Some("project" | "recipe" | "linked")))
        || c.get("optionalHooks").is_some_and(|v| !v.is_boolean())
        || c.get("modelDefault").is_some_and(|v| {
            !v.as_str().is_some_and(|s| {
                s.is_empty()
                    || (s.len() <= 160
                        && !dd_pty::looks_secret(s)
                        && s.split_once('=').is_some_and(|(p, m)| {
                            !p.is_empty()
                                && !m.is_empty()
                                && !m.starts_with('-')
                                && p.bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                                && m.bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b".:/_+-".contains(&b))
                        }))
            })
        })
    {
        return Err(SETTINGS.into());
    }
    if c.get("autoDefault").is_some_and(|v| {
        !matches!(v.as_str(), Some("project" | "recipe"))
            || v != &c["settingsLayer"]
            || !c["settingPin"].is_object()
    }) {
        return Err(VERSION.into());
    }
    if let Some(targets) = c.get("autoTargets") {
        let xs = targets.as_array().ok_or(VERSION)?;
        let mut seen = BTreeSet::new();
        if c.get("autoDefault").is_none()
            || xs.len() > 64
            || xs.iter().any(|x| {
                !x.as_str()
                    .is_some_and(|id| id.len() <= 40 && valid_id(id) && seen.insert(id))
            })
        {
            return Err(VERSION.into());
        }
    }
    if let Some(p) = c.get("settingPin") {
        keys(p, &["id", "version", "digest"])?;
        if !p["id"].as_str().is_some_and(uuid)
            || !matches!(p["version"].as_u64(), Some(1..=2147483647))
            || !p["digest"].as_str().is_some_and(|d| {
                d.len() == 64
                    && d.bytes()
                        .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
            })
        {
            return Err(VERSION.into());
        }
    }
    Ok(())
}
fn uuid(id: &str) -> bool {
    id.len() == 36
        && id.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
fn verify_pin(c: &Value, records: &[(String, String)]) -> Result<()> {
    let p = &c["settingPin"];
    let key = format!("{}/{}", p["id"].as_str().ok_or(VERSION)?, p["version"]);
    let data = records.iter().find(|(k, _)| k == &key).ok_or(VERSION)?;
    let row: Value = serde_json::from_str(&data.1).map_err(|_| VERSION)?;
    // Web setting pins hash only the sorted configuration, never the pin or
    // automatic-wire metadata. The fields contain strings and flat arrays.
    let content = c
        .as_object()
        .ok_or(VERSION)?
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "settingPin" | "autoDefault" | "autoTargets"))
        .collect::<BTreeMap<_, _>>();
    let bytes = serde_json::to_vec(&content).map_err(|_| VERSION)?;
    let hash = format!("{:x}", Sha256::digest(&bytes));
    if p["id"] != row["id"]
        || p["version"] != row["version"]
        || p["digest"] != row["digest"]
        || p["digest"] != hash
        || row["config"] != serde_json::to_value(&content).map_err(|_| VERSION)?
    {
        return Err(VERSION.into());
    }
    Ok(())
}
pub(super) fn verify_pins(flow: &Flow, profile: &Profile) -> Result<()> {
    let mut records = None;
    for n in flow
        .nodes
        .iter()
        .filter(|n| n.kind == "Settings" && n.config.get("settingPin").is_some())
    {
        if records.is_none() {
            records = Some(profile.records("shared-setting")?)
        }
        verify_pin(&n.config, records.as_deref().ok_or(VERSION)?)?;
    }
    Ok(())
}
