//! Read digest-checked records, never deserialize a former identity or
//! schedule directly into a live grant. A preview is bound to its graph.
use super::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
const KINDS: [&str; 4] = ["personal-bot", "bot-rule", "automation-v1", "bot-item"];
fn clean(s: &str) -> String {
    if dd_pty::looks_secret(s) {
        "[private]".into()
    } else {
        one(s).chars().take(96).collect()
    }
}
fn lookup(profile: &Profile, kind: &str, id: &str) -> Result<Value> {
    let raw = profile
        .records(kind)?
        .into_iter()
        .find(|(k, _)| k == id)
        .ok_or("LEGACY_RECORD_MISSING")?
        .1;
    serde_json::from_str(&raw).map_err(|_| "INVALID_RECORD".into())
}
fn title(kind: &str, row: &Value) -> String {
    let value = if kind == "bot-item" {
        &row["type"]
    } else {
        &row["name"]
    };
    clean(value.as_str().unwrap_or("-"))
}
fn template(dir: &Path, profile: &Profile, row: &Value) -> Result<Flow> {
    let cfg = &row["config"];
    let flow_id = cfg["flowId"]
        .as_str()
        .filter(|x| valid_id(x))
        .ok_or("SELECT_TEMPLATE")?;
    let version = cfg["version"]
        .as_u64()
        .filter(|x| *x > 0)
        .ok_or("SELECT_TEMPLATE")?;
    let record = lookup(profile, "flow-version", &format!("{flow_id}/{version}"))?;
    if record["id"] != flow_id || record["version"] != version {
        return Err("FLOW_VERSION_CHANGED".into());
    }
    crate::expand::resolve(dir, profile, &record["graph"].to_string())
}
impl Core {
    pub(super) fn bot_legacy(&mut self, verb: &str, args: &[&str]) -> Result<String> {
        if verb == "list" && args.is_empty() {
            let mut out = vec![];
            for kind in KINDS {
                for (id, raw) in self.profile.records(kind)? {
                    if !valid_id(&id) || dd_pty::looks_secret(&id) {
                        continue;
                    }
                    let row = serde_json::from_str::<Value>(&raw).map_err(|_| "INVALID_RECORD")?;
                    let owner = row["botId"].as_str().map(clean).unwrap_or_default();
                    let note = migration::compatibility(&row)
                        .map(String::from)
                        .unwrap_or_else(|e| e);
                    out.push(format!(
                        "{kind}\t{id}\t{}\t{owner}\t{note}",
                        title(kind, &row)
                    ));
                }
            }
            return Ok(out.join("\n"));
        }
        // Preview and import both select an optional trusted local template.
        let [kind, id, name, model, rest @ ..] = args else {
            return Err("LEGACY_FIELDS".into());
        };
        if !KINDS.contains(kind) || !valid_id(id) || !valid_name(name) || dd_pty::looks_secret(name)
        {
            return Err("LEGACY_FIELDS".into());
        }
        let row = lookup(&self.profile, kind, id)?;
        if row["id"] != *id {
            return Err("LEGACY_ID_CHANGED".into());
        }
        let mut flow = if *model == "-" {
            template(&self.dir, &self.profile, &row)?
        } else {
            self.bots
                .0
                .get(*model)
                .ok_or("SELECT_TEMPLATE")?
                .flow
                .clone()
        };
        if (row["localOnly"] == true || row["private"] == true) && !flow.local_only {
            return Err("LOCAL_ONLY".into());
        }
        let (root, _) = flow.files()?;
        let parent = match *kind {
            "bot-item" | "bot-rule" => {
                let owner = row["botId"]
                    .as_str()
                    .filter(|id| valid_id(id))
                    .ok_or("INVALID_BOT")?;
                let account = lookup(&self.profile, "personal-bot", owner)?;
                if account["id"] != owner {
                    return Err("LEGACY_ID_CHANGED".into());
                }
                if *kind == "bot-item" && row["generation"] != account["generation"] {
                    return Err("LEGACY_GENERATION_CHANGED".into());
                }
                Some(account)
            }
            "personal-bot" => Some(row.clone()),
            _ => None,
        };
        if let Some(account) = &parent {
            if account["localOnly"] == true && !flow.local_only {
                return Err("LOCAL_ONLY".into());
            }
            let directory = account["dir"].as_str().ok_or("INVALID_WORKSPACE")?;
            if !root
                .to_str()
                .is_some_and(|s| s.eq_ignore_ascii_case(directory))
            {
                return Err("WORKSPACE_MISMATCH".into());
            }
        }
        if *kind == "personal-bot" {
            for node in flow.nodes.iter_mut().filter(|n| n.kind == "Agent") {
                node.config["provider"] = row["provider"].clone();
                node.config["model"] = row["model"].clone();
            }
        }
        if flow.paid() {
            return Err("PAID_BLOCKED".into());
        }
        flow.bind(&self.dir)?;
        let memory = if *kind == "bot-item" {
            if row["type"] != "memory" || row["pending"] == true || row["status"] != "done" {
                return Err("LEGACY_READ_ONLY".into());
            }
            row["text"]
                .as_str()
                .filter(|s| !s.is_empty() && s.len() <= 16384 && !dd_pty::looks_secret(s))
                .ok_or("UNSAFE_MEMORY")?
                .to_owned()
        } else {
            String::new()
        };
        let hash = format!(
            "{:x}",
            Sha256::digest(
                serde_json::to_vec(&(kind, id, name, model, &row, &flow, &parent))
                    .map_err(|_| "INVALID_RECORD")?
            )
        );
        let mut policy = Policy::new()?;
        policy.legacy = format!("{kind}/{id}");
        let mut b = Bot {
            policy,
            flow,
            memory,
            auto: false,
            events: vec![],
            minutes: 0,
            cron: String::new(),
            zone: String::new(),
            enabled: false,
            next: 0,
            last: String::new(),
            error: String::new(),
        };
        let _ = migration::prepare(&mut b, &row)?;
        if verb == "inspect" && rest.is_empty() {
            let agents = b
                .flow
                .nodes
                .iter()
                .filter(|n| n.kind == "Agent")
                .map(|n| {
                    format!(
                        "{} · {} {}",
                        n.role(),
                        clean(n.field("provider")),
                        clean(n.field("model"))
                    )
                })
                .collect::<Vec<_>>()
                .join("\n");
            return Ok(format!(
                "{hash}\n{} → {name} · PC 전용 · 예약 중지 · 수동\n{} · {}분 {} {} · 메모리 {}자\n{agents}\n{}\n{}",
                title(kind, &row),
                clean(&b.flow.name),
                b.minutes,
                format_args!("{} {}", b.cron, b.zone),
                b.policy.describe(),
                b.memory.chars().count(),
                b.policy.history.join("\n"),
                clean(&root.to_string_lossy())
            ));
        }
        if verb != "import" || rest != [hash.as_str()] {
            return Err("PREVIEW_REQUIRED".into());
        }
        let mut store = self.bots.0.clone();
        if store.len() >= 64 || store.contains_key(*name) {
            return Err("BOT_EXISTS_OR_LIMIT".into());
        }
        b.policy.record("import · paused");
        store.insert(name.to_string(), b);
        self.persist_bots(store)?;
        Ok(format!("{name} · 예약 중지 · 수동"))
    }
}
