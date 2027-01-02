//! Desktop controller for the authenticated native service. A service call
//! can only originate from an action of the currently displayed revision.
mod advice;
mod bots;
mod budget;
mod decision;
mod desk;
mod focus;
mod handoff;
mod local_tools;
mod mobile;
mod outbox;
mod pages;
mod replay;
mod review;
mod routes;
mod studio;
mod team;
#[cfg(test)]
mod tests;
mod turn;
#[path = "usage.rs"]
mod usage;
use super::{
    Screen, State,
    live::{INVALID, Reply, Snapshot, Step, valid_id},
    work,
};
use dd_client::call;
pub(super) use pages::phase;

const CLAUDE_PERMISSION: &str = "본인 계정과 이 환경에서 Claude Code를 실행할 권한이 있습니까? 제품 내 실행에 필요한 Anthropic 약관을 확인한 경우에만 시작하세요. 직접 입력한 내용이 전송될 수 있습니다.";
const REPORTS: [(&str, &str); 8] = [
    ("서비스 · 자원", "info"),
    ("기존 실행 기록", "history"),
    ("사용량", "usage"),
    ("승인 · 복구 기록", "receipts"),
    ("개인 봇", "bots"),
    ("자동화", "automation"),
    ("스킬 · 훅", "skills"),
    ("원격 장치", "devices"),
];

#[derive(Default, Clone, Copy, PartialEq)]
enum Tab {
    #[default]
    Runs,
    Studio,
    Focus,
    Outbox,
    Interrupted,
    Reports,
    Team,
    Desk,
    Projects,
    Review,
    Node,
    Task,
    Input,
    Finish,
    Tools,
    Check,
    Diff,
    Files,
    Edit,
    Propose,
    Prompt,
    Advice,
    Mobile,
    Pair,
    Share,
    Bots,
    Result,
    Quote,
    Cost,
    Budget,
    Control,
    Output,
    Replay,
    Handoff,
    LocalTools,
    Turn,
}

