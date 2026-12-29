//! Bind every trigger to an existing PC-selected workflow. A mobile grant
//! covers exactly one binding and cannot change the workflow or its schedule.
use super::*;
use sha2::{Digest, Sha256};

#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default)]
pub(super) struct Policy {
    pub id: String,
    pub legacy: String,
    pub migration: String,
    pub hook: Option<webhook::Source>,
    pub changed: bool,
    pub limit: u64,
    day: String,
    count: u64,
    baseline: String,
    pub history: Vec<String>,
    /// Bounded lookup keys for this configuration only. Keys are never
    /// projected to mobile clients and never count as a run grant.
    pub mobile_runs: Vec<String>,
}
impl Policy {
    pub fn new() -> Result<Self> {
        Ok(Self {
            id: nonce()?,
            ..Self::default()
        })
    }
    pub fn describe(&self) -> String {
        let mut parts = Vec::new();
        if self.limit > 0 {
            parts.push(format!("일 {}/{}", self.count, self.limit))
        }
        if self.changed {
            parts.push("파일 변경 시".into())
        }
        if !self.legacy.is_empty() {
            parts.push("이전됨 · PC".into())
        }
        parts.join(" · ")
    }
    pub fn record(&mut self, text: &str) {
        if self.history.len() >= 64 {
            self.history.remove(0);
        }
        self.history.push(format!("{} · {}", epoch(), one(text)));
    }
    pub(super) fn carry_day(&mut self, row: &serde_json::Value) {
        if let (Some(day), Some(count)) = (row["day"].as_str(), row["count"].as_u64())
            && chrono::NaiveDate::parse_from_str(day, "%Y-%m-%d").is_ok()
        {
            self.day = day.to_owned();
            self.count = count;
        }
    }
    fn claim(&mut self, op: &str, date: &str, baseline: Option<String>) -> Result<()> {
        if self.day != date {
            self.day = date.to_string();
            self.count = 0;
        }
        if self.limit > 0 && self.count >= self.limit {
            return Err("BOT_DAILY_LIMIT".into());
        }
        if let Some(stamp) = baseline {
            if self.baseline == stamp && op != "run" {
                return Err("BOT_UNCHANGED".into());
            }
            self.baseline = stamp
        }
        self.count = self.count.saturating_add(1);
        self.record(&format!("{op} · reserved"));
        Ok(())
    }
}
fn timezone(zone: &str) -> Result<Tz> {
    if zone.is_empty() {
        Ok(chrono_tz::UTC)
    } else {
        zone.parse::<Tz>().map_err(|_| "INVALID_TIME_ZONE".into())
    }
}
// Only the manifest's existing allowlist is considered. Never follow a
// symlink or inspect the rest of a project directory during a precheck.
pub(super) fn fingerprint(flow: &Flow) -> Result<String> {
    use dd_owner::ntfs;
    use std::os::windows::fs::OpenOptionsExt;
    let (root, files) = flow.files()?;
    let mut hash = Sha256::new();
    for name in files {
        let file = Path::new(&name);
        if !root.is_absolute()
            || name.contains(':')
            || !file
                .components()
                .all(|c| matches!(c, std::path::Component::Normal(_)))
        {
            return Err("INVALID_FILE".into());
        }
        let path = root.join(file);
        let (parent, _pins) = ntfs::pin_parent(path.to_str().ok_or("INVALID_FILE")?)
            .map_err(|_| "UNSAFE_WORKSPACE")?;
        hash.update(name.as_bytes());
        hash.update([0]);
        match fs::File::options()
            .read(true)
            .custom_flags(0x0020_0000)
            .open(path)
        {
            Ok(f) => {
                let (digest, _) =
                    ntfs::inspect(&f, &parent, 1_048_576).map_err(|_| "UNSAFE_WORKSPACE")?;
                hash.update(digest);
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => hash.update(b"absent"),
            _ => return Err("UNSAFE_WORKSPACE".into()),
        }
        hash.update([0]);
    }
    Ok(format!("{:x}", hash.finalize()))
}

impl Bot {
    pub fn configure(&mut self, pre: &str, limit: &str, zone: &str) -> Result<()> {
        if !matches!(pre, "changed" | "always") {
            return Err("BOT_PRECHECK".into());
        }
        timezone(zone)?;
        self.policy.limit = limit
            .parse::<u64>()
            .ok()
            .filter(|n| *n <= 1440)
            .ok_or("BOT_LIMIT")?;
        self.zone = zone.to_string();
        self.policy.changed = pre == "changed";
        self.policy.baseline = if self.policy.changed {
            fingerprint(&self.flow)?
        } else {
            String::new()
        };
        Ok(())
    }
    pub fn reserve(&mut self, op: &str) -> Result<()> {
        let day = Utc::now()
            .with_timezone(&timezone(&self.zone)?)
            .date_naive()
            .to_string();
        let baseline = if self.policy.changed {
            Some(fingerprint(&self.flow)?)
        } else {
            None
        };
        self.policy.claim(op, &day, baseline)
    }
    pub fn resume(&mut self) -> Result<()> {
        if self.enabled {
            return Err("BOT_ACTIVE".into());
        }
        self.next = if self.policy.hook.is_some() {
            0
        } else if !self.cron.is_empty() {
            dd_engine::Cron::parse(&self.cron)?;
            timezone(&self.zone)?;
            (epoch() / 60 + 1) * 60
        } else if (1..=525600).contains(&self.minutes) {
            epoch() + self.minutes * 60
        } else {
            return Err("NO_SCHEDULE".into());
        };
        self.enabled = true;
        self.error.clear();
        Ok(())
    }
    fn binding(&self) -> Result<String> {
        if self.policy.id.is_empty()
            || !self.policy.legacy.is_empty()
            || !self.memory.is_empty()
            || self.auto
            || self.flow.local_only
            || self.flow.paid()
            || self.flow.nodes.iter().any(|n| {
                (n.kind == "Agent" && !matches!(n.field("provider"), "ollama" | "lmstudio"))
                    || crate::flow::RESOURCE_FIELDS.iter().any(|(field, _)| {
                        n.config
                            .get(field)
                            .is_some_and(|x| !x.as_array().is_some_and(Vec::is_empty))
                    })
            })
        {
            return Err("PC_ONLY".into());
        }
        let bytes = serde_json::to_vec(&(
            &self.policy.id,
            &self.flow,
            self.minutes,
            &self.cron,
            &self.zone,
            &self.policy.hook,
            self.policy.limit,
            self.policy.changed,
        ))
        .map_err(|_| "INVALID_BOT")?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }
}

impl Core {
    pub(super) fn bot_failed(&mut self, name: &str, code: &str) -> Result<()> {
        let mut store = self.bots.0.clone();
        if let Some(b) = store.get_mut(name)
            && (b.error != code || b.enabled)
        {
            b.error = if valid_id(code) {
                code.to_owned()
            } else {
                "BOT_FAILED".into()
            };
            b.enabled = false;
            b.policy.record(&b.error);
            self.persist_bots(store)?
        }
        Ok(())
    }
    pub(crate) fn bot_binding(&self, name: &str) -> Result<String> {
        if dd_pty::looks_secret(name) {
            return Err("PC_ONLY".into());
        }
        self.bots.0.get(name).ok_or("BOT_NOT_FOUND")?.binding()
    }
    pub(crate) fn bot_status(&self, name: &str, binding: &str) -> Result<serde_json::Value> {
        if self.bot_binding(name)? != binding {
            return Err("BOT_CHANGED".into());
        }
        let b = self.bots.0.get(name).ok_or("BOT_NOT_FOUND")?;
        let run = b
            .policy
            .mobile_runs
            .last()
            .and_then(|id| self.runs.get(id))
            .filter(|r| r.bot() == name);
        let today = Utc::now()
            .with_timezone(&timezone(&b.zone)?)
            .date_naive()
            .to_string();
        let used = if today == b.policy.day {
            b.policy.count
        } else {
            0
        };
        let history = b
            .policy
            .mobile_runs
            .iter()
            .rev()
            .filter_map(|id| self.runs.get(id))
            .filter(|run| run.bot() == name)
            .take(8)
            .map(|r| serde_json::json!({"at":r.created(),"state":r.state()}))
            .collect::<Vec<_>>();
        let schedule = if b.policy.hook.is_some() {
            "webhook".to_string()
        } else if !b.cron.is_empty() {
            format!("{} {}", b.cron, b.zone)
        } else if b.minutes > 0 {
            format!("{}분", b.minutes)
        } else {
            String::new()
        };
        Ok(
            serde_json::json!({"name":name,"enabled":b.enabled,"next":b.next,
           "schedule":schedule,"state":run.map(Run::state),"blocked":!b.error.is_empty(),
           "changed":b.policy.changed,"limit":b.policy.limit,"used":used,
           "history":history,"interval":b.minutes>0}),
        )
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn unchanged_files_do_not_consume_daily_budget() {
        let mut p = Policy {
            limit: 1,
            baseline: "a".into(),
            ..Default::default()
        };
        assert!(p.claim("timer", "day", Some("a".into())).is_err());
        assert_eq!(p.count, 0);
        p.claim("timer", "day", Some("b".into())).unwrap();
        assert!(p.claim("timer", "day", Some("c".into())).is_err());
        p.claim("timer", "tomorrow", Some("c".into())).unwrap();
        assert_eq!(p.count, 1);
    }
}
