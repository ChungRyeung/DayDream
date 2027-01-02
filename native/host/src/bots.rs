//! Manual staging by default. Local-only continuation requires explicit PC opt-in. No background terminal input, provider
//! billing, scripts or unattended apply. Claim before creating, never replay.
use super::*;
mod inbox;
mod legacy;
mod migration;
mod policy;
pub(crate) mod poll;
pub(crate) mod webhook;
use chrono::{TimeZone, Utc};
use chrono_tz::Tz;
use policy::Policy;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Clone, Serialize, Deserialize)]
struct Bot {
    flow: Flow,
    #[serde(default)]
    policy: Policy,
    memory: String,
    #[serde(default)]
    auto: bool,
    #[serde(default)]
    events: Vec<String>,
    minutes: u64,
    cron: String,
    zone: String,
    enabled: bool,
    next: u64,
    last: String,
    error: String,
}
type Store = BTreeMap<String, Bot>;
#[derive(Default)]
pub struct Bots(Store);
impl Bots {
    pub fn load(path: &Path) -> Result<Self> {
        let p = path.join("bots.json");
        if !p.try_exists().map_err(|_| "BOT_IO")? {
            return Ok(Self::default());
        }
        let mut store: Store = read_json(&p)?;
        for bot in store.values_mut() {
            if bot.policy.id.is_empty() {
                bot.policy.id = nonce()?
            }
        }
        Ok(Self(store))
    }
    pub fn enabled(&self) -> bool {
        self.0
            .values()
            .any(|b| b.enabled || b.policy.inbox.active())
    }
    pub fn summary(&self) -> String {
        let mut out = String::new();
        for (name, b) in &self.0 {
            let status = if b.enabled { "활성" } else { "중지" };
            let mode = if b.auto { "로컬 자동" } else { "준비" };
            let schedule = if let Some(source) = &b.policy.hook {
                format!("{} · {}", source.repo, source.event)
            } else if !b.cron.is_empty() {
                format!("{} {}", b.cron, b.zone)
            } else if b.minutes > 0 {
                format!("{}분", b.minutes)
            } else {
                "수동".into()
            };
            out.push_str(&format!(
                "{name} · {status} · {mode} · {schedule} · {} {} {}\n",
                b.last,
                b.error,
                b.policy.describe()
            ))
        }
        out
    }
}
impl Core {
    fn persist_bots(&mut self, store: Store) -> Result<()> {
        save(&self.dir.join("bots.json"), &store)?;
        self.bots = Bots(store);
        Ok(())
    }
    pub(super) fn bot_command(&mut self, args: &[&str]) -> Result<String> {
        self.bot_dispatch(args, None)
    }
    fn bot_dispatch(&mut self, args: &[&str], assignment: Option<(&str, &str)>) -> Result<String> {
        let [op, name, fields @ ..] = args else {
            return Err("BOT_NAME".into());
        };
        if *op == "legacy" {
            return self.bot_legacy(name, fields);
        }
        if !valid_name(name) {
            return Err("BOT_NAME".into());
        }
        if *op == "desk" {
            return self.bot_desk(name, fields);
        }
        let mut store = self.bots.0.clone();
        if let ("create", [raw]) = (*op, fields) {
            if store.len() >= 64 || store.contains_key(*name) {
                return Err("BOT_EXISTS_OR_LIMIT".into());
            }
            let mut flow = crate::expand::resolve(&self.dir, &self.profile, raw)?;
            if flow.pc_output_or_tools() {
                return Err("PC_ONLY".into());
            }
            if flow.paid() {
                return Err("PAID_BLOCKED".into());
            }
            flow.bind(&self.dir)?;
            store.insert(
                name.to_string(),
                Bot {
                    flow,
                    policy: Policy::new()?,
                    memory: String::new(),
                    auto: false,
                    events: vec![],
                    minutes: 0,
                    cron: String::new(),
                    zone: String::new(),
                    enabled: false,
                    next: 0,
                    last: String::new(),
                    error: String::new(),
                },
            );
        } else {
            let b = store.get_mut(*name).ok_or("BOT_NOT_FOUND")?;
            let edited = matches!(
                *op,
                "memory" | "mode" | "policy" | "every" | "cron" | "webhook"
            );
            if edited {
                // Even reverting a local edit cannot revive an earlier mobile grant.
                b.policy.id = nonce()?;
                b.policy.mobile_runs.clear();
                b.policy.inbox.invalidate();
            }
            match (*op, fields) {
                ("mode", ["manual"]) => b.auto = false,
                ("mode", ["local"])
                    if b.flow.local_only
                        && b.flow.nodes.iter().all(|n| {
                            n.kind != "Agent"
                                || (n.local_agent() && n.field("executionMode").is_empty())
                        }) =>
                {
                    b.auto = true;
                    b.enabled = false;
                }
                ("webhook", settings) => {
                    b.policy.hook = webhook::Source::parse(settings)?;
                    b.enabled = b.policy.hook.is_some();
                    b.minutes = 0;
                    b.cron.clear();
                    b.next = 0;
                    b.error.clear()
                }
                ("resume", []) if !b.policy.legacy.is_empty() => {
                    return Err("BOT_REVIEW_REQUIRED".into());
                }
                ("resume", []) => b.resume()?,
                ("schedule-review", []) => {
                    let (digest, review) = b.review_schedule(&self.dir, name)?;
                    return Ok(format!("{digest}\n{review}"));
                }
                ("schedule-approve", [digest]) => {
                    let (current, _) = b.review_schedule(&self.dir, name)?;
                    if *digest != current {
                        return Err("PREVIEW_REQUIRED".into());
                    }
                    b.resume()?;
                    b.policy.record("PC · schedule approved");
                }
                ("policy", [precheck, limit, zone]) => b.configure(precheck, limit, zone)?,
                ("history", []) => return Ok(b.policy.history.join("\n")),
                ("run", []) | ("timer", []) | ("event", [_]) => {
                    if b.flow.paid()
                        || b.flow.pc_output_or_tools()
                        || (b.auto
                            && (!b.flow.local_only
                                || b.flow.nodes.iter().any(|n| {
                                    n.kind == "Agent"
                                        && (!n.local_agent()
                                            || !n.field("executionMode").is_empty())
                                })))
                    {
                        return Err("PC_ONLY".into());
                    }
                    if *op == "event"
                        && !b.policy.legacy.is_empty()
                        && (!b.enabled || b.policy.hook.is_none())
                    {
                        return Err("BOT_REVIEW_REQUIRED".into());
                    }
                    if *op == "timer" && (!b.enabled || b.policy.hook.is_some()) {
                        return Err("BOT_PAUSED".into());
                    }
                    if *op == "event" && !b.enabled && b.policy.hook.is_some() {
                        return Err("BOT_PAUSED".into());
                    }
                    if let [event] = fields {
                        if !valid_id(event) || dd_pty::looks_secret(event) {
                            return Err("INVALID_EVENT".into());
                        }
                        if b.events.iter().any(|e| e == event) {
                            return Err("DUPLICATE_EVENT".into());
                        }
                    }
                    if self.runs.values().any(|r| {
                        r.bot() == *name
                            && (r.count() > 0
                                || !matches!(
                                    r.state(),
                                    "cancelled"
                                        | "applied"
                                        | "undone"
                                        | "restored"
                                        | "completed"
                                        | "failed"
                                        | "rejected"
                                ))
                    }) {
                        return Err("BOT_BUSY".into());
                    }
                    b.reserve(op)?;
                    let mut flow = b.flow.clone();
                    if let Some((task, reason)) = assignment {
                        b.policy.inbox.prepare(&mut flow, task, reason)?;
                    }
                    if !b.memory.is_empty() {
                        let input = flow
                            .nodes
                            .iter_mut()
                            .find(|n| n.kind == "Input")
                            .ok_or("INVALID_FLOW")?;
                        input.config["goal"] =
                            format!("{}\n[{}]\n{}", input.field("goal"), name, b.memory).into();
                    }
                    if let [event] = fields {
                        if b.events.len() >= 256 {
                            b.events.remove(0);
                        }
                        b.events.push(event.to_string());
                    }
                    // Reserve before a side effect. Crashes leave a visible reservation.
                    self.persist_bots(store.clone())?;
                    let id = match self.create(flow, name.to_string()) {
                        Ok(id) => id,
                        Err(code) => {
                            self.bot_failed(name, &code)?;
                            return Err(code);
                        }
                    };
                    let b = store.get_mut(*name).ok_or("BOT_NOT_FOUND")?;
                    if b.auto {
                        match self.call("auto", &[&id]) {
                            Ok(_) => b.error.clear(),
                            Err(e) => b.error = e,
                        }
                    } else {
                        b.error.clear()
                    }
                    b.last = id.clone();
                    if let Some((task, reason)) = assignment {
                        b.policy.inbox.record(task, reason, &id);
                    }
                    if b.policy.mobile_runs.len() >= 8 {
                        b.policy.mobile_runs.remove(0);
                    }
                    b.policy.mobile_runs.push(id.clone());
                    b.policy.record(&format!("{op} · {id}"));
                    self.persist_bots(store)?;
                    return Ok(id);
                }
                ("memory", [text]) if text.len() <= 16384 && !dd_pty::looks_secret(text) => {
                    b.policy.inbox.archive(&b.memory)?;
                    b.enabled = false;
                    b.memory = text.to_string()
                }
                ("pause-main", []) => b.enabled = false,
                ("pause", []) => {
                    b.enabled = false;
                    b.policy.inbox.stop_all();
                }
                ("remove", []) => {
                    store.remove(*name);
                    self.persist_bots(store)?;
                    return Ok("OK".into());
                }
                ("every", [minutes]) => {
                    let n = minutes
                        .parse::<u64>()
                        .ok()
                        .filter(|n| (1..=525600).contains(n))
                        .ok_or("INVALID_INTERVAL")?;
                    b.policy.hook = None;
                    b.cron.clear();
                    b.minutes = n;
                    b.next = epoch() + n * 60;
                    b.enabled = true;
                    b.error.clear()
                }
                ("cron", [expr, zone]) => {
                    dd_engine::Cron::parse(expr)?;
                    zone.parse::<Tz>().map_err(|_| "INVALID_TIME_ZONE")?;
                    b.policy.hook = None;
                    b.cron = one(expr);
                    b.zone = zone.to_string();
                    b.next = (epoch() / 60 + 1) * 60;
                    b.enabled = true;
                    b.error.clear()
                }
                _ => return Err("BOT_ACTION".into()),
            }
            if edited && !b.policy.legacy.is_empty() {
                b.enabled = false;
                b.next = 0;
                b.policy.record("PC · edited · paused");
                self.persist_bots(store)?;
                return Ok("이전 봇 설정을 저장했습니다. 예약은 중지 상태입니다. 자동화 → 예약 재개에서 다시 승인하세요.".into());
            }
        }
        self.persist_bots(store)?;
        Ok("OK".into())
    }
    pub(super) fn schedules(&mut self) -> Result<()> {
        self.scheduled_rules()?;
        let now = epoch();
        if !self
            .bots
            .0
            .values()
            .any(|b| b.enabled && b.policy.hook.is_none() && b.next <= now)
        {
            return Ok(());
        }
        let mut store = self.bots.0.clone();
        let mut due = vec![];
        let mut changed = false;
        for (name, b) in &mut store {
            if !b.enabled || b.policy.hook.is_some() || b.next > now {
                continue;
            }
            changed = true;
            if b.cron.is_empty() {
                b.next = now + b.minutes * 60
            } else {
                b.next = (now / 60 + 1) * 60;
                let zone = b.zone.parse::<Tz>().map_err(|_| "INVALID_TIME_ZONE")?;
                let t = Utc
                    .timestamp_opt(now as i64, 0)
                    .single()
                    .ok_or("CLOCK_ERROR")?
                    .with_timezone(&zone);
                if !dd_engine::Cron::parse(&b.cron)?.due(t.naive_local().and_utc().timestamp()) {
                    continue;
                }
            }
            due.push(name.clone());
        }
        if changed {
            self.persist_bots(store)?
        }
        for name in due {
            if let Err(e) = self.bot_command(&["timer", &name]) {
                if matches!(e.as_str(), "BOT_UNCHANGED" | "BOT_DAILY_LIMIT" | "BOT_BUSY") {
                    continue;
                }
                self.bot_failed(&name, &e)?
            }
        }
        Ok(())
    }
}
fn valid_name(name: &str) -> bool {
    !name.is_empty()
        && name.chars().count() <= 64
        && name
            .chars()
            .all(|c| c.is_alphanumeric() || "-_".contains(c))
}
