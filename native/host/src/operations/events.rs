//! Event permissions constrain the existing PC approval flow. Even a trusted
//! script needs a fresh preview and one-use ticket for each run and attempt.
use super::*;
use serde_json::json;
const INVALID: &str = "HOOK_POLICY";
const LOCKED: &str = "HOOK_REVOKED";
#[derive(Serialize, Deserialize, Clone, PartialEq, Eq)]
pub(super) struct Rule {
    node: String,
    role: String,
    provider: String,
    model: String,
    key: String,
    event: String,
    order: u16,
    mode: String,
    revision: String,
}
#[derive(Serialize, Deserialize)]
struct Record {
    at: u64,
    node: String,
    key: String,
    event: String,
    order: u16,
    outcome: String,
    revision: String,
    attempt: String,
    hash: String,
}
#[derive(Default, Serialize, Deserialize)]
struct Policy {
    rules: Vec<Rule>,
    history: Vec<Record>,
}
fn path(base: &Path, r: &Run) -> Result<PathBuf> {
    let project = r.flow().files()?.0;
    let hash =
        dd_owner::ntfs::digest(project.to_str().ok_or(INVALID)?.as_bytes()).map_err(|_| INVALID)?;
    Ok(base.join(format!("hook-policy-{hash}.json")))
}
fn load(base: &Path, r: &Run) -> Result<Policy> {
    let p = path(base, r)?;
    if p.try_exists().map_err(|_| INVALID)? {
        read_json(&p)
    } else {
        Ok(Policy::default())
    }
}
impl Rule {
    fn new(r: &Run, node: &str, key: &str) -> Result<Self> {
        let n = &r.flow().nodes[r.flow().idx(node)?];
        if !n.local_agent() {
            return Err(INVALID.into());
        }
        Ok(Self {
            node: node.into(),
            role: n.role().into(),
            provider: n.field("provider").into(),
            model: n.field("model").into(),
            key: key.into(),
            event: "manual".into(),
            order: 100,
            mode: "ask".into(),
            revision: String::new(),
        })
    }
    fn target(&self, other: &Rule) -> bool {
        self.node == other.node
            && self.role == other.role
            && self.provider == other.provider
            && self.model == other.model
            && self.key == other.key
    }
    fn eligible(&self, r: &Run) -> Result<bool> {
        let state = r.step_state(&self.node)?;
        Ok(match self.event.as_str() {
            "sessionOpen" => {
                state == "ready"
                    && r.flow()
                        .nodes
                        .iter()
                        .filter(|n| n.kind == "Agent")
                        .all(|n| matches!(r.step_state(&n.id), Ok("ready" | "queued")))
            }
            "beforeModel" => state == "ready",
            "afterModel" => state == "waiting" || state == "done",
            "beforeCheck" => {
                state == "done"
                    && r.flow()
                        .nodes
                        .iter()
                        .any(|n| n.kind == "Check" && r.step_state(&n.id) == Ok("ready"))
            }
            "afterCheck" => state == "done" && !r.checked().is_empty(),
            "manual" => matches!(state, "ready" | "waiting" | "done"),
            _ => false,
        })
    }
    pub(super) fn describe(&self) -> String {
        format!(
            "{} · {} · {} · {}",
            self.node, self.event, self.order, self.mode
        )
    }
}
impl Policy {
    fn selected(&self, r: &Run, node: &str, key: &str) -> Result<Rule> {
        let default = Rule::new(r, node, key)?;
        Ok(self
            .rules
            .iter()
            .find(|item| item.target(&default))
            .cloned()
            .unwrap_or(default))
    }
    fn log(&mut self, r: &Run, rule: &Rule, outcome: &str, hash: &str) -> Result<()> {
        self.history.push(Record {
            at: epoch(),
            node: rule.node.clone(),
            key: rule.key.clone(),
            event: rule.event.clone(),
            order: rule.order,
            outcome: outcome.into(),
            revision: rule.revision.clone(),
            attempt: r.attempt(&rule.node)?.to_string(),
            hash: hash.into(),
        });
        if self.history.len() > 256 {
            self.history.remove(0);
        }
        Ok(())
    }
}
pub(super) fn list(base: &Path, r: &Run, node: &str) -> Result<String> {
    let policy = load(base, r)?;
    let mut rows = vec![];
    for key in hooks(r, node)? {
        let rule = policy.selected(r, node, &key)?;
        rows.push((rule.order, key))
    }
    rows.sort();
    Ok(rows
        .into_iter()
        .map(|(_, key)| key)
        .collect::<Vec<_>>()
        .join("\n"))
}
pub(super) fn config(base: &Path, r: &Run, node: &str, key: &str, args: &[&str]) -> Result<String> {
    if !hooks(r, node)?.iter().any(|k| k == key) {
        return Err("HOOK_NOT_BOUND".into());
    }
    let mut policy = load(base, r)?;
    let mut rule = policy.selected(r, node, key)?;
    match args {
        [] => {}
        [revision, event, order, mode] => {
            if rule.revision != *revision
                || !matches!(
                    *event,
                    "manual"
                        | "sessionOpen"
                        | "beforeModel"
                        | "afterModel"
                        | "beforeCheck"
                        | "afterCheck"
                )
                || !matches!(*mode, "ask" | "once" | "trusted" | "revoked")
            {
                return Err(INVALID.into());
            }
            if *mode != "revoked" {
                r.policy_guard()?;
                sessions::require_open(r)?;
                resources::script(base, key)?;
            }
            rule.order = order
                .parse::<u16>()
                .ok()
                .filter(|n| *n <= 999)
                .ok_or(INVALID)?;
            rule.mode = mode.to_string();
            rule.event = event.to_string();
            rule.revision = nonce()?;
            policy.rules.retain(|v| !v.target(&rule));
            if policy.rules.len() >= 512 {
                return Err("HOOK_RULE_LIMIT".into());
            }
            policy.log(r, &rule, mode, "")?;
            policy.rules.push(rule.clone());
            save(&path(base, r)?, &policy)?;
        }
        _ => return Err(INVALID.into()),
    }
    let history = policy
        .history
        .iter()
        .rev()
        .filter(|v| v.node == node && v.key == key)
        .take(32)
        .collect::<Vec<_>>();
    let (ext, source) = resources::script(base, key).unwrap_or_default();
    Ok(json!({"rule":rule,"eligible":rule.eligible(r)? && rule.mode!="revoked" && !ext.is_empty(),"source":source,"extension":ext,"history":history}).to_string())
}
pub(super) fn check(base: &Path, r: &Run, node: &str, key: &str, hash: &str) -> Result<Rule> {
    let policy = load(base, r)?;
    let rule = policy.selected(r, node, key)?;
    if !matches!(rule.mode.as_str(), "ask" | "once" | "trusted") {
        return Err(LOCKED.into());
    }
    if !rule.eligible(r)? {
        return Err("HOOK_EVENT_NOT_READY".into());
    }
    let attempt = r.attempt(node)?;
    for k in hooks(r, node)? {
        let prev = policy.selected(r, node, &k)?;
        if prev.key == key
            || prev.event != rule.event
            || prev.mode == "revoked"
            || prev.order >= rule.order
        {
            continue;
        }
        if !policy.history.iter().any(|h| {
            h.attempt == attempt
                && h.node == node
                && h.key == prev.key
                && h.hash == hash
                && h.revision == prev.revision
                && h.outcome == "passed"
        }) {
            return Err(format!("HOOK_SEQUENCE_REQUIRED {}", prev.key));
        }
    }
    Ok(rule)
}
pub(super) fn record(base: &Path, r: &Run, rule: &Rule, outcome: &str, hash: &str) -> Result<()> {
    let mut policy = load(base, r)?;
    if outcome == "running" {
        if policy.selected(r, &rule.node, &rule.key)? != *rule {
            return Err("HOOK_STALE".into());
        }
        if rule.mode == "once" {
            let active = policy
                .rules
                .iter_mut()
                .find(|v| v.target(rule))
                .ok_or(INVALID)?;
            active.mode = "revoked".into();
            active.revision = nonce()?;
        }
    }
    policy.log(r, rule, outcome, hash)?;
    save(&path(base, r)?, &policy)
}