#[derive(Default)]
pub(super) struct Runner {
    advisor: advice::Panel,
    studio: studio::Panel,
    turn: turn::Panel,
    handoff: handoff::Panel,
    focus: focus::Focus,
    replay: replay::Panel,
    routes: Option<routes::Plan>,
    decision: decision::Panel,
    team: team::Panel,
    desk: desk::Desk,
    review: review::Review,
    pub snap: Snapshot,
    pub current: usize,
    tab: Tab,
    choices: Vec<(String, String)>,
    report: String,
    usage: usage::Dashboard,
    data: String,
    path: String,
    digest: String,
    buffer: Option<String>,
    bot_name: String,
    settings_panel: bots::Panel,
    ticket: String,
    budget: budget::Panel,
}
impl Runner {
    fn step(&self) -> Reply<&Step> {
        self.snap
            .steps
            .get(self.current)
            .ok_or_else(|| INVALID.into())
    }
    fn field<'a>(&self, args: &'a [String]) -> Reply<&'a str> {
        let field = args.first().ok_or(INVALID)?;
        if self.choices.iter().any(|(_, v)| v == field) {
            Ok(field)
        } else {
            Err(INVALID.into())
        }
    }
    fn view(&mut self, tab: Tab) {
        self.advisor = Default::default();
        self.studio.reset();
        self.turn = Default::default();
        self.handoff = Default::default();
        self.settings_panel = bots::Panel::default();
        self.data.clear();
        self.digest.clear();
        self.decision = Default::default();
        self.ticket.clear();
        self.choices.clear();
        self.buffer = None;
        self.tab = if tab == Tab::Node && self.independent() {
            Tab::Studio
        } else {
            tab
        };
    }
    pub fn active(&self) -> bool {
        if self.tab == Tab::Review
            && (self.review.is_retention() || self.review.is_file_operation())
        {
            return false;
        }
        !matches!(
            self.tab,
            Tab::Runs
                | Tab::Outbox
                | Tab::Output
                | Tab::Interrupted
                | Tab::Reports
                | Tab::Projects
                | Tab::Mobile
                | Tab::Pair
                | Tab::Share
                | Tab::Bots
        ) && !self.snap.run.is_empty()
    }
    pub(super) fn open(&mut self, run: &str) -> Reply<()> {
        let next = Snapshot::load(run)?;
        self.current = next.next(0);
        self.snap = next;
        self.view(Tab::Node);
        Ok(())
    }
    pub fn refresh(&mut self) -> Reply<bool> {
        let updated = Snapshot::load(&self.snap.run)?;
        if updated == self.snap {
            return Ok(false);
        }
        if self.snap.steps.len() != updated.steps.len()
            || self
                .snap
                .steps
                .iter()
                .zip(&updated.steps)
                .any(|(a, b)| a.id != b.id)
        {
            return Err("실행 그래프가 바뀌었습니다. 목록에서 다시 열어 주세요.".into());
        }
        let new_step = updated.steps.get(self.current).ok_or(INVALID)?;
        let old = self.step()?;
        let rebound = old.attempt != new_step.attempt
            || old.lease != new_step.lease
            || old.state != new_step.state
            || old.mode != new_step.mode
            || old.provider != new_step.provider
            || old.kind != new_step.kind;
        let changed = updated.state != self.snap.state || updated.digest != self.snap.digest;
        let team_changed = updated.team_revision != self.snap.team_revision;
        let traffic = updated.transfer_revision != self.snap.transfer_revision;
        let retention = old.held != new_step.held;
        let studio_update = self.tab == Tab::Studio
            && (retention
                || self.snap.steps.iter().zip(&updated.steps).any(|(a, b)| {
                    a.attempt != b.attempt
                        || a.state != b.state
                        || a.lease != b.lease
                        || a.mode != b.mode
                }));
        self.snap = updated;
        if self.tab == Tab::Advice && team_changed && !rebound && self.advisor.pending() {
            self.read_advice()?;
            return Ok(true);
        }
        if self.tab == Tab::Studio {
            return Ok(studio_update && self.studio.refresh(rebound));
        }
        if retention && self.tab == Tab::Node {
            return Ok(true);
        }
        if self.tab == Tab::Handoff && self.handoff.follow && traffic {
            self.read_transfers()?;
            return Ok(true);
        }
        if self.tab == Tab::Focus {
            return Ok(true);
        }
        if self.tab == Tab::Team && (changed || team_changed || rebound) && self.team.following() {
            self.read_team()?;
            return Ok(true);
        }
        // Output and progress updates of other nodes must not erase a manual
        // draft, interrupt an IME composition, or change an approval target.
        if rebound || changed && matches!(self.tab, Tab::Diff | Tab::Review) {
            self.view(Tab::Node);
            return Ok(true);
        }
        Ok(matches!(self.tab, Tab::Node | Tab::Tools | Tab::Control) && changed)
    }
    pub fn pick(&mut self, n: usize) -> bool {
        if !self.active() || n >= self.snap.steps.len() {
            return false;
        }
        self.current = n;
        if self.tab != Tab::Focus {
            self.view(Tab::Node);
        }
        true
    }
    fn runs(&mut self) -> Reply<()> {
        self.view(Tab::Runs);
        for row in call("list", &[])?.lines().take(500) {
            let mut parts = row.splitn(3, '\t');
            let id = parts.next().ok_or(INVALID)?;
            let phase = parts.next().ok_or(INVALID)?;
            let title = parts.next().unwrap_or("");
            if !valid_id(id) {
                return Err(INVALID.into());
            }
            self.choices.push((
                format!("{} · {} · {}", pages::phase(phase), title, id),
                id.to_string(),
            ));
        }
        Ok(())
    }
    fn reports(&mut self, key: &str) -> Reply<()> {
        if key == "usage" {
            return self.load_usage(self.usage.clone());
        }
        if !REPORTS.iter().any(|(_, op)| *op == key) {
            return Err(INVALID.into());
        }
        self.view(Tab::Reports);
        self.report = key.to_owned();
        self.choices = REPORTS
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect();
        self.data = displayable(call(key, &[])?)?;
        Ok(())
    }
    pub fn raw(&self) -> bool {
        (self.tab == Tab::Input || self.tab == Tab::Studio && self.studio.typing())
            && self.step().is_ok_and(Step::cli)
    }
    pub fn key(&self, line: &str, rev: u64, next: u64) -> Reply<()> {
        let parts = line.split('\t').collect::<Vec<_>>();
        let ["KEY", r, seq, value] = parts.as_slice() else {
            return Err(INVALID.into());
        };
        if !self.raw() || r.parse::<u64>() != Ok(rev) || seq.parse::<u64>() != Ok(next) {
            return Err("이전 입력은 전송하지 않았습니다. 터미널을 다시 선택하세요.".into());
        }
        let text = work::decode_string(value)
            .filter(|s| !s.is_empty() && s.encode_utf16().count() <= 8192)
            .ok_or(INVALID)?;
        self.step()?.call(&self.snap.run, "input", &[&text])?;
        Ok(())
    }
    fn idle_draft(&self) -> bool {
        matches!(
            self.snap.state.as_str(),
            "queued" | "ready" | "waiting" | "question" | "failed" | "review"
        ) && self
            .snap
            .steps
            .iter()
            .all(|s| s.mode.is_empty() && s.state != "running")
    }
    fn can_auto(&self) -> bool {
        self.idle_draft()
            && self.snap.local_only
            && self.snap.state == "ready"
            && self
                .snap
                .steps
                .iter()
                .filter(|s| !s.provider.is_empty())
                .all(|s| s.local() && s.route.is_empty())
            && self
                .snap
                .steps
                .iter()
                .find(|s| s.state == "ready")
                .is_some_and(Step::local)
    }
    fn can_rewind(&self) -> bool {
        self.idle_draft()
            && self.step().is_ok_and(|s| {
                (!s.provider.is_empty() || s.kind == "check")
                    && matches!(
                        s.state.as_str(),
                        "done" | "ready" | "waiting" | "question" | "failed"
                    )
            })
    }
    fn can_apply(&self) -> bool {
        self.tab == Tab::Diff
            && self.decision.valid()
            && self.snap.state == "review"
            && self.digest.len() == 64
            && self.digest.bytes().all(|b| b.is_ascii_hexdigit())
            && self.digest == self.snap.digest
            && !self.data.trim().is_empty()
    }
    fn act(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        if cmd.starts_with("rt.outbox") {
            return self.delivery(cmd, args);
        }
        let value = |i: usize| args.get(i).map(String::as_str).ok_or(INVALID);
        match cmd {
            c if c.starts_with("rt.advice") => return self.advice_action(c, args),
            c if c.starts_with("rt.studio") => return self.studio_action(c, args),
            "rt.park" | "rt.reattach" => {
                self.step()?.call(
                    &self.snap.run,
                    if cmd == "rt.park" { "park" } else { "reattach" },
                    &[],
                )?;
                self.refresh()?;
                self.view(Tab::Node);
            }
            c if c.starts_with("rt.handoff") => return self.handoff_action(c, args),
            c if c.starts_with("rt.local_tools") => return self.local_tool_action(c, args),
            c if c.starts_with("rt.turn") => return self.turn_action(c, args),
            c if c.starts_with("rt.focus") => return self.focus_action(c, args),
            c if c.starts_with("rt.team") => return self.team_action(c, args),
            c if c.starts_with("rt.replay") || c == "rt.rewind" => {
                return self.replay_action(c, args);
            }
            c if c.starts_with("rt.rv_") => return self.review_action(c, args),
            c if c.starts_with("rt.desk") => return self.desk_action(c, args),
            c if c.starts_with("rt.usage") => return self.usage_action(c, args),
            c if c.starts_with("rt.budget") => return self.budget_action(c, args),
            c if c.starts_with("rt.bot") => return self.bot(c, args),
            "rt.mobile" | "rt.enable" | "rt.pair" | "rt.confirm" | "rt.sharing" | "rt.share"
            | "rt.unshare" | "rt.revoke" | "rt.disable" | "rt.manage" | "rt.unmanage"
            | "rt.mobile_settings" | "rt.mobile_restore" => self.mobile(cmd, args)?,
            "rt.list" => self.runs()?,
            "rt.interruptions" => {
                let raw = call("list", &["interruptions"])?;
                self.view(Tab::Interrupted);
                self.choices = raw
                    .lines()
                    .filter_map(|row| {
                        let (id, caption) = row.split_once('\t')?;
                        Some((caption.to_string(), id.to_string()))
                    })
                    .take(500)
                    .collect();
            }
            "rt.resume_pick" | "rt.resume_prepare" if self.tab == Tab::Interrupted => {
                let selected = self.field(args)?;
                let parts = selected.split('/').collect::<Vec<_>>();
                let [id, node, key] = parts[..] else {
                    return Err(INVALID.into());
                };
                let snap = Snapshot::load(id)?;
                let index = snap
                    .steps
                    .iter()
                    .position(|s| s.id == node && s.attempt == key && s.state == "failed")
                    .ok_or("중단 상태가 바뀌었습니다. 목록을 갱신하세요.")?;
                if cmd == "rt.resume_prepare" {
                    snap.steps[index].call(id, "retry", &[])?;
                    self.snap = Snapshot::load(id)?;
                } else {
                    self.snap = snap;
                }
                self.current = index;
                self.view(Tab::Node);
                return Ok(if cmd == "rt.resume_prepare" {
                    "해당 노드만 새 시도로 준비했습니다. 기존 사본을 검토하고 실행하세요."
                } else {
                    "중단된 역할을 열었습니다. 원본과 비용 내역을 확인한 뒤 재시도하세요."
                }
                .into());
            }
            "rt.reports" => self.reports("info")?,
            "rt.show" => self.reports(self.field(args)?)?,
            "rt.open" => self.open(self.field(args)?)?,
            "rt.node" => {
                let run = self.snap.run.clone();
                self.refresh()?;
                if run.is_empty() {
                    return Err(INVALID.into());
                }
                self.view(Tab::Node);
            }
            "rt.next" => {
                self.refresh()?;
                self.current = self.snap.next(self.current + 1);
                self.view(Tab::Node);
            }
            "rt.tools" => self.view(Tab::Tools),
            "rt.cost" | "rt.cost_settle" if !self.snap.cost_summary.is_empty() => {
                if cmd == "rt.cost_settle" {
                    if self.tab != Tab::Cost {
                        return Err(INVALID.into());
                    }
                    let key = self.field(args)?;
                    let amount = value(1)?;
                    dd_client::cost::scaled(amount, 9)
                        .map_err(|_| "제공사에서 확인한 금액을 USD로 입력하세요.")?;
                    call("cost_settle", &[&self.snap.run, key, amount])?;
                    self.refresh()?;
                }
                let pending = call("cost_pending", &[&self.snap.run])?;
                let text = displayable(call("cost", &[&self.snap.run])?)?;
                self.view(Tab::Cost);
                self.choices = pending
                    .lines()
                    .filter_map(|row| {
                        let (key, caption) = row.split_once('\t')?;
                        (key.len() == 64 && key.bytes().all(|b| b.is_ascii_hexdigit()))
                            .then(|| (caption.to_owned(), key.into()))
                    })
                    .collect();
                self.data = text;
                if cmd == "rt.cost_settle" {
                    return Ok(
                        "실행별 비용을 정산했습니다. 프로젝트 API 예산은 별도로 확인하세요.".into(),
                    );
                }
            }
            "rt.control" if self.can_auto() || self.can_rewind() => self.view(Tab::Control),
            "rt.input" if self.step()?.cli() => self.view(Tab::Input),
            "rt.result" => {
                let text = displayable(self.step()?.call(&self.snap.run, "terminal", &[])?)?;
                self.view(Tab::Result);
                self.data = text;
            }
            "rt.finish" | "rt.propose" => {
                let step = self.step()?;
                let mut buf = None;
                if (step.local() || step.paid()) && step.state == "waiting" {
                    let text = step.call(&self.snap.run, "terminal", &[])?;
                    if text.len() <= 65536
                        && !text.contains('\0')
                        && (cmd == "rt.finish" || text.trim_start().starts_with('{'))
                    {
                        buf = Some(text);
                    }
                }
                self.view(if cmd == "rt.finish" {
                    Tab::Finish
                } else {
                    Tab::Propose
                });
                self.buffer = buf;
            }
            "rt.prompt" => self.view(Tab::Prompt),
            "rt.check" => {
                let info = call("offline", &[&self.snap.run])?;
                self.view(Tab::Check);
                self.data = info;
            }
            "rt.quote" if self.step()?.paid() && self.step()?.launchable() => {
                let quote = displayable(self.step()?.call(&self.snap.run, "quote", &[])?)?;
                let (ticket, preview) = quote.split_once('\n').ok_or(INVALID)?;
                if ticket.is_empty() || preview.trim().is_empty() {
                    return Err(INVALID.into());
                }
                self.view(Tab::Quote);
                self.ticket = ticket.to_string();
                self.data = preview.to_string();
            }
            "rt.paid"
                if self.tab == Tab::Quote && self.step()?.paid() && !self.ticket.is_empty() =>
            {
                let ticket = std::mem::take(&mut self.ticket);
                self.view(Tab::Node);
                let message = self.step()?.call(&self.snap.run, "paid", &[&ticket])?;
                self.refresh()?;
                return Ok(message);
            }
            "rt.task" => {
                let msg = displayable(self.step()?.call(&self.snap.run, "task", &[])?)?;
                self.view(Tab::Task);
                self.data = msg;
            }
            "rt.files" => {
                let rows = displayable(call("files", &[&self.snap.run])?)?;
                let files = rows
                    .lines()
                    .take(500)
                    .map(|v| (v.to_string(), v.to_string()))
                    .collect::<Vec<_>>();
                self.view(Tab::Files);
                self.choices = files;
            }
            "rt.read" => {
                let path = self.field(args)?;
                let text = displayable(call("read", &[&self.snap.run, &self.step()?.id, path])?)?;
                self.path = path.into();
                self.view(Tab::Edit);
                self.buffer = Some(text.replace("\r\n", "\n"));
                self.data = text;
            }
            "rt.diff" => {
                self.load_decision()?;
            }
            "rt.renew" | "rt.reject" | "rt.withdraw" | "rt.accept-existing"
                if self.tab == Tab::Diff && self.snap.digest == self.digest =>
            {
                call(&cmd[3..], &[&self.snap.run, &self.digest])?;
                self.refresh()?;
                self.load_decision()?;
            }
            _ => {
                let run = &self.snap.run;
                let step = self.step()?.clone();
                // Preserve edits after validation or service errors.
                if matches!(
                    cmd,
                    "rt.send"
                        | "rt.place"
                        | "rt.accept"
                        | "rt.edit"
                        | "rt.json"
                        | "rt.answer"
                        | "rt.question"
                ) {
                    self.buffer = Some(value(0)?.to_owned());
                }
                let msg = match cmd {
                    "rt.skip_review" if step.advisory && step.kind == "review" && !step.cli() => {
                        step.call(run, "skip-review", &[])?
                    }
                    "rt.launch" => step.call(run, "launch", &[])?,
                    "rt.auto" if self.tab == Tab::Control && self.can_auto() => {
                        call("auto", &[run])?
                    }
                    "rt.question" if self.tab == Tab::Prompt => {
                        step.call(run, "question", &[value(0)?])?
                    }
                    "rt.answer" if self.tab == Tab::Prompt => {
                        step.call(run, "answer", &[value(0)?])?
                    }
                    "rt.retry" => step.call(run, "retry", &[])?,
                    "rt.stop" => step.call(run, "stop", &[])?,
                    "rt.generate" if self.tab == Tab::Task && step.generates() => {
                        step.call(run, "generate", &[])?
                    }
                    "rt.send" if self.tab == Tab::Task && step.cli() => {
                        if value(0)?.trim().is_empty() {
                            return Err("보낼 내용을 입력하세요.".into());
                        }
                        step.call(run, "input", &[&approved_text(value(0)?)?])?
                    }
                    "rt.place" if self.tab == Tab::Task && step.cli() => call(
                        "team",
                        &[
                            run,
                            "place",
                            &step.id,
                            value(0)?,
                            &step.attempt,
                            &step.lease,
                        ],
                    )?,
                    "rt.resize" => step.call(run, "resize", &[value(0)?, value(1)?])?,
                    "rt.accept" if self.tab == Tab::Finish => {
                        if value(0)?.trim().is_empty() {
                            return Err("다음 노드에 전달할 결과를 적어 주세요.".into());
                        }
                        step.call(run, "complete", &[value(0)?])?
                    }
                    "rt.test"
                        if self.tab == Tab::Check
                            && matches!(
                                value(0)?,
                                "cargo"
                                    | "python"
                                    | "pytest"
                                    | "node"
                                    | "vitest"
                                    | "docker-node"
                                    | "docker-pytest"
                                    | "docker-vitest"
                            ) =>
                    {
                        step.call(run, "check", &[value(0)?])?
                    }
                    "rt.edit" if self.editable() => {
                        let text = if self.data.contains("\r\n") {
                            value(0)?.replace('\n', "\r\n")
                        } else {
                            value(0)?.to_owned()
                        };
                        step.call(run, "edit", &[&self.path, &text])?
                    }
                    "rt.json" if self.tab == Tab::Propose => {
                        step.call(run, "propose", &[value(0)?])?
                    }
                    "rt.cancel" => call("cancel", &[run])?,
                    "rt.apply" if self.can_apply() => call("apply", &[run, &self.digest])?,
                    "rt.undo" if self.snap.state == "applied" => {
                        call("undo", &[run, &self.snap.digest])?
                    }
                    "rt.recover" if self.snap.state == "recovery_required" => {
                        call("recover", &[run])?
                    }
                    _ => return Err(INVALID.into()),
                };
                self.view(Tab::Node);
                self.refresh()?;
                if matches!(cmd, "rt.accept" | "rt.test" | "rt.generate" | "rt.auto")
                    && !self.step()?.available()
                {
                    self.current = self.snap.next(self.current + 1);
                }
                if matches!(cmd, "rt.launch" | "rt.place") && self.step()?.cli() {
                    self.tab = Tab::Input;
                }
                return Ok(msg);
            }
        }
        Ok(String::new())
    }
    fn editable(&self) -> bool {
        if self.tab != Tab::Edit
            || self.data.len() > 65536
            || self.data.replace("\r\n", "").contains('\r')
        {
            return false;
        }
        let mixed = self.data.contains("\r\n") && self.data.replace("\r\n", "").contains('\n');
        !mixed
            && self
                .step()
                .is_ok_and(|s| s.can_finish() && matches!(s.kind.as_str(), "code" | "test"))
    }
}
fn approved_text(text: &str) -> Reply<String> {
    // Only the user's Enter at the end is a command. Do not pass control
    // sequences from model output or project files to the PTY.
    if text
        .chars()
        .any(|ch| ch.is_control() && !matches!(ch, '\n' | '\t'))
    {
        return Err("제어 문자가 포함된 자료는 보낼 수 없습니다.".into());
    }
    let message = if text.contains(['\n', '\t']) {
        format!("\x1b[200~{text}\x1b[201~\r")
    } else {
        format!("{text}\r")
    };
    if message.len() > 65536 {
        return Err("한 번에 64 KiB까지 보낼 수 있습니다. 필요한 부분을 선택하세요.".into());
    }
    Ok(message)
}
fn displayable(value: String) -> Reply<String> {
    if value.len() > 900_000 || value.contains('\0') {
        Err("전체 내용을 표시할 수 없습니다. 읽기 가능한 텍스트와 크기를 확인하세요.".into())
    } else {
        Ok(value)
    }
}

