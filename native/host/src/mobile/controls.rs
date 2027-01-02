//! Capability boundary between the phone and local engine. There is no
//! generic command passthrough, even when the PC grants 'full' controls.
use super::*;
use sha2::{Digest, Sha256};
use std::collections::VecDeque;

struct Ticket {
    key: String,
    digest: String,
    state: String,
    expires: Instant,
}
struct Memo {
    id: String,
    fingerprint: [u8; 32],
    result: Checked<Value>,
}
pub(super) struct Grant {
    pub(super) version: String,
    rejected: String,
    pub run: String,
    pub scope: String,
    pub(super) controllable: bool,
    epoch: String,
    ticket: Option<Ticket>,
    done: VecDeque<Memo>,
}
#[derive(Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Input {
    run: String,
    epoch: String,
    #[serde(default)]
    request: String,
    #[serde(default)]
    node: String,
    #[serde(default)]
    attempt: String,
    #[serde(default)]
    text: String,
    #[serde(default)]
    digest: String,
    #[serde(default)]
    ticket: String,
}
struct Snapshot<'a> {
    local_ready: bool,
    pc_approval: bool,
    state: &'a str,
    digest: &'a str,
    nodes: Vec<Value>,
    tokens: Option<(u64, u64)>,
    question: Option<(&'a str, &'a str, &'a str)>,
}
impl Snapshot<'_> {
    fn permits(&self, op: &str) -> bool {
        match op {
            "start-local" => self.state == "ready" && self.local_ready,
            "cancel" => matches!(
                self.state,
                "ready" | "running" | "question" | "waiting" | "failed" | "review"
            ),
            "restage" => matches!(
                self.state,
                "cancelled" | "applied" | "restored" | "undone" | "completed"
            ),
            _ => false,
        }
    }
}
fn sensitive(s: &str) -> bool {
    dd_pty::looks_secret(s) || s.to_ascii_lowercase().contains("authorization:")
}
fn snapshot(raw: &str) -> Checked<Snapshot<'_>> {
    let mut lines = raw.lines();
    let mut head = lines.next().ok_or(STALE)?.split('\t');
    let state = head.next().filter(|s| valid(s)).ok_or(STALE)?;
    let digest = head.next().ok_or(STALE)?;
    let message = head.next().unwrap_or("");
    let mut pc_approval = false;
    let mut tokens = None;
    for flag in head {
        if flag == "pc-approval" {
            pc_approval = true;
        }
        if let Some((i, o)) = flag.strip_prefix("tokens=").and_then(|v| v.split_once(',')) {
            tokens = i.parse::<u64>().ok().zip(o.parse().ok());
        }
    }
    let mut nodes = vec![];
    let mut question = None;
    let mut local = true;
    let mut ready = None;
    let mut first_question = true;
    for line in lines {
        let mut fields = line.split('\t');
        let id = fields.next().filter(|s| crate::valid_id(s)).ok_or(STALE)?;
        let phase = fields.next().filter(|s| valid(s)).ok_or(STALE)?;
        let provider = fields.next().ok_or(STALE)?;
        let label = fields.next().ok_or(STALE)?;
        let kind = fields.next().ok_or(STALE)?;
        let parents = fields
            .nth(2)
            .ok_or(STALE)?
            .split(',')
            .filter(|p| crate::valid_id(p) && !sensitive(p))
            .collect::<Vec<_>>();
        let attempt = fields.next().ok_or(STALE)?;
        let model = fields
            .next()
            .filter(|p| {
                p.len() <= 96
                    && !sensitive(p)
                    && p.bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-:".contains(&b))
            })
            .unwrap_or("");
        if sensitive(id) || sensitive(provider) {
            return Err((403, "PC_REQUIRED"));
        }
        let agent = matches!(
            kind,
            "Agent" | "agent" | "plan" | "code" | "test" | "review"
        );
        if phase == "ready" && ready.is_none() {
            ready = Some(agent)
        }
        if agent && !matches!(provider, "ollama" | "lmstudio") {
            local = false
        }
        if state == "question" && phase == "question" && first_question {
            first_question = false;
            if valid(attempt)
                && (matches!(provider, "ollama" | "lmstudio")
                    || (kind == "human" && provider.is_empty()))
            {
                question = Some((id, attempt, message));
            }
        }
        let title = if sensitive(label) { id } else { label };
        nodes.push(json!({"id":id,"state":phase,"provider":provider,"label":title,"role":kind,"parents":parents,"model":model,
            "branch":agent || kind=="check"}));
    }
    if !local || sensitive(message) {
        question = None
    }
    Ok(Snapshot {
        local_ready: local && ready == Some(true),
        pc_approval,
        state,
        digest,
        nodes,
        tokens,
        question,
    })
}
impl Grant {
    pub fn new(run: &str, scope: &str) -> Result<Self, String> {
        if !matches!(
            scope,
            "view"
                | "answer"
                | "review"
                | "approve"
                | "undo"
                | "full"
                | "control"
                | "workflow"
                | "decide"
        ) {
            return Err("INVALID_MOBILE_SCOPE".into());
        }
        Ok(Self {
            run: run.into(),
            scope: scope.into(),
            controllable: false,
            version: String::new(),
            rejected: String::new(),
            epoch: secret().map_err(|e| e.1)?,
            ticket: None,
            done: VecDeque::new(),
        })
    }
    pub(super) fn invalidate(&mut self) -> bool {
        let Ok(key) = secret() else {
            return false;
        };
        self.epoch = key;
        self.ticket = None;
        self.done.clear();
        true
    }
    fn allowed(&self, op: &str) -> bool {
        if matches!(op, "branch" | "new" | "plan") {
            return self.scope == "workflow" && self.controllable && !self.version.is_empty();
        }
        if matches!(op, "reject" | "withdraw" | "annotate") {
            return self.scope == "decide";
        }
        if matches!(op, "start-local" | "cancel" | "restage") {
            return self.controllable && matches!(self.scope.as_str(), "control" | "full");
        }
        self.scope == "full"
            || (self.scope == "control" && op == "answer")
            || self.scope == op
            || (op == "review" && matches!(self.scope.as_str(), "approve" | "undo" | "decide"))
    }
    pub fn state(
        &mut self,
        mut call: impl FnMut(&str, &[&str]) -> Result<String, String>,
    ) -> Checked<Value> {
        let raw = call("status", &[&self.run]).map_err(|_| STALE)?;
        let s = snapshot(&raw)?;
        if self.ticket.as_ref().is_some_and(|t| {
            t.state != s.state || t.digest != s.digest || t.expires <= Instant::now()
        }) {
            self.ticket = None
        }
        let question = s
            .question
            .filter(|_| self.allowed("answer"))
            .map(|(id, attempt, text)| json!({"node":id,"attempt":attempt,"text":text}));
        Ok(json!({"run":self.run,"scope":self.scope,"epoch":self.epoch,
            "version":self.version,"canCreate":self.allowed("new"),
            "canWithdraw":self.allowed("withdraw")&&s.state=="reject_pending"&&s.digest==self.rejected,
            "state":s.state,"question":question,"nodes":s.nodes,"tokens":s.tokens,
            "canStart":self.allowed("start-local") && s.permits("start-local"),
            "canCancel":self.allowed("cancel") && s.permits("cancel"),
            "canRestage":self.allowed("restage") && s.permits("restage"),
            "canReview":self.allowed("review")&&matches!(s.state,"review"|"applied")}))
    }

