//! Per-run collaboration. No command or terminal output is interpreted as a
//! request. Direct instructions are PC-approved data, scoped to one target.
use super::*;
mod assignments;
mod consult;
mod continuity;
pub(super) use consult::Dialogue;
pub(super) use continuity::{Bookmark, Opening};
#[cfg(test)]
mod tests;

const LIMIT: usize = 192;
const SHORT: usize = 4096;
const STOP: &str = "TEAM_READ_ONLY";

#[derive(Serialize, Deserialize, Default)]
#[serde(default)]
pub(super) struct Book {
    pub(super) revision: u64,
    paused: bool,
    messages: Vec<Message>,
    briefs: Vec<Brief>,
    consultations: usize,
    open: String,
}
#[derive(Serialize, Deserialize)]
struct Message {
    seq: u64,
    at: u64,
    kind: String,
    from: String,
    to: String,
    text: String,
    attempt: String,
}
#[derive(Serialize, Deserialize)]
struct Brief {
    source: usize,
    target: usize,
    assignment: bool,
    text: String,
}

fn safe(s: &str, limit: usize) -> Result<&str> {
    if s.trim().is_empty()
        || s.len() > limit
        || s.chars().any(|c| {
            (c.is_control() && !matches!(c, '\n' | '\t'))
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        || dd_pty::looks_secret(s)
    {
        return Err("INVALID_OR_PRIVATE_MESSAGE".into());
    }
    Ok(s)
}
// A deliberate PC action may place text in a live terminal. Enter remains a
// separate keystroke and neither the pasted text nor raw input is journalled.
fn pending_input(text: &str) -> Result<String> {
    safe(text, 65536 - 12)?;
    if text.trim_start().starts_with(['/', '!', '@']) {
        return Err("PLAIN_MESSAGE_ONLY".into());
    }
    Ok(format!("\x1b[200~{text}\x1b[201~"))
}
fn limited(s: &str) -> String {
    if dd_pty::looks_secret(s) {
        return "[private]".into();
    }
    if s.len() <= SHORT {
        s.to_string()
    } else {
        let mut end = SHORT - 4;
        while !s.is_char_boundary(end) {
            end -= 1
        }
        format!("{}…", &s[..end])
    }
}
impl Book {
    pub(super) fn valid(&self, len: usize) -> bool {
        self.messages.len() <= LIMIT
            && self.briefs.len() <= 128
            && self.consultations <= 6
            && self.briefs.iter().all(|b| {
                b.source < len
                    && b.target < len
                    && b.source != b.target
                    && safe(&b.text, SHORT).is_ok()
            })
            && self
                .messages
                .iter()
                .all(|m| m.seq <= self.revision && m.text.len() <= SHORT)
    }
    pub(super) fn log(&mut self, kind: &str, from: &str, to: &str, text: &str, attempt: &str) {
        self.revision = self.revision.saturating_add(1);
        if self.messages.len() >= LIMIT {
            self.messages.remove(0);
        }
        self.messages.push(Message {
            seq: self.revision,
            at: epoch(),
            kind: kind.into(),
            from: from.into(),
            to: to.into(),
            text: limited(text),
            attempt: attempt.into(),
        })
    }
    pub(super) fn invalidate(&mut self, i: usize) {
        // A rerun of the child keeps its approved parent assignment. Rerunning
        // the lead invalidates that lead's whole set of instructions.
        self.briefs
            .retain(|b| b.source != i && (b.target != i || b.assignment));
        self.revision = self.revision.saturating_add(1);
    }
    pub(super) fn has_briefs(&self) -> bool {
        !self.briefs.is_empty()
    }
    pub(super) fn recover_dialogue(&mut self) -> bool {
        if self.open.is_empty() {
            return false;
        }
        let id = std::mem::take(&mut self.open);
        self.log(
            "interrupted",
            "PC",
            &id,
            "서비스 재시작으로 중단됨. 자동 재전송 없음.",
            "",
        );
        true
    }
    fn records(&self, node: Option<&str>) -> String {
        self.messages
            .iter()
            .rev()
            .filter(|m| {
                node.is_none_or(|id| m.from == id || m.to.split(',').any(|dest| dest == id))
            })
            .map(|m| {
                format!(
                    "{}\t{}\t{}\t{}\t{}\t{}\t{}",
                    m.seq,
                    m.at,
                    m.kind,
                    m.from,
                    m.to,
                    m.attempt,
                    one(&m.text).chars().take(240).collect::<String>()
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
    fn get(&self, key: &str) -> Result<&str> {
        let n = key.parse::<u64>().map_err(|_| "TEAM_MESSAGE_ID")?;
        self.messages
            .iter()
            .find(|m| m.seq == n)
            .map(|m| m.text.as_str())
            .ok_or("TEAM_MESSAGE_EXPIRED".into())
    }
}
impl Record {
    pub(super) fn is_lead(&self, i: usize) -> bool {
        let n = &self.flow.nodes[i];
        n.role() == "plan" && n.config["orchestrator"] == true
    }
    fn children(&self, i: usize) -> Vec<usize> {
        self.flow
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| {
                n.kind == "Agent"
                    && self
                        .flow
                        .sources(&n.id, "plan")
                        .iter()
                        .any(|&(p, k)| p == i && k == "plan")
            })
            .map(|(j, _)| j)
            .collect()
    }
    fn brief(&self, i: usize, j: usize) -> Option<&str> {
        self.team
            .briefs
            .iter()
            .find(|b| b.source == i && b.target == j && b.assignment)
            .map(|b| b.text.as_str())
            .or_else(|| {
                self.flow.nodes[j]
                    .config
                    .get("task")
                    .and_then(|v| v.as_str())
                    .filter(|s| safe(s, SHORT).is_ok())
            })
    }
    pub(super) fn require_assignments(&self, i: usize) -> Result<()> {
        if self.is_lead(i) {
            let children = self.children(i);
            if children.is_empty() {
                return Err("ORCHESTRATOR_CHILD_REQUIRED".into());
            }
            let missing = children
                .iter()
                .filter(|&&j| self.brief(i, j).is_none())
                .map(|&j| self.flow.nodes[j].id.as_str())
                .collect::<Vec<_>>();
            if !missing.is_empty() {
                return Err(format!(
                    "팀 협업에서 먼저 담당 업무를 배정하세요 · {}",
                    missing.join(", ")
                ));
            }
        }
        Ok(())
    }
    pub(super) fn append_directives(&self, i: usize, out: &mut String) {
        let node = &self.flow.nodes[i];
        if self.is_lead(i) {
            self.delegation_prompt(i, out);
        }
        let mut assigned = false;
        for (p, _) in self.flow.sources(&node.id, "plan") {
            if self.steps[p].state == "done"
                && let Some(msg) = self.brief(p, i)
            {
                assigned = true;
                out.push_str(&format!(
                    "\n[Assignment · {}]\n{msg}\n",
                    self.flow.nodes[p].id
                ))
            }
        }
        if !assigned && let Ok(msg) = safe(node.field("task"), SHORT) {
            out.push_str(&format!("\n[Assignment]\n{msg}\n"))
        }
        for b in self
            .team
            .briefs
            .iter()
            .filter(|b| b.target == i && !b.assignment)
        {
            out.push_str(&format!(
                "\n[PC-reviewed handoff · {}]\n{}\n",
                self.flow.nodes[b.source].id, b.text
            ))
        }
    }
    pub(super) fn capture_result(&mut self, i: usize, text: &str) {
        let n = &self.flow.nodes[i];
        if n.kind != "Agent" {
            return;
        }
        let recipients = self
            .flow
            .nodes
            .iter()
            .filter(|to| self.flow.parents(&to.id).contains(&i))
            .map(|n| n.id.as_str())
            .collect::<Vec<_>>()
            .join(",");
        let to = if self.is_lead(i) { "PC" } else { &recipients };
        self.team
            .log("result", &n.id, to, text, &self.steps[i].attempt);
    }
    fn member(&self, id: &str, attempt: &str) -> Result<usize> {
        let i = self.flow.idx(id)?;
        if self.flow.nodes[i].kind != "Agent"
            || self.flow.policy_helper(i)
            || self.steps[i].state == "skipped"
        {
            return Err("TEAM_MEMBER_REQUIRED".into());
        }
        if self.steps[i].attempt != attempt {
            return Err("STALE_ATTEMPT".into());
        }
        Ok(i)
    }
    fn isolated(&self, i: usize, j: usize) -> bool {
        self.group_for(i)
            .is_some_and(|a| self.group_for(j).is_some_and(|b| a != b))
    }
    fn summary(&self) -> String {
        let mut out = format!(
            "{}\t{}\t{}\t{}\t{}\t{}",
            self.team.revision,
            if self.team.paused { "paused" } else { "active" },
            self.calls,
            self.flow.max_calls,
            self.team.consultations,
            self.team.open
        );
        for (i, n) in self
            .flow
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.kind == "Agent")
        {
            let step = &self.steps[i];
            let mut state = vec![];
            for (p, _) in self.flow.sources(&n.id, "plan") {
                if let Some(msg) = self.brief(p, i) {
                    state.push(format!("{} · {}", self.flow.nodes[p].id, one(msg)))
                } else if self.is_lead(p) {
                    state.push(format!("{} · 배정 대기", self.flow.nodes[p].id))
                }
            }
            for b in self
                .team
                .briefs
                .iter()
                .filter(|b| b.target == i && !b.assignment)
            {
                state.push(format!(
                    "{} · {}",
                    self.flow.nodes[b.source].id,
                    one(&b.text)
                ))
            }
            let mut conflicts = vec![];
            if matches!(n.role(), "code" | "test") && n.config["readOnly"] != true {
                for (j, other) in self.flow.nodes.iter().enumerate() {
                    if j == i
                        || !matches!(other.role(), "code" | "test")
                        || other.config["readOnly"] == true
                        || self.isolated(i, j)
                        || self.flow.reachable(i, j)
                        || self.flow.reachable(j, i)
                        || self.steps[j].state == "skipped"
                    {
                        continue;
                    }
                    let paths = n.config["paths"].as_array().filter(|xs| !xs.is_empty());
                    let others = other.config["paths"].as_array().filter(|xs| !xs.is_empty());
                    if paths
                        .zip(others)
                        .is_none_or(|(a, b)| a.iter().any(|v| b.contains(v)))
                    {
                        conflicts.push(other.id.as_str())
                    }
                }
            }
            let children = self
                .children(i)
                .iter()
                .map(|&j| self.flow.nodes[j].id.as_str())
                .collect::<Vec<_>>()
                .join(",");
            out.push_str(&format!(
                "\n{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                n.id,
                step.state,
                n.field("provider"),
                one(n.field("model")),
                self.is_lead(i),
                children,
                step.input,
                step.output,
                step.turn,
                conflicts.join(","),
                one(&state.join(" / "))
            ));
        }
        out
    }
}
impl Run {
    pub(crate) fn team_busy(&self) -> bool {
        self.dialogue.is_some() || self.advisor.busy()
    }
    pub(crate) fn team_paused(&self) -> bool {
        self.record.team.paused
    }
    pub(super) fn team_command(&mut self, args: &[&str]) -> Result<String> {
        let rec = &self.record;
        match args {
            ["status"] | [] => return Ok(rec.summary()),
            ["log"] => return Ok(rec.team.records(None)),
            ["history", id] => {
                rec.flow.idx(id)?;
                return Ok(rec.team.records(Some(id)));
            }
            ["show", seq] => return Ok(rec.team.get(seq)?.into()),
            _ => {}
        }
        crate::sessions::require_open(self)?;
        if !self.can_control_team() {
            return Err(STOP.into());
        }
        match args {
            ["memory", id, attempt] => {
                let i = rec.member(id, attempt)?;
                return Ok(self.memory_status(i)?.into());
            }
            ["forget", id, attempt] => {
                let i = rec.member(id, attempt)?;
                if self.active.contains_key(&i) || self.bookmarks.remove(&i).is_none() {
                    return Err("NO_CONVERSATION".into());
                }
                self.record
                    .team
                    .log("forget", "PC", id, "DayDream에서 연결 해제", attempt);
            }
            ["stop", key] if !rec.team.open.is_empty() && rec.team.open == *key => {
                self.interrupt_team();
            }
            ["pause"] if !self.team_paused() => {
                self.record.team.paused = true;
                self.auto_step = None;
                self.interrupt_team();
                self.record.team.log(
                    "pause",
                    "PC",
                    "*",
                    "새 작업 배정 중지 · 실행 중인 도구는 별도 중지",
                    "",
                );
            }
            ["resume"] if self.team_paused() => {
                self.record.team.paused = false;
                self.record.team.log(
                    "resume",
                    "PC",
                    "*",
                    "수동 재개 · 자동 실행은 다시 선택하세요.",
                    "",
                );
            }
            _ if self.team_busy() || self.auto_step.is_some() || self.checking.is_some() => {
                return Err("TEAM_BUSY".into());
            }
            ["sheet", id, attempt, raw @ ..] if raw.len() <= 1 => {
                return rec.sheet(rec.member(id, attempt)?, raw.first().copied());
            }
            ["distribute", id, attempt, packet] => {
                self.distribute(rec.member(id, attempt)?, packet)?;
            }
            ["place", id, text, attempt, lease @ ..] if !self.team_paused() && lease.len() <= 1 => {
                let i = rec.member(id, attempt)?;
                let message = pending_input(text)?;
                self.guard_role_input(i, text)?;
                let exact = self.task(i).is_ok_and(|body| body == *text);
                let live = self.console(i)?;
                if lease.first().copied().unwrap_or_default() != live.lease {
                    return Err("STALE_ATTACHMENT".into());
                }
                if live.placed {
                    return Err("TTY_ALREADY_STAGED".into());
                }
                live.console.input(&message)?;
                live.placed = true;
                live.task_placed = exact;
                self.record.team.log(
                    "placed",
                    "PC",
                    id,
                    "작업 입력 배치 · 직접 Enter 대기",
                    attempt,
                );
            }
            ["consult", source, route, text, attempt] if !self.team_paused() => {
                return self.consult(source, route, text, attempt);
            }
            [
                kind @ ("assign" | "post" | "relay" | "clear"),
                src,
                dest,
                text,
                a,
                b,
                lease @ ..,
            ] if lease.is_empty() || (*kind == "relay" && lease.len() == 1) => {
                let (i, j) = (rec.member(src, a)?, rec.member(dest, b)?);
                if i == j || rec.isolated(i, j) {
                    return Err("TEAM_TARGET".into());
                }
                if *kind != "clear" {
                    self.guard_role_input(j, text)?;
                }
                if *kind == "relay" {
                    // Relay submits immediately. A role that consumed local
                    // material (including upstream results) must instead use
                    // a reviewed PC handoff, with a separate submit action.
                    if !rec.flow.nodes[j].local_agent() && rec.flow.has_resources() {
                        for (k, source) in rec.flow.nodes.iter().enumerate() {
                            if source.local_agent()
                                && (k == i || rec.flow.reachable(k, i))
                                && crate::flow::has_refs(&crate::expand::effective_settings(
                                    &rec.flow, k,
                                )?)
                            {
                                return Err("LOCAL_RELAY_REVIEW_REQUIRED".into());
                            }
                        }
                    }
                    if self.team_paused()
                        || rec.flow.scope == "read_only"
                        || !matches!(
                            rec.flow.nodes[j].field("provider"),
                            "codex" | "claude" | "ollama"
                        )
                    {
                        return Err("NO_CLI".into());
                    }
                    let text = safe(text, SHORT)?;
                    if text.contains(['\n', '\t']) || text.trim_start().starts_with(['/', '!', '@'])
                    {
                        return Err("PLAIN_MESSAGE_ONLY".into());
                    }
                    let live = self.console(j)?;
                    if lease.first().copied().unwrap_or_default() != live.lease {
                        return Err("STALE_ATTACHMENT".into());
                    }
                    if live.placed {
                        return Err("TTY_ALREADY_STAGED".into());
                    }
                    live.console.input(&format!("{text}\r"))?;
                    self.record.local_event(j, "relay", false);
                } else {
                    if !matches!(
                        rec.steps[j].state.as_str(),
                        "queued" | "ready" | "waiting" | "question" | "failed"
                    ) || self.active.contains_key(&j)
                    {
                        return Err("TARGET_BUSY".into());
                    }
                    let assignment = *kind == "assign";
                    if assignment
                        && (!rec.children(i).contains(&j)
                            || !matches!(
                                rec.steps[i].state.as_str(),
                                "ready" | "running" | "waiting"
                            ))
                    {
                        return Err("DIRECT_CHILD_ONLY".into());
                    }
                    let text = if *kind == "clear" {
                        ""
                    } else {
                        safe(text, SHORT)?
                    };
                    let briefs = &mut self.record.team.briefs;
                    briefs.retain(|x| {
                        !(x.source == i
                            && x.target == j
                            && (*kind == "clear" || x.assignment == assignment))
                    });
                    if *kind != "clear" {
                        if briefs.len() >= 128 {
                            return Err("TEAM_BRIEF_LIMIT".into());
                        }
                        briefs.push(Brief {
                            source: i,
                            target: j,
                            assignment,
                            text: text.into(),
                        });
                    }
                    self.quotes.remove(&j);
                }
                self.record.team.log(
                    kind,
                    src,
                    dest,
                    if *kind == "clear" {
                        "지시 해제"
                    } else {
                        text
                    },
                    a,
                );
            }
            _ => return Err("TEAM_COMMAND".into()),
        }
        self.save()?;
        Ok("OK".into())
    }
}