impl State {
    pub(super) fn native_action(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        let action = match cmd {
            "n6" | "n12" | "n13" => "rt.list",
            "n14" => "rt.reports",
            "n8" if self.live() => "rt.node",
            other => other,
        };
        if action.starts_with("rt.rv_project") {
            return self.project_action(action, args);
        }
        if action.starts_with("rt.output") {
            return self.output_action(action, args);
        }
        if action.starts_with("rt.routes") {
            return self.route_action(action, args);
        }
        if action == "rt.bot_create" {
            let name = args.first().ok_or(INVALID)?.trim();
            self.draft.order()?;
            let json = self.draft.json(&self.project.dir)?;
            call("bot", &["create", name, &json])?;
            self.screen = Screen::Run;
            self.runner.bot_name = name.into();
            self.runner.bot("rt.bots", &[])?;
            self.notice = "현재 캔버스를 개인 봇에 저장했습니다.".into();
            return Ok(());
        }
        if matches!(action, "rt.start" | "rt.start_routes") {
            self.draft.order()?;
            let json = self.draft.json(&self.project.dir)?;
            let id = if action == "rt.start_routes" {
                self.start_with_routes(&json, args)?
            } else {
                call("start", &[&json])?
            };
            self.runner.routes = None;
            self.linked = Some((
                id.trim().to_owned(),
                self.project.dir.clone(),
                self.draft.clone(),
            ));
            self.screen = Screen::Run;
            self.runner.view(Tab::Runs);
            self.runner.open(id.trim())?;
            return Ok(());
        }
        if action == "rt.list" || action == "rt.reports" {
            self.screen = Screen::Run;
        }
        let notice = self.runner.act(action, args)?;
        self.screen = Screen::Run;
        if !notice.is_empty() {
            self.notice = short(&notice);
        }
        Ok(())
    }
    pub(super) fn disconnect(&mut self) {
        self.runner.view(Tab::Runs);
    }
    pub(super) fn initial_run(&mut self) {
        if std::env::var_os("DD_OPEN_RUN").is_none()
            && dd_client::request("outbox", &["list"], false).is_ok_and(|s| s != "[]")
            && self.native_action("rt.outbox", &[]).is_ok()
        {
            return;
        }
        if let Ok(run) = std::env::var("DD_OPEN_RUN")
            && !run.is_empty()
        {
            self.screen = Screen::Run;
            if let Err(msg) = self.runner.open(&run) {
                self.notice = short(&msg);
            }
        } else if std::env::var("DD_WORKBENCH").as_deref() == Ok("1")
            && let Err(msg) = self.native_action("rt.list", &[])
        {
            self.notice = short(&msg);
        }
    }
    pub(super) fn live(&self) -> bool {
        matches!(self.screen, Screen::Run) && self.runner.active()
    }
}
pub(super) fn short(text: &str) -> String {
    let clean = text.replace('\0', "�");
    clean[..clean.floor_char_boundary(3000)].to_string()
}
