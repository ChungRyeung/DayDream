//! A durable DAG and ephemeral terminals. Workers cannot mutate a graph.
//! Only the owning loop advances it or authorizes writes to the project.
use crate::{
    Result, epoch,
    flow::Flow,
    jobs::{self, Job},
    nonce, one, read_json, save,
};
use dd_effects::transaction::Workspace;
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::{Path, PathBuf},
    time::Instant,
};
mod actions;
mod advice;
mod candidates;
mod cost;
mod decision;
mod dependencies;
use candidates::Candidate;
mod draft;
mod handoff;
mod local_tools;
mod policy;
pub(crate) mod red_green;
mod replay;
mod review;
mod routes;
mod routing;
mod sequence;
mod targets;
pub(super) use targets::check_post_targets;
mod team;
#[cfg(test)]
mod tests;
use routing::{DraftWrite, Event, Repair};

#[derive(Serialize, Deserialize)]
struct Step {
    #[serde(default)]
    asked_at: u64,
    #[serde(default, skip_serializing_if = "local_tools::State::blank")]
    tools: local_tools::State,
    state: String,
    attempt: String,
    note: String,
    question: String,
    answer: String,
    input: u64,
    output: u64,
    cols: u16,
    rows: u16,
    #[serde(default)]
    log: String,
    #[serde(default)]
    turn: u32,
}
impl Step {
    fn new() -> Result<Self> {
        Ok(Self {
            asked_at: 0,
            tools: Default::default(),
            state: "queued".into(),
            attempt: nonce()?,
            note: String::new(),
            question: String::new(),
            answer: String::new(),
            input: 0,
            output: 0,
            cols: 100,
            rows: 30,
            log: String::new(),
            turn: 0,
        })
    }
    fn set(&mut self, s: &str) {
        self.state = s.into()
    }
    fn reset(&mut self) -> Result<()> {
        self.tools.invalidate();
        self.attempt = nonce()?;
        self.question.clear();
        self.set("ready");
        Ok(())
    }
    fn ready(&self) -> bool {
        matches!(self.state.as_str(), "ready" | "waiting")
    }
}
#[derive(Serialize, Deserialize)]
struct Record {
    #[serde(default)]
    advice_calls: usize,
    #[serde(default)]
    transfer_revision: u64,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    transfers: Vec<handoff::Delivery>,
    #[serde(default)]
    decision: decision::Decision,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    target_receipt: Option<targets::Receipt>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    project_policy: Option<crate::project_policy::Pin>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ledger: Option<cost::Ledger>,
    #[serde(default)]
    team: team::Book,
    #[serde(default)]
    usage: Vec<crate::usage::Sample>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    cli_attempts: Vec<crate::usage::Sample>,
    #[serde(default)]
    events: Vec<Event>,
    #[serde(default)]
    retries: u32,
    #[serde(default)]
    repair: Option<Repair>,
    #[serde(default)]
    writes: Vec<DraftWrite>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    moves: Vec<(usize, String, String)>,
    #[serde(default)]
    groups: Vec<Candidate>,
    flow: Flow,
    steps: Vec<Step>,
    state: String,
    digest: String,
    #[serde(default)]
    checked: String,
    created: u64,
    calls: usize,
    #[serde(default)]
    bot: String,
}
struct Live {
    lease: String,
    parked: Option<Instant>,
    attempt: String,
    task_placed: bool,
    console: dd_pty::Terminal,
    screen: dd_terminal::Terminal,
    placed: bool,
}
enum Activity {
    Opening(team::Opening),
    Pty(Box<Live>),
    Worker(Job),
}
struct Active {
    kind: Activity,
    start: Instant,
    cancel: bool,
}
struct Quote {
    id: String,
    attempt: String,
    created: Instant,
    preview: String,
}
pub struct Run {
    advisor: advice::State,
    excerpts: HashMap<usize, handoff::Ticket>,
    target_rx: Option<std::sync::mpsc::Receiver<targets::Receipt>>,
    bookmarks: HashMap<usize, team::Bookmark>,
    dialogue: Option<team::Dialogue>,
    group_work: Vec<Workspace>,
    group_check: Option<usize>,
    checking: Option<String>,
    auto_step: Option<(usize, String)>,
    armed_routes: Vec<(usize, String)>,
    quotes: HashMap<usize, Quote>,
    pub(crate) reservations: HashMap<usize, crate::budget::Reservation>,
    dir: PathBuf,
    workspace: Workspace,
    record: Record,
    active: HashMap<usize, Active>,
    screens: HashMap<usize, String>,
}
impl Run {
    pub fn flow(&self) -> &Flow {
        &self.record.flow
    }
    pub fn folder(&self) -> &Path {
        &self.dir
    }
    pub fn workspace(&self) -> &Workspace {
        &self.workspace
    }
    pub fn attempt(&self, id: &str) -> Result<&str> {
        Ok(&self.record.steps[self.record.flow.idx(id)?].attempt)
    }
    pub fn checked(&self) -> &str {
        &self.record.checked
    }
    pub fn step_state(&self, id: &str) -> Result<&str> {
        Ok(&self.record.steps[self.record.flow.idx(id)?].state)
    }
    pub fn key(&self) -> &str {
        &self.record.digest
    }
    pub fn create(dir: PathBuf, flow: Flow, bot: String) -> Result<Self> {
        flow.validate()?;
        if !bot.is_empty() && flow.pc_output_or_tools() {
            return Err("PC_ONLY".into());
        }
        let (root, files) = flow.files()?;
        let project_policy = crate::project_policy::bind(dir.parent().ok_or("PROFILE_IO")?, &flow)?;
        fs::create_dir(&dir).map_err(|_| "RUN_CREATE")?;
        let workspace = Workspace::create(&root, &dir, &files)?;
        if let Some(targets) = flow
            .nodes
            .iter()
            .find(|n| n.kind == "Workspace")
            .and_then(|n| n.config["moveTargets"].as_array())
        {
            let base = workspace.baseline_images()?;
            if targets.iter().any(|p| {
                !base
                    .iter()
                    .any(|(s, v)| p.as_str() == Some(s.as_str()) && v.is_none())
            }) {
                return Err("DESTINATION_EXISTS".into());
            }
        }
        red_green::validate_new(&flow, &workspace)?;
        let groups = flow.groups()?;
        let group_work = candidates::open(&dir, &workspace, &flow, &groups, true)?;
        if crate::project_policy::workspace_mode(
            dir.parent().ok_or("PROFILE_IO")?,
            root.to_str().ok_or("INVALID_PATH")?,
        )?
        .as_deref()
            == Some("private")
        {
            for ws in std::iter::once(&workspace).chain(&group_work) {
                crate::project::private_git(ws)?;
            }
        }
        let mut steps = vec![];
        for n in &flow.nodes {
            let mut s = Step::new()?;
            if matches!(n.role(), "input" | "workspace") {
                s.set("done")
            }
            steps.push(s)
        }
        let record = Record {
            advice_calls: 0,
            transfer_revision: 0,
            transfers: Vec::new(),
            decision: Default::default(),
            target_receipt: None,
            project_policy,
            ledger: None,
            team: Default::default(),
            groups,
            usage: vec![],
            cli_attempts: vec![],
            events: vec![],
            retries: 0,
            repair: None,
            writes: vec![],
            moves: vec![],
            flow,
            steps,
            state: "running".into(),
            digest: String::new(),
            checked: String::new(),
            created: epoch(),
            calls: 0,
            bot,
        };
        let mut r = Self {
            excerpts: HashMap::new(),
            target_rx: None,
            bookmarks: HashMap::new(),
            dialogue: None,
            advisor: Default::default(),
            group_work,
            group_check: None,
            checking: None,
            auto_step: None,
            armed_routes: vec![],
            dir,
            workspace,
            record,
            active: HashMap::new(),
            screens: HashMap::new(),
            quotes: HashMap::new(),
            reservations: HashMap::new(),
        };
        r.advance()?;
        r.save()?;
        Ok(r)
    }
    pub fn load(dir: PathBuf) -> Result<Self> {
        let mut record: Record = read_json(&dir.join("run.json"))?;
        record.flow.validate()?;
        let workspace = Workspace::load(&dir)?;
        let group_work = candidates::open(&dir, &workspace, &record.flow, &record.groups, false)?;
        if record.steps.len() != record.flow.nodes.len()
            || !record.team.valid(record.steps.len())
            || workspace.root() != record.flow.files()?.0
        {
            return Err("RUN_DAMAGED".into());
        }
        let mut lost = false;
        for s in &mut record.steps {
            if s.state == "running" {
                lost = true;
                s.reset()?;
                s.set("failed");
                s.log = "INTERRUPTED".into()
            }
        }
        let interrupted = record.team.recover_dialogue() | record.recover_cost()?;
        let mut r = Self {
            excerpts: HashMap::new(),
            target_rx: None,
            bookmarks: HashMap::new(),
            dialogue: None,
            advisor: Default::default(),
            group_work,
            group_check: None,
            checking: None,
            auto_step: None,
            armed_routes: vec![],
            dir,
            workspace,
            record,
            active: HashMap::new(),
            screens: HashMap::new(),
            quotes: HashMap::new(),
            reservations: HashMap::new(),
        };
        r.advance()?;
        if interrupted || lost {
            r.save()?;
        }
        Ok(r)
    }
    fn save(&self) -> Result<()> {
        save(&self.dir.join("run.json"), &self.record)
    }
    pub(super) fn terminal_pids(&self) -> impl Iterator<Item = u32> + '_ {
        self.active.values().filter_map(|a| match &a.kind {
            Activity::Pty(live) => Some(live.console.pid()),
            _ => None,
        })
    }
    pub fn count(&self) -> usize {
        self.active.len() + usize::from(self.dialogue.is_some()) + usize::from(self.advisor.busy())
    }
    pub fn created(&self) -> u64 {
        self.record.created
    }
    pub(crate) fn revision(&self) -> u64 {
        self.record.revision()
    }
    pub(crate) fn live_revision(&self) -> u64 {
        self.revision().saturating_add(self.record.team.revision)
    }
    pub(crate) fn can_control_team(&self) -> bool {
        self.bot().is_empty()
            && self.workspace.state() == "draft"
            && !matches!(self.state(), "cancelled" | "completed" | "review")
            && self.record.repair.is_none()
    }
    pub fn shareable(&self) -> bool {
        !self.record.flow.local_only
            && !self.record.flow.pc_output_or_tools()
            && !self.record.flow.has_resources()
            && self.armed_routes.is_empty()
            && self.record.bot.is_empty()
            && !self.record.flow.paid()
            && self.policy_guard().is_ok()
    }
    pub fn line(&self, id: &str) -> String {
        format!(
            "{id}\t{}\t{}",
            self.record.state,
            one(&self.record.flow.name)
        )
    }
    pub(crate) fn interruptions<'a>(&'a self, id: &'a str) -> impl Iterator<Item = String> + 'a {
        let completed = self
            .record
            .steps
            .iter()
            .filter(|s| s.state == "done")
            .count();
        let total = self.record.steps.len();
        self.record
            .steps
            .iter()
            .enumerate()
            .filter(move |(_, s)| {
                self.workspace.state() == "draft"
                    && self.record.state != "cancelled"
                    && s.state == "failed"
                    && s.log == "INTERRUPTED"
            })
            .map(move |(i, s)| {
                let n = &self.record.flow.nodes[i];
                let time = chrono::DateTime::from_timestamp(self.record.created as i64, 0)
                    .map(|date| {
                        date.with_timezone(&chrono::Local)
                            .format("%m/%d %H:%M")
                            .to_string()
                    })
                    .unwrap_or_default();
                format!(
                    "{id}/{}/{}\t{time} · {} · {} · {} · 완료 {completed}/{total} · {}",
                    n.id,
                    s.attempt,
                    one(&self.record.flow.name),
                    one(&n.label()),
                    one(n.field("provider")),
                    id.chars().take(8).collect::<String>()
                )
            })
    }
    pub fn samples(&self) -> &[crate::usage::Sample] {
        &self.record.usage
    }
    pub(crate) fn cli_attempts(&self) -> &[crate::usage::Sample] {
        &self.record.cli_attempts
    }
    pub(crate) fn cli_history(&self, id: &str, attempt: &str) -> String {
        let entries = self
            .record
            .history()
            .lines()
            .filter(|line| {
                let fields = line.split('\t').collect::<Vec<_>>();
                fields.get(2) == Some(&id) && fields.get(4) == Some(&attempt)
            })
            .map(str::to_owned)
            .collect::<Vec<_>>();
        format!(
            "\n\nCLI · 기록된 상태 전환만 표시합니다. 직접 입력·터미널 원문은 저장하지 않습니다.\n{}",
            entries.join("\n")
        )
    }
    pub fn usage(&self) -> Vec<(String, String, u64, u64)> {
        self.record
            .flow
            .nodes
            .iter()
            .zip(&self.record.steps)
            .filter(|(n, s)| n.kind == "Agent" && (s.input > 0 || s.output > 0))
            .map(|(n, s)| {
                (
                    n.field("provider").into(),
                    n.field("model").into(),
                    s.input,
                    s.output,
                )
            })
            .collect()
    }
    pub fn state(&self) -> &str {
        &self.record.state
    }
    pub fn bot(&self) -> &str {
        &self.record.bot
    }
    fn advance(&mut self) -> Result<()> {
        let rec = &mut self.record;
        if self.workspace.state() != "draft" {
            if let Some(key) = self.workspace.pending_undo_digest()? {
                rec.digest = key
            }
            rec.state = self.workspace.state().into();
            if matches!(self.workspace.state(), "applied" | "undone") {
                for s in &mut rec.steps {
                    if s.state != "skipped" {
                        s.set("done")
                    }
                }
            }
            rec.capture();
            return Ok(());
        }
        if matches!(
            rec.state.as_str(),
            "cancelled" | "reject_pending" | "rejected"
        ) {
            rec.capture();
            return Ok(());
        }
        rec.route()?;
        rec.capture();
        if rec.steps.iter().any(|s| s.state == "review") && rec.digest.is_empty() {
            if rec.checked.is_empty() {
                return Err("CHECK_REQUIRED".into());
            }
            rec.require_targets(&rec.checked)?;
            rec.issue()?;
            if let Some(i) = rec.flow.nodes.iter().position(|n| n.kind == "Approval") {
                rec.dispatch(i, "review", None);
            }
        }
        rec.state = [
            "question", "failed", "review", "running", "waiting", "ready",
        ]
        .iter()
        .find(|&&state| rec.steps.iter().any(|s| s.state == state))
        .copied()
        .unwrap_or(
            if rec
                .steps
                .iter()
                .all(|s| matches!(s.state.as_str(), "done" | "skipped"))
            {
                "completed"
            } else {
                "queued"
            },
        )
        .into();
        Ok(())
    }
    fn status(&self, ports: bool) -> String {
        let rec = &self.record;
        let msg = rec
            .steps
            .iter()
            .find(|s| s.state == "question")
            .map(|s| s.question.as_str())
            .or_else(|| {
                rec.steps
                    .iter()
                    .find(|s| s.state == "failed")
                    .map(|s| s.log.lines().next().unwrap_or("FAILED"))
            })
            .unwrap_or("");
        let mut out = format!(
            "{}\t{}\t{}\t{}\t{}\t{}",
            rec.state,
            rec.digest,
            one(msg),
            u8::from(rec.flow.local_only),
            u8::from(!rec.groups.is_empty()),
            rec.team.revision
        );
        if !rec.flow.cost_plan.is_null() {
            out.push('\t');
            out.push_str(&rec.cost_status());
        }
        if ports {
            if rec.flow.cost_plan.is_null() {
                out.push('\t');
            }
            out.push('\t');
            out.push_str(&rec.transfer_edges());
            out.push_str(&format!("\t{}", rec.transfer_revision));
        }
        for (i, (n, s)) in rec.flow.nodes.iter().zip(&rec.steps).enumerate() {
            let parents = rec
                .flow
                .parents(&n.id)
                .iter()
                .map(|&x| rec.flow.nodes[x].id.as_str())
                .collect::<Vec<_>>()
                .join(",");
            let mode = match self.active.get(&i).map(|a| &a.kind) {
                Some(Activity::Pty(_)) => "pty",
                Some(Activity::Opening(_) | Activity::Worker(_)) => "job",
                _ => "",
            };
            out.push_str(&format!(
                "\n{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                n.id,
                s.state,
                one(n.field("provider")),
                n.label(),
                n.role(),
                n.x,
                n.y,
                parents,
                s.attempt,
                one(n.field("model")),
                s.cols,
                s.rows,
                mode
            ));
            if ports
                && let Some(Active {
                    kind: Activity::Pty(p),
                    ..
                }) = self.active.get(&i)
                && !p.lease.is_empty()
            {
                let left = p.parked.map(crate::console::remaining).unwrap_or_default();
                out.push_str(&format!("\tlease={}:{left}", p.lease));
            }
            if ports && n.role() == "review" && n.config["required"] == false {
                out.push_str("\tadvisory");
            }
            if ports
                && n.kind == "Human"
                && matches!(n.field("advisor"), "antigravity" | "gemini" | "panel")
            {
                out.push_str(&format!("\tadvisor={}", n.field("advisor")));
            }
            if ports && n.kind == "Agent" {
                if let Some(limit) = n.config["localSteps"].as_u64() {
                    out.push_str(&format!("\ttools={limit}"));
                }
                let route = match n.field("executionMode") {
                    "" if n.local_agent() && !n.allows_mode("interactive") => "local",
                    "" if !n.allows_mode("interactive")
                        && !crate::direct::supported(n.field("provider")) =>
                    {
                        "manual"
                    }
                    "auto" if !self.armed_routes.iter().any(|(j, _)| *j == i) => "local",
                    mode => mode,
                };
                if !route.is_empty() {
                    out.push_str(&format!("\troute={route}"));
                }
            }
        }
        out
    }
    fn stop(&mut self, i: usize) {
        self.armed_routes.clear();
        self.auto_step = None;
        if self.record.flow.nodes[i].kind == "Check" {
            self.checking = None;
            self.target_rx = None;
            self.group_check = None;
        }
        if let Some(a) = self.active.get_mut(&i) {
            a.cancel = true;
            match &mut a.kind {
                Activity::Pty(p) => {
                    p.console.cancel();
                    self.active.remove(&i);
                }
                Activity::Opening(_) => {}
                Activity::Worker(j) => j.stop(),
            }
        }
    }
    fn finish(&mut self, i: usize, text: String) -> Result<()> {
        self.record.require_assignments(i)?;
        self.bookmarks.remove(&i);
        self.record.capture_result(i, &text);
        if self.record.flow.nodes[i].kind == "Check" {
            if self.record.flow.nodes[i].config["redGreen"] == true && self.checking.is_none() {
                return Err("RED_GREEN_PROOF_REQUIRED".into());
            }
            let hash = self.workspace.preview()?.0;
            if self.checking.take().is_some_and(|h| h != hash) {
                return Err("CHECK_INPUT_CHANGED".into());
            }
            self.record.require_targets(&hash)?;
            self.record.checked = hash;
        }
        let s = &mut self.record.steps[i];
        s.note = text;
        s.turn = s.turn.saturating_add(1);
        if crate::expand::repeat(&self.record.flow.nodes[i], s.turn, &s.note)? {
            s.reset()?;
            s.log.clear();
            self.screens.remove(&i);
            self.quotes.remove(&i);
        } else {
            s.set("done");
        }
        self.advance()
    }
    pub fn tick(&mut self, root: &Path) -> Result<()> {
        self.finish_rejection()?;
        self.poll_dialogue()?;
        self.poll_advice()?;
        let mut dirty = false;
        for i in self.active.keys().copied().collect::<Vec<_>>() {
            let a = self.active.get_mut(&i).ok_or("NOT_ACTIVE")?;
            let timeout = a.start.elapsed().as_secs() >= self.record.flow.timeout_sec;
            let result = match &mut a.kind {
                Activity::Opening(rx) => match rx.try_recv() {
                    Ok(Ok((console, bookmark))) if !a.cancel && !timeout => {
                        let s = &self.record.steps[i];
                        let tag = if let Some(b) = bookmark {
                            if self.bookmarks.insert(i, b).is_some() {
                                "resumed"
                            } else {
                                "remembered"
                            }
                        } else {
                            "connected"
                        };
                        self.record.team.log(
                            tag,
                            "PC",
                            &self.record.flow.nodes[i].id,
                            "참여 CLI 연결 · 자동 입력 없음",
                            &s.attempt,
                        );
                        dirty = true;
                        a.kind = Activity::Pty(Box::new(Live {
                            lease: String::new(),
                            parked: None,
                            attempt: s.attempt.clone(),
                            task_placed: false,
                            console,
                            placed: false,
                            screen: dd_terminal::Terminal::new(s.cols, s.rows),
                        }));
                        continue;
                    }
                    Ok(Ok(_)) => Err("TIMEOUT".into()),
                    Ok(Err(e)) => Err(e),
                    Err(std::sync::mpsc::TryRecvError::Empty) if !timeout => continue,
                    Err(_) => Err("CLI_OPEN_FAILED".into()),
                },
                Activity::Pty(p) => {
                    if p.parked.is_some_and(|t| Instant::now() >= t) {
                        p.console.cancel();
                        Err("PARK_EXPIRED".into())
                    } else if timeout {
                        p.console.cancel();
                        Err("TIMEOUT".into())
                    } else {
                        match p.console.poll() {
                            Ok((text, exit)) => {
                                if !text.is_empty() {
                                    p.screen.feed(text.as_bytes());
                                    self.screens.insert(i, p.screen.lines().join("\n"));
                                }
                                match exit {
                                    Some(0) => Ok((String::new(), 0, 0)),
                                    Some(code) => Err(format!("CLI_EXIT {code}")),
                                    None => continue,
                                }
                            }
                            Err(e) => Err(e),
                        }
                    }
                }
                Activity::Worker(j) => {
                    if timeout {
                        j.stop()
                    }
                    let Some(result) = j.poll() else { continue };
                    if timeout {
                        Err("TIMEOUT".into())
                    } else {
                        result
                    }
                }
            };
            let cancelled = a.cancel;
            if self.record.steps[i].tools.running() {
                self.active.remove(&i);
                if !cancelled {
                    self.tool_finished(i, result)?;
                } else {
                    self.record.steps[i].tools.clear();
                }
                dirty = true;
                continue;
            }
            let worker = matches!(a.kind, Activity::Worker(_));
            let node = &self.record.flow.nodes[i];
            if let Activity::Pty(p) = &a.kind {
                let mut sample =
                    crate::usage::Sample::new(node, None, a.start.elapsed().as_millis() as u64);
                sample.cli(result.is_ok() || self.record.steps[i].state == "done");
                sample.remember(
                    &node.id,
                    &p.attempt,
                    self.record.steps.iter().map(|s| s.state.as_str()),
                    cancelled && self.record.steps[i].state != "done",
                );
                self.record.cli_attempts.push(sample);
                dirty = true;
            }
            if node.kind == "Agent" && matches!(a.kind, Activity::Worker(_)) {
                let counters = result
                    .as_ref()
                    .ok()
                    .map(|(_, input, output)| (*input, *output));
                let mut sample =
                    crate::usage::Sample::new(node, counters, a.start.elapsed().as_millis() as u64);
                let prior = self.record.usage.iter().rev().find(|s| s.belongs(&node.id));
                sample.continuation = self.record.steps[i].turn > 0;
                sample.retried = prior.is_some_and(|s| !sample.continuation || s.retried);
                if node.role() == "plan"
                    && self.record.flow.edges.iter().any(|edge| {
                        edge.from
                            .split_once('.')
                            .is_some_and(|(id, _)| id == node.id)
                            && edge.to.ends_with(".summary")
                    })
                {
                    sample.purpose = "synthesis".into();
                }
                sample.remember(
                    &node.id,
                    &self.record.steps[i].attempt,
                    self.record.steps.iter().map(|s| s.state.as_str()),
                    cancelled,
                );
                sample.estimate_nano = self.record.settle_cost(
                    i,
                    false,
                    counters,
                    result.as_ref().err().map(String::as_str),
                )?;
                // Unknown, interrupted or corrupt replies leave the durable hold
                // in place. Never repeat a paid request to recover its counts.
                if let Some(reservation) = self.reservations.remove(&i)
                    && let Some(tokens) = counters
                {
                    sample.estimate_nano = reservation.settle(tokens).ok().or(sample.estimate_nano);
                }
                self.record.usage.push(sample);
                dirty = true;
            }
            self.active.remove(&i);
            if cancelled {
                continue;
            }
            if worker && result.is_ok() {
                if self.record.flow.nodes[i].kind == "Check" {
                    let group = self.group_check.or_else(|| self.record.selected());
                    self.record.dispatch(i, "checked", group);
                } else {
                    self.record.dispatch(i, "request", None);
                    self.record.local_event(i, "reply", true);
                }
            }
            let result = self.collect_targets(i, result);
            let s = &mut self.record.steps[i];
            match result {
                Ok((text, input, output)) => {
                    s.input = s.input.saturating_add(input);
                    s.output = s.output.saturating_add(output);
                    s.log = if dd_pty::looks_secret(&text) {
                        "REDACTED_LOG".into()
                    } else {
                        text
                    };
                    if self.record.flow.nodes[i].kind == "Check" {
                        let result = if self.group_check.is_some() {
                            self.complete_candidate(i, true)
                        } else {
                            let summary = if self.record.flow.nodes[i].config["redGreen"] == true {
                                self.record.steps[i].log.clone()
                            } else {
                                "검사 통과".into()
                            };
                            self.finish(i, summary)
                        };
                        if let Err(e) = result {
                            let s = &mut self.record.steps[i];
                            s.log = e;
                            s.set("failed")
                        }
                    } else {
                        s.set("waiting");
                        if let Err(e) = self.generated(root, i) {
                            self.record.steps[i].log.push_str(&format!("\n{e}"));
                        }
                    }
                }
                Err(e) => {
                    self.auto_step = None;
                    self.checking = None;
                    s.log = if dd_pty::looks_secret(&e) {
                        "REDACTED_ERROR".into()
                    } else {
                        e
                    };
                    s.set("failed");
                    if self.group_check.is_some() && self.record.flow.nodes[i].kind == "Check" {
                        self.complete_candidate(i, false)?;
                    } else if self.record.flow.nodes[i].kind == "Check"
                        && s.log.starts_with("CHECK_FAILED ")
                    {
                        self.repair_failure(i)?;
                    }
                }
            }
            dirty = true;
        }
        if dirty {
            self.advance()?;
            self.save()?
        }
        Ok(())
    }
}