    pub fn action(
        &mut self,
        path: &str,
        body: &[u8],
        mut call: impl FnMut(&str, &[&str]) -> Result<String, String>,
    ) -> Checked<Value> {
        let a: Input = serde_json::from_slice(body).map_err(|_| BAD)?;
        if self.run != a.run || !matches(&self.epoch, &a.epoch) {
            return Err(STALE);
        }
        let op = match path {
            "/api/mobile/start" => "start-local",
            "/api/mobile/cancel" => "cancel",
            "/api/mobile/restage" => "restage",
            "/api/mobile/diff" => "review",
            "/api/mobile/answer" => "answer",
            "/api/mobile/apply" => "approve",
            "/api/mobile/undo" => "undo",
            "/api/mobile/new" => "new",
            "/api/mobile/branch-plan" => "plan",
            "/api/mobile/branch" => "branch",
            "/api/mobile/reject" => "reject",
            "/api/mobile/withdraw" => "withdraw",
            "/api/mobile/annotate" => "annotate",
            _ => return Err(DENY),
        };
        if !self.allowed(op) {
            return Err(DENY);
        }
        if op == "plan" {
            if !crate::valid_id(&a.node) || self.version != a.digest {
                return Err(BAD);
            }
            return serde_json::from_str(
                &call("mobile-plan", &[&self.run, &self.version, &a.node]).map_err(|_| STALE)?,
            )
            .map_err(|_| STALE);
        }
        if op == "review" {
            let raw = call("status", &[&self.run]).map_err(|_| STALE)?;
            let s = snapshot(&raw)?;
            if !matches!(s.state, "review" | "applied") {
                return Err(STALE);
            }
            let changes = call("diff", &[&self.run]).map_err(|_| STALE)?;
            let (digest, diff) = changes.split_once('\n').ok_or(STALE)?;
            if digest.len() != 64
                || !digest.bytes().all(|b| b.is_ascii_hexdigit())
                || s.digest != digest
                || diff.is_empty()
            {
                return Err(STALE);
            }
            if sensitive(diff) {
                return Err((403, "PC_REQUIRED"));
            }
            let key = secret()?;
            let result = json!({"state":s.state,"digest":digest,"diff":diff,"ticket":key,
                "canDecide":self.allowed("reject") && s.state=="review" && !s.pc_approval,
                "canApply":s.state=="review"&&!s.pc_approval&&self.allowed("approve"),
                "pcApproval":s.state=="review"&&s.pc_approval,
                "canUndo":s.state=="applied"&&self.allowed("undo")});
            self.ticket = Some(Ticket {
                key,
                digest: digest.into(),
                state: s.state.into(),
                expires: Instant::now() + REVIEW_TICKET,
            });
            return Ok(result);
        }
        if a.request.len() < 16 || !valid(&a.request) {
            return Err(BAD);
        }
        let fingerprint = Sha256::new()
            .chain_update(path)
            .chain_update([0])
            .chain_update(body)
            .finalize()
            .into();
        if let Some(old) = self.done.iter().find(|m| m.id == a.request) {
            return if old.fingerprint == fingerprint {
                old.result.clone()
            } else {
                Err(STALE)
            };
        }
        let result = self.write(op, &a, &mut call);
        if self.done.len() == 64 {
            self.done.pop_front();
        }
        self.done.push_back(Memo {
            id: a.request,
            fingerprint,
            result: result.clone(),
        });
        result
    }
    fn write(
        &mut self,
        op: &str,
        a: &Input,
        call: &mut impl FnMut(&str, &[&str]) -> Result<String, String>,
    ) -> Checked<Value> {
        let raw = call("status", &[&self.run]).map_err(|_| STALE)?;
        let s = snapshot(&raw)?;
        match op {
            "new" | "branch" => {
                if a.digest != self.version
                    || (op == "branch"
                        && (!crate::valid_id(&a.node)
                            || a.ticket.len() != 64
                            || !a.ticket.bytes().all(|c| c.is_ascii_hexdigit())))
                {
                    return Err(STALE);
                }
                self.epoch = secret()?;
                let id = if op == "new" {
                    call("mobile-new", &[&self.run, &self.version])
                } else {
                    call(
                        "mobile-branch",
                        &[&self.run, &self.version, &a.node, &a.ticket],
                    )
                }
                .map_err(|_| STALE)?;
                if !valid(&id) {
                    return Err(STALE);
                }
                return Ok(json!({"done":true,"child":id,"request":a.request}));
            }
            "reject" | "annotate" => {
                let t = self.ticket.take().ok_or(STALE)?;
                if s.pc_approval
                    || s.state != "review"
                    || t.state != s.state
                    || t.digest != s.digest
                    || t.digest != a.digest
                    || !matches(&t.key, &a.ticket)
                    || t.expires <= Instant::now()
                {
                    return Err(STALE);
                }
                if op == "reject" {
                    let raw = call("reject", &[&self.run, &a.digest]).map_err(|_| STALE)?;
                    self.rejected =
                        serde_json::from_str::<Value>(&raw).map_err(|_| STALE)?["digest"]
                            .as_str()
                            .ok_or(STALE)?
                            .into();
                } else {
                    if a.text.is_empty()
                        || a.text.len() > 1500
                        || sensitive(&a.text)
                        || a.node.len() > 512
                    {
                        return Err(BAD);
                    }
                    call(
                        "mobile-note",
                        &[&self.run, &a.digest, &a.node, &a.attempt, &a.text],
                    )
                    .map_err(|_| STALE)?;
                }
            }
            "withdraw" => {
                if self.rejected.is_empty()
                    || s.state != "reject_pending"
                    || s.digest != self.rejected
                {
                    return Err(STALE);
                }
                call("withdraw", &[&self.run, &self.rejected]).map_err(|_| STALE)?;
                self.rejected.clear();
            }
            "start-local" | "cancel" | "restage" => {
                if !s.permits(op) {
                    return Err(STALE);
                }
                self.epoch = secret()?;
                self.ticket = None;
                let result = call(op, &[&self.run]).map_err(|_| STALE)?;
                if op == "restage" {
                    if !valid(&result) {
                        return Err(STALE);
                    }
                    self.run = result;
                    // The previous approval or Undo grant never follows a copy.
                    self.scope = "control".into();
                    self.done.clear();
                }
            }
            "answer" => {
                if a.text.trim().is_empty()
                    || a.text.len() > 4096
                    || sensitive(&a.text)
                    || a.text.chars().any(|c| c.is_control() && c != '\n')
                {
                    return Err(BAD);
                }
                let (node, attempt, _) = s.question.ok_or(DENY)?;
                if node != a.node || attempt != a.attempt {
                    return Err(STALE);
                }
                call("answer", &[&self.run, node, &a.text, attempt]).map_err(|_| STALE)?;
            }
            "approve" | "undo" => {
                if op == "approve" && s.pc_approval {
                    return Err((403, "PC_REQUIRED"));
                }
                let (name, expected) = if op == "approve" {
                    ("apply", "review")
                } else {
                    ("undo", "applied")
                };
                let t = self.ticket.take().ok_or(STALE)?;
                if t.expires <= Instant::now()
                    || !matches(&t.key, &a.ticket)
                    || s.state != expected
                    || t.state != s.state
                    || t.digest != a.digest
                    || s.digest != a.digest
                {
                    return Err(STALE);
                }
                let changes = call("diff", &[&self.run]).map_err(|_| STALE)?;
                if changes.split_once('\n').map(|d| d.0) != Some(&a.digest) {
                    return Err(STALE);
                }
                call(name, &[&self.run, &a.digest]).map_err(|_| STALE)?;
            }
            _ => return Err(DENY),
        }
        Ok(json!({"done":true,"request":a.request}))
    }
}
