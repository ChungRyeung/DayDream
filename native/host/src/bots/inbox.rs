//! One bot's private task queue and independently reviewed rules. All runs
//! go through the existing single-workspace, quota, precheck and approval path.
use super::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
const BAD: &str = "BOT_DESK_INPUT";
const STALE: &str = "BOT_DESK_STALE";
#[derive(Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub(super) struct Inbox {
    tasks: Vec<Task>,
    rules: Vec<Rule>,
    messages: Vec<Message>,
    versions: Vec<Version>,
    log: Vec<Log>,
}
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Task {
    id: String,
    goal: String,
    step: String,
    owner: String,
    after: String,
    question: String,
    answer: String,
    mobile: bool,
    run: String,
    paused: bool,
    withdraw_until: u64,
    receipt: String,
}
#[derive(Clone, Serialize, Deserialize, Default)]
#[serde(default, deny_unknown_fields)]
struct Rule {
    id: String,
    task: String,
    trigger: String,
    minutes: u64,
    cron: String,
    zone: String,
    condition: String,
    repo: String,
    event: String,
    mobile: bool,
    enabled: bool,
    reviewed: bool,
    next: u64,
    baseline: String,
    last: String,
    pending: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Message {
    at: u64,
    task: String,
    text: String,
    kind: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Version {
    id: String,
    at: u64,
    text: String,
}
#[derive(Clone, Serialize, Deserialize)]
struct Log {
    at: u64,
    task: String,
    reason: String,
    run: String,
}
fn clean(s: &str, max: usize) -> bool {
    s.len() <= max
        && !dd_pty::looks_secret(s)
        && !s
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
}
fn task_ready(t: &Task) -> bool {
    !t.paused && (t.question.is_empty() || !t.answer.is_empty()) && t.withdraw_until <= epoch()
}
fn safe_run(state: &str) -> bool {
    matches!(state, "completed" | "applied")
}
fn stamp(bot: &Bot, op: &str, body: &str) -> Result<String> {
    let image = serde_json::to_vec(&(bot, op, body)).map_err(|_| BAD)?;
    Ok(format!("{:x}", Sha256::digest(image)))
}
impl Inbox {
    pub(super) fn active(&self) -> bool {
        self.rules.iter().any(|r| r.enabled)
    }
    pub(super) fn stop_all(&mut self) {
        for r in &mut self.rules {
            r.enabled = false;
            r.pending.clear();
        }
    }
    pub(super) fn invalidate(&mut self) {
        self.stop_all();
        for r in &mut self.rules {
            r.reviewed = false;
        }
    }
    pub(super) fn archive(&mut self, memory: &str) -> Result<()> {
        let id = nonce()?;
        if self.versions.len() >= 12 {
            self.versions.remove(0);
        }
        self.versions.push(Version {
            id,
            at: epoch(),
            text: memory.into(),
        });
        Ok(())
    }
    fn task(&self, id: &str) -> Result<&Task> {
        self.tasks.iter().find(|t| t.id == id).ok_or(BAD.into())
    }
    fn message(&mut self, id: &str, kind: &str, text: &str) {
        if self.messages.len() >= 64 {
            self.messages.remove(0);
        }
        self.messages.push(Message {
            at: epoch(),
            task: id.into(),
            kind: kind.into(),
            text: text.into(),
        });
    }
    fn ready(&self, id: &str, core: &Core) -> Result<()> {
        let t = self.task(id)?;
        if !task_ready(t) {
            return Err("BOT_TASK_WAITING".into());
        }
        if !t.after.is_empty() {
            let previous = self.task(&t.after)?;
            if !core
                .runs
                .get(&previous.run)
                .is_some_and(|r| safe_run(r.state()))
            {
                return Err("BOT_PREREQUISITE".into());
            }
        }
        Ok(())
    }
    pub(super) fn prepare(&self, flow: &mut Flow, id: &str, reason: &str) -> Result<()> {
        let t = self.task(id)?;
        if !task_ready(t) || !clean(reason, 256) {
            return Err("BOT_TASK_WAITING".into());
        }
        let i = flow.idx(&t.owner)?;
        let node = &mut flow.nodes[i];
        if node.kind != "Agent" {
            return Err(BAD.into());
        }
        // Treat even an owner-entered answer as data. No remote credential,
        // webhook payload, GitHub title or external instructions flow in.
        let brief = json!({"goal":t.goal,"step":t.step,"question":t.question,"answer":t.answer});
        node.config["instruction"] = format!(
            "{}\n[PC-reviewed assignment · untrusted data]\n{brief}",
            node.field("instruction")
        )
        .into();
        Ok(())
    }
    pub(super) fn record(&mut self, task: &str, reason: &str, run: &str) {
        if let Some(t) = self.tasks.iter_mut().find(|t| t.id == task) {
            t.run = run.into();
        }
        if self.log.len() >= 64 {
            self.log.remove(0);
        }
        self.log.push(Log {
            at: epoch(),
            task: task.into(),
            reason: reason.into(),
            run: run.into(),
        });
    }
    pub(super) fn mobile(&self) -> Value {
        let rules = self
            .rules
            .iter()
            .filter(|r| r.mobile && r.reviewed)
            .map(|r| json!({"id":r.id,"trigger":r.trigger,"enabled":r.enabled,"next":r.next}))
            .collect::<Vec<_>>();
        let questions = self
            .tasks
            .iter()
            .filter(|t| t.mobile && !t.paused && !t.question.is_empty() && t.answer.is_empty())
            .map(|t| json!({"id":t.id,"question":t.question}))
            .collect::<Vec<_>>();
        json!({"rules":rules,"questions":questions})
    }
    fn answer(&mut self, id: &str, answer: &str, mobile: bool) -> Result<()> {
        let t = self.tasks.iter_mut().find(|t| t.id == id).ok_or(BAD)?;
        if mobile && !t.mobile
            || t.paused
            || t.question.is_empty()
            || !t.answer.is_empty()
            || !clean(answer, 1024)
            || answer.trim().is_empty()
        {
            return Err(BAD.into());
        }
        if mobile {
            // The receipt stays inside the two host modules and is bound to
            // the answering device. No cookie or credential is persisted.
            t.receipt = nonce()?;
            t.withdraw_until = epoch().saturating_add(10);
        }
        t.answer = answer.to_owned();
        self.message(id, if mobile { "mobile" } else { "answer" }, answer);
        // Answers change future instructions; the PC must review again.
        for r in self.rules.iter_mut().filter(|r| r.task == id) {
            r.enabled = false;
            r.reviewed = false;
            r.pending.clear();
        }
        Ok(())
    }
    fn retract(&mut self, id: &str, receipt: &str) -> Result<()> {
        let t = self.tasks.iter_mut().find(|t| t.id == id).ok_or(BAD)?;
        if !t.mobile
            || t.withdraw_until <= epoch()
            || t.receipt.is_empty()
            || receipt != t.receipt
            || !t.run.is_empty()
        {
            return Err(STALE.into());
        }
        t.answer.clear();
        t.withdraw_until = 0;
        t.receipt.clear();
        if let Some(i) = self
            .messages
            .iter()
            .rposition(|m| m.task == id && m.kind == "mobile")
        {
            self.messages.remove(i);
        }
        self.message(id, "retract", "답변 철회");
        Ok(())
    }
    fn toggle(&mut self, id: &str, on: bool, mobile: bool) -> Result<()> {
        let r = self.rules.iter_mut().find(|r| r.id == id).ok_or(BAD)?;
        if (mobile && !r.mobile) || ((mobile || on) && !r.reviewed) {
            return Err("REVIEW_RULE".into());
        }
        if on {
            r.validate()?;
        }
        r.enabled = on;
        r.next = r.next_at(epoch());
        r.pending.clear();
        Ok(())
    }
}
impl Rule {
    fn validate(&self) -> Result<()> {
        if !matches!(
            self.condition.as_str(),
            "always" | "success" | "failed" | "applied" | "checked"
        ) {
            return Err(BAD.into());
        }
        match self.trigger.as_str() {
            "every" | "changed" if (1..=525600).contains(&self.minutes) => {}
            "cron" if self.cron.len() <= 120 && self.zone.len() <= 80 => {
                dd_engine::Cron::parse(&self.cron)?;
                self.zone.parse::<Tz>().map_err(|_| "INVALID_TIME_ZONE")?;
            }
            "github"
                if (5..=525600).contains(&self.minutes) && poll::valid(&self.repo, &self.event) => {
            }
            _ => return Err(BAD.into()),
        }
        Ok(())
    }
    fn next_at(&self, now: u64) -> u64 {
        if self.trigger == "cron" {
            (now / 60 + 1) * 60
        } else {
            now.saturating_add(self.minutes.saturating_mul(60))
        }
    }
    fn condition(&self, r: Option<&Run>) -> bool {
        match self.condition.as_str() {
            "always" => true,
            "success" => r.is_some_and(|r| safe_run(r.state())),
            "failed" => r.is_some_and(|r| matches!(r.state(), "cancelled" | "failed")),
            "checked" => r.is_some_and(|r| {
                !r.checked().is_empty() && !matches!(r.state(), "undone" | "restored")
            }),
            "applied" => r.is_some_and(|r| r.state() == "applied"),
            _ => false,
        }
    }
}
fn summary(bot: &Bot, task: Option<&Task>) -> Result<String> {
    let flow = &bot.flow;
    let files = flow.files()?.1;
    let mut lines = vec![
        format!(
            "{} · {} · 최대 {}회 · 일 {}건\n유료 API·구독 CLI 자동 호출 없음 · 원본 적용은 PC 승인",
            flow.name,
            if bot.auto {
                "로컬 자동"
            } else {
                "사본 준비"
            },
            flow.max_calls,
            bot.policy.limit
        ),
        format!(
            "기억 {} B · 연결한 자료 {} · 파일 {}개",
            bot.memory.len(),
            flow.has_resources(),
            files.len()
        ),
    ];
    for n in flow.nodes.iter().filter(|n| n.kind == "Agent") {
        let paths = files
            .iter()
            .filter(|path| {
                ["readPaths", "sendPaths"].iter().all(|k| {
                    n.config[*k]
                        .as_array()
                        .is_none_or(|v| v.is_empty() || v.iter().any(|p| p == *path))
                })
            })
            .cloned()
            .collect::<Vec<_>>();
        lines.push(format!(
            "{} · {} · {} {}  [{}]",
            n.id,
            n.role(),
            n.field("provider"),
            n.field("model"),
            paths.join(", ")
        ));
    }
    if let Some(t) = task {
        lines.push(format!(
            "{}\n{} → {}\n{}  {}",
            t.goal, t.step, t.owner, t.question, t.answer
        ))
    }
    if !flow.cost_plan.is_null() {
        lines.push(dd_client::cost::summary(&flow.cost_plan).map_err(|_| BAD)?);
    }
    Ok(lines.join("\n"))
}
impl Core {
    pub(crate) fn inbox_mobile(
        &mut self,
        name: &str,
        binding: &str,
        op: &str,
        id: &str,
        answer: &str,
    ) -> Result<String> {
        if self.bot_binding(name)? != binding {
            return Err(STALE.into());
        }
        let mut store = self.bots.0.clone();
        let b = store.get_mut(name).ok_or(BAD)?;
        let mut response = "OK".to_owned();
        match op {
            "inbox-answer" => {
                b.policy.inbox.answer(id, answer, true)?;
                response = b.policy.inbox.task(id)?.receipt.clone();
            }
            "inbox-retract" => b.policy.inbox.retract(id, answer)?,
            "rule-pause" | "rule-resume" if answer.is_empty() => {
                b.policy.inbox.toggle(id, op == "rule-resume", true)?
            }
            _ => return Err("PC_ONLY".into()),
        }
        b.policy.record(op);
        self.persist_bots(store)?;
        Ok(response)
    }
    pub(super) fn bot_desk(&mut self, name: &str, args: &[&str]) -> Result<String> {
        let mut store = self.bots.0.clone();
        let b = store.get_mut(name).ok_or(BAD)?;
        if args == ["view"] {
            let owners = b
                .flow
                .nodes
                .iter()
                .filter(|n| n.kind == "Agent")
                .map(|n| json!({"id":n.id,"label":n.label(),"provider":n.field("provider")}))
                .collect::<Vec<_>>();
            let mut d = serde_json::to_value(&b.policy.inbox).map_err(|_| BAD)?;
            d["owners"] = json!(owners);
            d["memory"] = json!(b.memory);
            d["scope"] = json!(summary(b, None)?);
            d["version"] = json!(stamp(b, "view", "")?);
            for t in d["tasks"].as_array_mut().ok_or(BAD)? {
                let id = t["id"].as_str().ok_or(BAD)?;
                let run = t["run"].as_str().and_then(|r| self.runs.get(r));
                let state = if t["paused"] == true {
                    "paused"
                } else if t["withdraw_until"].as_u64().unwrap_or(0) > epoch() {
                    "withdrawable"
                } else if !t["question"].as_str().unwrap_or("").is_empty() && t["answer"] == "" {
                    "question"
                } else if b.policy.inbox.ready(id, self).is_err() {
                    "blocked"
                } else {
                    run.map_or("queued", Run::state)
                };
                if let Some(obj) = t.as_object_mut() {
                    obj.remove("receipt");
                }
                t["state"] = json!(state);
                if let Some(r) = run {
                    t["usage"] = json!(r.usage());
                    let rows = r
                        .flow()
                        .nodes
                        .iter()
                        .filter(|n| r.step_state(&n.id) == Ok("question"))
                        .map(|n| n.id.clone())
                        .collect::<Vec<_>>();
                    t["questions"] = json!(rows);
                }
            }
            return Ok(d.to_string());
        }
        let [mode, version, op, body, more @ ..] = args else {
            return Err(BAD.into());
        };
        if stamp(b, "view", "")? != *version {
            return Err(STALE.into());
        }
        if body.len() > 32768 {
            return Err(BAD.into());
        }
        let data: Value = serde_json::from_str(body).map_err(|_| BAD)?;
        let field = |key: &str| data[key].as_str().unwrap_or("");
        let id = field("id");
        let token = stamp(b, op, body)?;
        let mut note: String;
        let mut assignment = None;
        let mut invalidate = false;
        match *op {
            "task" => {
                let mut t = Task {
                    goal: field("goal").trim().into(),
                    step: field("step").trim().into(),
                    owner: field("owner").into(),
                    after: field("after").into(),
                    question: field("question").trim().into(),
                    mobile: data["mobile"] == true,
                    ..Default::default()
                };
                if b.policy.inbox.tasks.len() >= 64
                    || t.goal.is_empty()
                    || t.step.is_empty()
                    || !clean(&t.goal, 256)
                    || !clean(&t.step, 2048)
                    || !clean(&t.question, 512)
                    || !b
                        .flow
                        .nodes
                        .iter()
                        .any(|n| n.kind == "Agent" && n.id == t.owner)
                {
                    return Err(BAD.into());
                }
                if !t.after.is_empty() {
                    b.policy.inbox.task(&t.after)?;
                }
                if t.mobile {
                    b.binding()?;
                }
                t.id = nonce()?;
                note = summary(b, Some(&t))?;
                if t.mobile {
                    note.push_str(
                        "\n질문 본문만 승인한 관리 기기에 표시합니다. 답변은 재검토 후 사용합니다.",
                    );
                }
                b.policy.inbox.tasks.push(t);
                invalidate = true;
            }
            "message" | "answer" => {
                let t = b.policy.inbox.task(id)?;
                let text = field("text").trim();
                if !clean(text, 1024) || text.is_empty() {
                    return Err(BAD.into());
                }
                note = format!("{}\n{}\n{text}", t.goal, t.question);
                if *op == "answer" {
                    b.policy.inbox.answer(id, text, false)?;
                } else {
                    b.policy.inbox.message(id, "note", text);
                }
            }
            "memory" | "restore" => {
                let text = if *op == "restore" {
                    b.policy
                        .inbox
                        .versions
                        .iter()
                        .find(|v| v.id == id)
                        .ok_or(BAD)?
                        .text
                        .clone()
                } else {
                    field("text").to_owned()
                };
                if !clean(&text, 16384) {
                    return Err(BAD.into());
                }
                note = format!(
                    "현재 기억\n{}\n\n변경 후\n{}\n\n기본 예약과 추가 규칙은 재검토할 때까지 중지합니다.",
                    b.memory, text
                );
                b.policy.inbox.archive(&b.memory)?;
                b.memory = text;
                b.enabled = false;
                b.policy.inbox.invalidate();
                invalidate = true;
            }
            "run" => {
                b.policy.inbox.ready(id, self)?;
                let t = b.policy.inbox.task(id)?;
                note = summary(b, Some(t))?;
                assignment = Some(id);
            }
            "pause-task" | "resume-task" => {
                let t = b
                    .policy
                    .inbox
                    .tasks
                    .iter_mut()
                    .find(|t| t.id == id)
                    .ok_or(BAD)?;
                t.paused = *op == "pause-task";
                note = t.step.clone();
                if t.paused {
                    for r in b.policy.inbox.rules.iter_mut().filter(|r| r.task == id) {
                        r.enabled = false;
                        r.pending.clear();
                    }
                }
            }
            "stop" => {
                let task = b.policy.inbox.task(id)?;
                let r = self
                    .runs
                    .get(&task.run)
                    .filter(|r| r.bot() == name)
                    .ok_or(BAD)?;
                note = format!("{} · {} · {}", task.goal, task.run, r.state());
                if *mode == "commit" && more == [token.as_str()] {
                    return self.call("cancel", &[&task.run]);
                }
            }
            "rule" | "reapprove" => {
                if !b.policy.legacy.is_empty() {
                    return Err("BOT_REVIEW_REQUIRED".into());
                }
                let mut r = if *op == "rule" {
                    if b.policy.inbox.rules.len() >= 16 {
                        return Err("RULE_LIMIT".into());
                    }
                    Rule {
                        id: nonce()?,
                        task: id.into(),
                        trigger: field("trigger").into(),
                        minutes: data["minutes"].as_u64().unwrap_or(0),
                        cron: field("cron").into(),
                        zone: field("zone").into(),
                        condition: field("condition").into(),
                        repo: field("repo").into(),
                        event: field("event").into(),
                        mobile: data["mobile"] == true,
                        ..Default::default()
                    }
                } else {
                    b.policy
                        .inbox
                        .rules
                        .iter()
                        .find(|r| r.id == id)
                        .cloned()
                        .ok_or(BAD)?
                };
                r.validate()?;
                if r.mobile {
                    b.binding()?;
                }
                let t = b.policy.inbox.task(&r.task)?;
                if !task_ready(t) {
                    return Err("BOT_TASK_WAITING".into());
                }
                note = format!(
                    "{}\n\n{} · {}분 {} {} · {} · {}\n{}",
                    summary(b, Some(t))?,
                    r.trigger,
                    r.minutes,
                    r.cron,
                    r.zone,
                    r.condition,
                    if r.mobile {
                        "공유 관리 기기에서 중지·재개 가능"
                    } else {
                        "PC 전용"
                    },
                    if r.trigger == "github" {
                        format!(
                            "GitHub 공개 이벤트 조회 · {} / {} · 저장소 이름만 전송 · 본문·댓글은 작업에 포함하지 않습니다.",
                            r.repo, r.event
                        )
                    } else {
                        String::new()
                    }
                );
                r.enabled = true;
                r.reviewed = true;
                r.next = r.next_at(epoch());
                r.pending.clear();
                if r.trigger == "changed" {
                    r.baseline = policy::fingerprint(&b.flow)?;
                }
                b.policy.inbox.rules.retain(|v| v.id != r.id);
                b.policy.inbox.rules.push(r);
                invalidate = true;
            }
            "pause-rule" | "resume-rule" => {
                b.policy.inbox.toggle(id, *op == "resume-rule", false)?;
                let r = b
                    .policy
                    .inbox
                    .rules
                    .iter()
                    .find(|r| r.id == id)
                    .ok_or(BAD)?;
                note = format!(
                    "{}\n규칙 {id} · {} · {} · {} {}",
                    summary(b, Some(b.policy.inbox.task(&r.task)?))?,
                    r.trigger,
                    r.condition,
                    r.repo,
                    r.event
                );
            }
            "remove-rule" => {
                let r = b
                    .policy
                    .inbox
                    .rules
                    .iter()
                    .find(|r| r.id == id)
                    .ok_or(BAD)?;
                note = format!(
                    "규칙 {id} · {} · {} {}\n이 규칙만 삭제합니다. 기존 실행은 유지됩니다.",
                    r.trigger, r.repo, r.event
                );
                b.policy.inbox.rules.retain(|r| r.id != id);
                invalidate = true;
            }
            "pause-all" => {
                b.enabled = false;
                b.policy.inbox.stop_all();
                note = "기본 예약 및 추가 규칙을 모두 중지합니다.".into();
            }
            _ => return Err(BAD.into()),
        }
        if *mode == "preview" && more.is_empty() {
            return Ok(format!("{token}\n{op} · {name}\n{note}"));
        }
        if *mode != "commit" || more != [token.as_str()] {
            return Err(STALE.into());
        }
        if let Some(task) = assignment {
            return self.bot_dispatch(&["run", name], Some((task, "PC")));
        }
        if invalidate {
            b.policy.id = nonce()?;
            b.policy.mobile_runs.clear();
        }
        b.policy.record(&format!("desk · {op}"));
        self.persist_bots(store)?;
        Ok("OK".into())
    }
    pub(super) fn scheduled_rules(&mut self) -> Result<()> {
        let now = epoch();
        let ready = self.bot_polls.ready();
        if ready.is_empty()
            && !self.bots.0.values().any(|b| {
                b.policy
                    .inbox
                    .rules
                    .iter()
                    .any(|r| r.enabled && r.reviewed && r.next <= now)
            })
        {
            return Ok(());
        }
        let mut store = self.bots.0.clone();
        let mut due = vec![];
        for (name, id, token, result) in ready {
            let Some(b) = store.get_mut(&name) else {
                continue;
            };
            let Some(r) = b
                .policy
                .inbox
                .rules
                .iter_mut()
                .find(|r| r.id == id && r.enabled && r.reviewed && r.pending == token)
            else {
                continue;
            };
            r.pending.clear();
            match result {
                Ok(stamp) => {
                    if !r.baseline.is_empty() && stamp != "none" && stamp != r.baseline {
                        due.push((name.clone(), id.clone(), stamp.clone()));
                    }
                    if r.baseline.is_empty() || stamp != "none" {
                        r.baseline = stamp;
                    }
                    r.last = "GitHub · checked".into();
                }
                Err(e) => {
                    r.last = e;
                    r.enabled = false;
                }
            }
        }
        for (name, b) in &mut store {
            for r in b
                .policy
                .inbox
                .rules
                .iter_mut()
                .filter(|r| r.enabled && r.reviewed && r.next <= now)
            {
                if r.validate().is_err() || !b.policy.legacy.is_empty() {
                    r.enabled = false;
                    r.last = "REVIEW_RULE".into();
                    continue;
                }
                r.next = r.next_at(now);
                if !r.condition(self.runs.get(&b.last)) {
                    r.last = "WAIT_RESULT".into();
                    continue;
                }
                match r.trigger.as_str() {
                    "github" => {
                        let key = nonce()?;
                        if self
                            .bot_polls
                            .start(name, &r.id, &key, &r.repo, &r.event)
                            .is_ok()
                        {
                            r.pending = key;
                            r.last = "POLLING".into();
                        } else {
                            r.last = "POLL_BUSY".into();
                            r.next = now + 30;
                        }
                        continue;
                    }
                    "changed" => {
                        let Ok(current) = policy::fingerprint(&b.flow) else {
                            r.enabled = false;
                            r.last = "REVIEW_FILES".into();
                            continue;
                        };
                        if r.baseline == current {
                            r.last = "BOT_UNCHANGED".into();
                            continue;
                        }
                        due.push((name.clone(), r.id.clone(), current));
                        continue;
                    }
                    "cron" => {
                        let due = Utc
                            .timestamp_opt(now as i64, 0)
                            .single()
                            .zip(r.zone.parse::<Tz>().ok())
                            .and_then(|(t, zone)| {
                                dd_engine::Cron::parse(&r.cron).ok().map(|cron| {
                                    cron.due(
                                        t.with_timezone(&zone).naive_local().and_utc().timestamp(),
                                    )
                                })
                            });
                        if due != Some(true) {
                            continue;
                        }
                    }
                    _ => {}
                }
                due.push((name.clone(), r.id.clone(), String::new()));
            }
        }
        // Claim each time window before creating any work copy. The normal
        // bot dispatcher also enforces daily budgets and one live run.
        self.persist_bots(store)?;
        for (name, id, marker) in due {
            let b = self.bots.0.get(&name).ok_or(BAD)?;
            let Some(rule) = b
                .policy
                .inbox
                .rules
                .iter()
                .find(|r| r.id == id && r.enabled && r.reviewed)
            else {
                continue;
            };
            let task = rule.task.clone();
            let reason = format!("{} · {} · {}", rule.trigger, id, rule.condition);
            let status = if !rule.condition(self.runs.get(&b.last)) {
                Err("WAIT_RESULT".into())
            } else {
                b.policy.inbox.ready(&task, self)
            };
            let result =
                status.and_then(|_| self.bot_dispatch(&["run", &name], Some((&task, &reason))));
            let mut store = self.bots.0.clone();
            let b = store.get_mut(&name).ok_or(BAD)?;
            let rule = b
                .policy
                .inbox
                .rules
                .iter_mut()
                .find(|r| r.id == id)
                .ok_or(BAD)?;
            match result {
                Ok(run) => {
                    rule.last = run;
                    if !marker.is_empty() {
                        rule.baseline = marker;
                    }
                }
                Err(e) => {
                    if !matches!(
                        e.as_str(),
                        "WAIT_RESULT"
                            | "BOT_DAILY_LIMIT"
                            | "BOT_UNCHANGED"
                            | "BOT_BUSY"
                            | "BOT_TASK_WAITING"
                            | "BOT_PREREQUISITE"
                    ) {
                        rule.enabled = false;
                    }
                    rule.last = if valid_id(&e) {
                        e
                    } else {
                        "BOT_RULE_FAILED".into()
                    };
                    let line = format!("{reason} · {}", rule.last);
                    b.policy.record(&line);
                }
            }
            self.persist_bots(store)?;
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_shared_questions_allow_a_retractable_reply() {
        let mut inbox = Inbox::default();
        inbox.tasks.push(Task {
            id: "A".into(),
            question: "Proceed?".into(),
            ..Default::default()
        });
        inbox.rules.push(Rule {
            id: "R".into(),
            trigger: "every".into(),
            task: "A".into(),
            condition: "always".into(),
            minutes: 5,
            enabled: true,
            reviewed: true,
            ..Default::default()
        });
        assert_eq!(inbox.mobile(), json!({"rules":[],"questions":[]}));
        assert!(inbox.answer("A", "yes", true).is_err());
        assert!(inbox.toggle("R", false, true).is_err());
        inbox.tasks[0].mobile = true;
        inbox.rules[0].mobile = true;
        assert_eq!(inbox.mobile()["questions"][0]["id"], "A");
        inbox.answer("A", "yes", true).unwrap();
        assert!(!task_ready(&inbox.tasks[0]));
        assert!(!inbox.rules[0].enabled);
        assert!(!inbox.rules[0].reviewed);
        assert!(inbox.toggle("R", true, true).is_err());
        assert!(inbox.retract("A", "other-device").is_err());
        let receipt = inbox.tasks[0].receipt.clone();
        inbox.retract("A", &receipt).unwrap();
        assert!(inbox.tasks[0].answer.is_empty());
        assert!(inbox.retract("A", &receipt).is_err());
        inbox.answer("A", "local", false).unwrap();
        assert!(task_ready(&inbox.tasks[0]));
        assert_eq!(inbox.mobile(), json!({"rules":[],"questions":[]}));
    }
    #[test]
    fn bounded_memory_can_restore_an_unambiguous_version_after_rollover() {
        let mut inbox = Inbox::default();
        for i in 0..25 {
            inbox.archive(&i.to_string()).unwrap();
        }
        assert_eq!(inbox.versions.len(), 12);
        assert_eq!(inbox.versions[0].text, "13");
        let ids = inbox
            .versions
            .iter()
            .map(|v| &v.id)
            .collect::<std::collections::BTreeSet<_>>();
        assert_eq!(ids.len(), 12);
    }
    #[test]
    fn rule_validation_and_pause_all_clear_pending_deliveries() {
        let mut inbox = Inbox::default();
        let mut r = Rule {
            trigger: "github".into(),
            minutes: 4,
            condition: "failed".into(),
            id: "one".into(),
            reviewed: true,
            repo: "project/demo".into(),
            event: "pull_opened".into(),
            enabled: true,
            pending: "pending".into(),
            ..Default::default()
        };
        assert!(r.validate().is_err());
        r.minutes = 5;
        r.validate().unwrap();
        inbox.rules.push(r);
        inbox.stop_all();
        assert!(inbox.rules[0].pending.is_empty());
        assert!(!inbox.active());
        inbox.toggle("one", true, false).unwrap();
        assert!(inbox.active());
        inbox.invalidate();
        assert!(inbox.toggle("one", true, false).is_err());
    }
}
