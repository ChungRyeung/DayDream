//! Local desktop owner. The same bounded form/board protocol as the full PC
//! workbench is carried by memory channels; no daemon, sockets or web runtime.
#![forbid(unsafe_code)]
mod advanced;
mod arrangement;
mod catalog;
mod compare;
mod compose;
pub(crate) use compose::command_matches;
mod decisions;
mod graph;
mod live;
mod materials;
mod planner;
mod project;
mod runner;
mod swarm;
#[cfg(test)]
mod tests;
mod ui;
mod updates;
mod workspace;
use crate::work;
use graph::{BAD, Draft, Node};
use project::Project;
use std::sync::{
    OnceLock,
    atomic::{AtomicBool, Ordering},
    mpsc::Receiver,
};

pub(crate) use ui::NAV;
pub(crate) fn native_core() -> bool {
    cfg!(target_os = "linux") || std::env::var("DD_NATIVE_CORE").as_deref() == Ok("1")
}
type Result<T> = std::result::Result<T, &'static str>;
pub(crate) static DIRTY: AtomicBool = AtomicBool::new(false);
pub(crate) static HANDOFF: OnceLock<(String, String)> = OnceLock::new();
#[cfg(windows)]
pub(crate) fn active() -> bool {
    std::env::args_os()
        .nth(1)
        .is_some_and(|op| op == "--standalone")
}
pub(crate) fn check() -> Result<String> {
    if std::env::args_os().len() != 3 {
        return Err(BAD);
    }
    let dir = std::env::args_os().nth(2).ok_or(BAD)?;
    let p = Project::open(dir.to_str().ok_or(BAD)?)?;
    let draft = Draft::default();
    draft.json(&p.dir)?;
    draft.order()?;
    Ok(format!(
        r#"{{"ok":true,"files":{},"nodes":{}}}"#,
        p.files.len(),
        draft.nodes.len()
    ))
}

#[derive(Default, Clone, Copy)]
enum Screen {
    #[default]
    Open,
    Compose,
    Commands,
    Arrangement,
    Home,
    Compare,
    Workspace,
    Context,
    Files,
    Edit,
    Add,
    Full,
    Run,
    Materials,
    Swarm,
    Decisions,
    Save,
    Order,
    Library,
    Help,
    New,
    Preview,
    Advanced,
    Planner,
    Updates,
}
#[derive(Default)]
struct State {
    composer: compose::Composer,
    command_query: String,
    before_commands: Screen,
    before_layout: Screen,
    updates: updates::Releases,
    planner: planner::Planner,
    editor: advanced::Editor,
    project: Project,
    workspace: workspace::Panel,
    draft: Draft,
    screen: Screen,
    file: String,
    selection: Vec<usize>,
    saved: String,
    dirty: bool,
    undo: Vec<Draft>,
    redo: Vec<Draft>,
    notice: String,
    runner: runner::Runner,
    linked: Option<(String, String, Draft)>,
    materials: materials::Materials,
    swarm: swarm::Swarm,
    decisions: decisions::Panel,
    pos: (i32, i32),
}
impl State {
    fn linked_run(&self) -> Option<&str> {
        let (run, folder, source) = self.linked.as_ref()?;
        if folder != &self.project.dir || source.nodes.len() != self.draft.nodes.len() {
            return None;
        }
        if source != &self.draft {
            let mut moved = self.draft.clone();
            for (n, old) in moved.nodes.iter_mut().zip(&source.nodes) {
                n.x = old.x;
                n.y = old.y
            }
            if &moved != source {
                return None;
            }
        }
        Some(run)
    }
    fn linked_board(&self, rev: u64) -> String {
        if matches!(self.screen, Screen::Home) && self.linked_run() == Some(&self.runner.snap.run) {
            let mut draft = self.draft.clone();
            for i in 0..draft.nodes.len() {
                let id = draft.node_id(i);
                if let Some(step) = self.runner.snap.steps.iter().find(|s| s.id == id) {
                    let dot = match step.state.as_str() {
                        "running" => "▶",
                        "done" => "✓",
                        "failed" => "!",
                        "waiting" | "question" => "◷",
                        _ => continue,
                    };
                    draft.nodes[i].name = format!("{dot} {}", draft.nodes[i].name);
                }
            }
            draft.board(rev, &self.selection)
        } else {
            self.draft.board(rev, &self.selection)
        }
    }
    fn follow_live_selection(&mut self) {
        let snapshot = &self.runner.snap;
        if self.linked_run() == Some(&snapshot.run)
            && let Some(step) = snapshot.steps.get(self.runner.current)
            && let Some(i) = (0..self.draft.nodes.len()).find(|&i| self.draft.node_id(i) == step.id)
        {
            self.selection = vec![i];
        }
    }
    fn home(&mut self) {
        self.screen = if self.project.dir.is_empty() {
            Screen::Open
        } else {
            Screen::Home
        }
    }
    fn open(&mut self, path: &str) -> Result<()> {
        let project = Project::open(path)?;
        if self.project.dir != path {
            self.workspace = workspace::Panel::default();
            self.composer.reset_fields();
            // An existing graph moved to a different folder must be saved
            // again before handoff. Never retain a previous file selection.
            self.dirty |= !self.saved.is_empty();
            self.draft.files.clear();
            self.draft.targets.clear();
            self.draft.tests.clear();
            self.undo.clear();
            self.redo.clear();
            self.saved.clear();
            self.file.clear();
        }
        self.project = project;
        self.home();
        Ok(())
    }
    fn change(&mut self, draft: Draft) -> Result<()> {
        draft.validate()?;
        if self.draft != draft {
            self.undo.push(std::mem::replace(&mut self.draft, draft));
            if self.undo.len() > 24 {
                self.undo.remove(0);
            }
            self.redo.clear();
            self.changed()
        }
        Ok(())
    }
    fn changed(&mut self) {
        self.sync_composer();
        self.saved.clear();
        self.dirty = true;
        self.selection.retain(|&n| n < self.draft.nodes.len())
    }
    fn file_role(&mut self, cmd: &str, name: &str) -> Result<()> {
        self.project.resolve(name)?;
        self.file = name.into();
        if cmd == "preview" {
            self.screen = Screen::Preview;
            return Ok(());
        }
        let mut next = self.draft.clone();
        next.files.retain(|f| f != name);
        next.tests.retain(|f| f != name);
        if cmd == "code" {
            next.files.push(name.into())
        }
        if cmd == "test" {
            next.tests.push(name.into())
        }
        self.change(next)
    }
    fn press(&mut self, cmd: &str, args: &[String]) -> Result<bool> {
        if native_core() && (cmd == "n37" || cmd.starts_with("ws.")) {
            if let Err(e) = self.workspace_action(cmd, args) {
                self.notice = runner::short(&e);
            }
            return Ok(false);
        }
        if native_core()
            && (cmd == "n38" || cmd.starts_with("pb.") && matches!(self.screen, Screen::Decisions))
        {
            if let Err(msg) = self.board_action(cmd, args) {
                self.notice = runner::short(&msg);
            }
            return Ok(false);
        }
        if cmd == "n36" {
            self.show_comparison();
            return Ok(false);
        }
        if cmd.starts_with("compare.") && matches!(self.screen, Screen::Compare | Screen::Context) {
            self.comparison_action(cmd, args)?;
            return Ok(false);
        }
        if native_core()
            && (cmd == "n35" || cmd.starts_with("sw.") && matches!(self.screen, Screen::Swarm))
        {
            if let Err(msg) = self.swarm_action(cmd, args) {
                self.notice = runner::short(&msg);
            }
            return Ok(false);
        }
        if native_core() {
            if cmd == "n24" {
                if !matches!(self.screen, Screen::Commands) {
                    self.command_query.clear();
                    self.before_commands = self.screen;
                    self.screen = Screen::Commands;
                } else {
                    self.screen = self.before_commands
                }
                return Ok(false);
            }
            if matches!(cmd, "n40" | "n41")
                || (matches!(self.screen, Screen::Arrangement) && cmd.starts_with("layout."))
            {
                self.arrange_panes(cmd, args)?;
                return Ok(false);
            }
            if matches!(self.screen, Screen::Commands) && cmd.starts_with("command.") {
                return self.command_action(cmd, args);
            }
            if cmd == "n23" {
                self.show_composer();
                return Ok(false);
            }
            if cmd.starts_with("compose.") && matches!(self.screen, Screen::Compose) {
                self.compose_action(cmd, args)?;
                return Ok(false);
            }
            if cmd == "n7" && self.project.dir.is_empty() {
                self.screen = Screen::Home;
                return Ok(false);
            }
        }
        if native_core()
            && matches!(
                cmd,
                "n25" | "n26" | "n27" | "n28" | "n29" | "n30" | "n31" | "n32" | "n33" | "n34"
            )
        {
            if let Err(e) = self.view_command(cmd) {
                self.notice = runner::short(&e);
            }
            return Ok(false);
        }
        if cmd == "n22" && native_core() {
            self.screen = Screen::Updates;
            return Ok(false);
        }
        if cmd == "updates.check" && matches!(self.screen, Screen::Updates) && native_core() {
            if !self.draft.local_only && !self.runner.snap.local_only {
                self.updates.check();
            }
            return Ok(false);
        }
        if native_core() && cmd == "n21" {
            if let Some(run) = self.linked_run().map(str::to_owned) {
                let id = self
                    .selection
                    .first()
                    .copied()
                    .filter(|&n| n < self.draft.nodes.len())
                    .map(|i| self.draft.node_id(i));
                match self.runner.open(&run) {
                    Ok(()) => {
                        self.screen = Screen::Run;
                        if let Some(i) = self
                            .runner
                            .snap
                            .steps
                            .iter()
                            .position(|s| Some(&s.id) == id.as_ref())
                        {
                            self.runner.pick(i);
                        } else {
                            self.notice="연결된 실행을 열었습니다. 펼쳐진 하위 역할은 실행 화면에서 선택하세요.".into()
                        }
                    }
                    Err(msg) => self.notice = runner::short(&msg),
                }
            } else {
                self.press("n6", &[])?;
                if self.notice.is_empty() {
                    self.notice="이 초안과 일치하는 실행이 없습니다. 실행 기록을 선택하거나 캔버스에서 실행 검토를 선택하세요.".into();
                }
            }
            return Ok(false);
        }
        if matches!(cmd, "n7" | "home") && matches!(self.screen, Screen::Run) {
            self.follow_live_selection();
        }
        if native_core() && cmd == "plan.assign" && matches!(self.screen, Screen::Run) {
            let [id] = args else { return Err(BAD) };
            let i = id.parse::<usize>().map_err(|_| BAD)?;
            if !self.draft.nodes.get(i).is_some_and(Node::agent) {
                return Err(BAD);
            }
            self.selection = vec![i];
            return self.press("plan.open", &[]);
        }
        if native_core() && cmd.starts_with("plan.") {
            if cmd == "plan.open" && matches!(self.screen, Screen::Edit) {
                self.press("edit", args)?;
            }
            if let Err(e) = self.plan_action(cmd, args) {
                self.notice = runner::short(&e)
            }
            return Ok(false);
        }
        if cmd.starts_with("au.") || cmd == "n19" && native_core() {
            let command = if cmd == "n19" { "au.bank" } else { cmd };
            if let Err(msg) = self.author(command, args) {
                self.notice = runner::short(&msg)
            }
            return Ok(false);
        }
        if native_core() {
            let route = match cmd {
                "n39" => Some("rt.studio"),
                "n42" => Some("rt.outbox"),
                "n15" => Some("res.list"),
                "n16" => Some("rt.bots"),
                "n17" => Some("rt.mobile"),
                "n18" => Some("rt.usage"),
                "n20" => Some("rt.rv_projects"),
                _ => None,
            };
            if let Some(route) = route {
                let result = if route == "res.list" {
                    self.material_action(route, &[])
                } else {
                    self.native_action(route, &[])
                };
                if let Err(msg) = result {
                    self.notice = runner::short(&msg);
                }
                return Ok(false);
            }
        }
        if native_core() && cmd.starts_with("res.") {
            if cmd == "res.list" && matches!(self.screen, Screen::Edit) {
                self.press("edit", args)?;
            }
            if let Err(msg) = self.material_action(cmd, args) {
                self.notice = runner::short(&msg);
            }
            return Ok(false);
        }
        if native_core()
            && (cmd.starts_with("rt.")
                || matches!(cmd, "n6" | "n12" | "n13" | "n14")
                || cmd == "n8" && self.live())
        {
            if let Err(msg) = self.native_action(cmd, args) {
                self.notice = runner::short(&msg);
            }
            return Ok(false);
        }
        let field = |i: usize| args.get(i).map(String::as_str).ok_or(BAD);
        let selected = || {
            self.selection
                .first()
                .copied()
                .ok_or("노드를 먼저 선택하세요.")
        };
        self.screen = match cmd {
            "n0" | "project" => Screen::Open,
            "n1" => Screen::New,
            "n2" | "files" => Screen::Files,
            "n3" | "order" => Screen::Order,
            "n4" | "presave" => Screen::Save,
            "n5" | "library" => Screen::Library,
            "n6" | "n7" | "home" => {
                self.home();
                self.screen
            }
            "n8" | "node" => {
                selected()?;
                Screen::Edit
            }
            "open_selected" if matches!(self.screen, Screen::Home) && native_core() => {
                let id = field(0)?.parse::<usize>().map_err(|_| BAD)?;
                self.draft.nodes.get(id).ok_or(BAD)?;
                self.selection = vec![id];
                Screen::Edit
            }
            "set_limits" if matches!(self.screen, Screen::Home) && native_core() => {
                let mut draft = self.draft.clone();
                draft.local_only = match field(1)? {
                    "standard" => false,
                    "local" => true,
                    _ => return Err(BAD),
                };
                draft.scope = match field(2)? {
                    v @ ("applicable" | "proposal_only" | "read_only") => v.into(),
                    _ => return Err(BAD),
                };
                self.change(draft)?;
                self.notice =
                    "범위를 저장했습니다. 실행 계획 확인에서 허용 범위와 배선을 검토하세요.".into();
                Screen::Home
            }
            "n9" => {
                self.pos = self.draft.free_position();
                Screen::Add
            }
            "full" if matches!(self.screen, Screen::Open) => {
                let selected = field(0)?.trim();
                if !selected.is_empty() {
                    self.open(selected)?
                }
                Screen::Full
            }
            "n10" | "full" | "n12" | "n13" => Screen::Full,
            "n11" | "n14" => Screen::Help,
            "open" => {
                self.open(field(0)?.trim())?;
                Screen::Home
            }
            "scan" => {
                self.open(&self.project.dir.clone())?;
                Screen::Files
            }
            "targets" if native_core() && matches!(self.screen, Screen::Files) => {
                let mut next = self.draft.clone();
                next.targets = field(usize::from(!self.project.files.is_empty()))?
                    .lines()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(|s| s.replace('\\', "/"))
                    .collect();
                self.project.validate_targets(&next.targets)?;
                self.change(next)?;
                self.notice = "빈 경로를 저장했습니다. 원본은 변경하지 않았습니다.".into();
                Screen::Files
            }
            "code" | "test" | "unfile" | "preview" => {
                self.file_role(cmd, field(0)?)?;
                self.screen
            }
            "add" => {
                self.add_card(field(0)?, self.pos)?;
                self.screen
            }
            "edit" => {
                let mut next = self.draft.clone();
                let n = next.nodes.get_mut(selected()?).ok_or(BAD)?;
                n.name = field(0)?.trim().to_owned();
                if n.agent() {
                    let inherited = n.provider != field(1)? && n.model == field(2)?.trim();
                    n.provider = field(1)?.into();
                    n.model = if inherited {
                        String::new()
                    } else {
                        field(2)?.trim().into()
                    };
                    n.task = field(3)?.into();
                    n.repeat = graph::Repeat::parse(field(4)?, field(5)?, field(6)?)?;
                } else if n.kind == "input" {
                    n.task = field(1)?.into();
                    if let Ok(text) = field(3) {
                        let targets = text
                            .lines()
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                            .collect::<Vec<_>>();
                        if !targets.is_empty() && next.scope == "read_only" {
                            return Err("읽기 전용 작업에는 목표 테스트를 지정할 수 없습니다.");
                        }
                        n.detail = if targets.is_empty() {
                            serde_json::Value::Null
                        } else {
                            serde_json::json!({"targets":targets})
                        };
                    }
                    next.max_calls = field(2)?
                        .trim()
                        .parse()
                        .map_err(|_| "전체 호출 한도는 1~256회입니다.")?;
                } else if matches!(n.kind.as_str(), "apply" | "check") {
                    let enabled = match field(1)? {
                        "true" => true,
                        "false" => false,
                        _ => return Err(BAD),
                    };
                    if n.kind == "apply" {
                        n.post_test = enabled
                    } else {
                        n.require_tool = enabled
                    }
                }
                n.edit_extra(args)?;
                self.change(next)?;
                Screen::Home
            }
            "new" => {
                self.linked = None;
                let mut next = Draft {
                    name: field(0)?.trim().into(),
                    ..Draft::preset(field(2)?)?
                };
                next.nodes[0].task = field(1)?.into();
                next.validate()?;
                self.composer.reset_fields();
                self.draft = next;
                self.selection = vec![0];
                self.undo.clear();
                self.redo.clear();
                self.changed();
                Screen::Home
            }
            "save" => {
                let mut next = self.draft.clone();
                next.name = field(0)?.trim().into();
                let id = catalog::save(&catalog::folder()?, &self.project, &next)?;
                self.change(next)?;
                self.notice = if cfg!(target_os = "linux") {
                    format!("저장 완료 · daydream/DayDream-Drafts/{id}.json")
                } else {
                    format!("저장 완료 · %LOCALAPPDATA%\\DayDream-Drafts\\{id}.json")
                };
                self.saved = id;
                self.dirty = false;
                Screen::Home
            }
            "load" => {
                let id = field(0)?;
                let (project, draft) = catalog::load(&catalog::folder()?, id)?;
                *self = Self {
                    project,
                    draft,
                    saved: id.into(),
                    selection: vec![0],
                    ..Self::default()
                };
                Screen::Home
            }
            "handoff" if !native_core() && !self.dirty => {
                if self.draft.local_only
                    || self.draft.advanced()
                    || self
                        .draft
                        .nodes
                        .iter()
                        .any(|n| graph::PAID.contains(&n.provider.as_str()))
                {
                    return Err("이 초안은 Rust 전용 작업실에서 여세요.");
                }
                if !self.saved.is_empty() {
                    if self
                        .draft
                        .nodes
                        .iter()
                        .filter(|n| n.kind == "workspace")
                        .count()
                        != 1
                    {
                        return Err(
                            "전체 작업실로 전달할 캔버스에 작업 폴더 노드를 하나만 배치하세요.",
                        );
                    }
                    let (p, d) = catalog::load(&catalog::folder()?, &self.saved)?;
                    if p.dir != self.project.dir || d != self.draft {
                        return Err(BAD);
                    }
                } else if !self.project.dir.is_empty() {
                    Project::open(&self.project.dir)?;
                }
                return Ok(true);
            }
            _ => return Err(BAD),
        };
        Ok(false)
    }
    fn gesture(&mut self, args: &[&str]) -> Result<()> {
        let [cmd, i, x, y, j] = args else {
            return Err(BAD);
        };
        let i = i.parse::<usize>().map_err(|_| BAD)?;
        let coord = |s: &str| {
            s.parse::<i32>()
                .ok()
                .filter(|n| n.unsigned_abs() <= 999999)
                .ok_or(BAD)
        };
        let (x, y) = (coord(x)?, coord(y)?);
        let mut next = self.draft.clone();
        next.nodes.get(i).ok_or(BAD)?;
        self.screen = Screen::Home;
        match *cmd {
            "participant" if native_core() => {
                self.selection = vec![i];
                self.press("n21", &[])?;
                return Ok(());
            }
            "pick" | "edit" => {
                self.selection = vec![i];
                if *cmd == "edit" {
                    self.screen = Screen::Edit
                }
            }
            "band" => {
                let mut ids = Vec::new();
                for field in j.split(',') {
                    let id = field.parse::<usize>().map_err(|_| BAD)?;
                    if id >= next.nodes.len() || ids.contains(&id) {
                        return Err(BAD);
                    }
                    ids.push(id)
                }
                self.selection = ids;
            }
            "wire" if native_core() => {
                self.press("au.route", &[String::new(), String::new(), j.to_string()])?;
            }
            "automate" if native_core() => {
                self.press("n16", &[])?;
            }
            "inspect" if native_core() => {
                self.press("au.inspect", &[])?;
            }
            "toggle" => {
                if self.selection.contains(&i) {
                    self.selection.retain(|&j| j != i)
                } else {
                    self.selection.push(i)
                }
            }
            "clear" => self.selection.clear(),
            "all" => self.selection = (0..next.nodes.len()).collect(),
            "add" => {
                self.pos = if x == 0 && y == 0 {
                    self.draft.free_position()
                } else {
                    (x, y)
                };
                self.screen = Screen::Add
            }
            "quick" => self.quick(x)?,
            "drop" => self.quick_at(j.parse().map_err(|_| BAD)?, (x, y))?,
            "compare" => self.show_comparison(),
            "context" => {
                self.pos = (x, y);
                if *j == "0" {
                    self.selection.clear();
                } else if !self.selection.contains(&i) {
                    self.selection = vec![i];
                }
                self.screen = Screen::Context;
            }
            "arrange" => {
                next.arrange()?;
                self.change(next)?
            }
            "connect" => {
                self.connect(i, j.parse().map_err(|_| BAD)?, x, y)?;
            }
            "move" | "left" | "top" => {
                if *cmd == "move" && !self.selection.contains(&i) {
                    self.selection = vec![i]
                }
                let Some(&first) = self.selection.first() else {
                    return Ok(());
                };
                let (left, top) = (next.nodes[first].x, next.nodes[first].y);
                for &k in &self.selection {
                    let n = &mut next.nodes[k];
                    match *cmd {
                        "left" => n.x = left,
                        "top" => n.y = top,
                        _ => {
                            n.x += x;
                            n.y += y
                        }
                    }
                }
                self.change(next)?
            }
            "clone" => {
                let mut copy = std::collections::BTreeMap::new();
                let mut ids = self.selection.clone();
                if ids.is_empty() {
                    ids.push(i)
                }
                for &id in &ids {
                    let mut node = next.nodes.get(id).ok_or(BAD)?.clone();
                    node.id.clear();
                    node.x += 45;
                    node.y += 75;
                    copy.insert(id, next.nodes.len());
                    next.nodes.push(node);
                }
                for (a, b, wire) in self.draft.routes() {
                    if let (Some(&from), Some(&to)) = (copy.get(&a), copy.get(&b)) {
                        next.link(from, to, wire)?;
                    }
                }
                self.change(next)?;
                self.selection = ids.iter().map(|key| copy[key]).collect()
            }
            "delete" => {
                let mut ids = self.selection.clone();
                ids.sort_unstable();
                for k in ids.into_iter().rev() {
                    next.remove(k)?
                }
                self.change(next)?;
                self.selection.clear()
            }
            "save" => self.screen = Screen::Save,
            "undo" => {
                if let Some(prev) = self.undo.pop() {
                    self.redo.push(std::mem::replace(&mut self.draft, prev));
                    self.changed()
                }
            }
            "redo" => {
                if let Some(prev) = self.redo.pop() {
                    self.undo.push(std::mem::replace(&mut self.draft, prev));
                    self.changed()
                }
            }
            _ => return Err(BAD),
        }
        Ok(())
    }
    fn apply(&mut self, page: &ui::Page, rev: u64, line: &str) -> Result<bool> {
        let mut values = line.split('\t');
        let cmd = values.next().ok_or(BAD)?;
        if values.next().and_then(|s| s.parse().ok()) != Some(rev) {
            return Err("화면이 바뀌었습니다. 다시 선택하세요.");
        }
        self.notice.clear();
        if cmd == "EDIT"
            && !self.live()
            && !matches!(self.screen, Screen::Compose | Screen::Commands)
        {
            if matches!(self.screen, Screen::Run) && values.clone().next() == Some("usage") {
                let _ = values.next();
                let tab = values.next().ok_or(BAD)?;
                if values.next().is_some() {
                    return Err(BAD);
                }
                return self.press("rt.usage_tab", &[tab.to_owned()]);
            }
            self.gesture(&values.collect::<Vec<_>>())?;
            return Ok(false);
        }
        if cmd != "ACT" {
            return Err(BAD);
        }
        let id = values.next().ok_or(BAD)?;
        if id.starts_with('n') && values.clone().next().is_none() {
            return self.press(id, &[]);
        }
        if matches!(self.screen, Screen::Compose)
            && id
                .strip_prefix('n')
                .and_then(|v| v.parse::<usize>().ok())
                .is_some_and(|i| i < work::NAV_LIMIT)
        {
            let fields = values
                .map(|s| work::decode_string(s).ok_or(BAD))
                .collect::<Result<Vec<_>>>()?;
            self.remember_form(&fields)?;
            return self.press(id, &[]);
        }
        let action = page
            .actions
            .get(id.parse::<usize>().map_err(|_| BAD)?)
            .ok_or(BAD)?
            .1;
        let fields = values
            .map(|s| work::decode_string(s).ok_or(BAD))
            .collect::<Result<Vec<_>>>()?;
        if fields.len() != page.fields.len() {
            return Err(BAD);
        }
        self.press(action, &fields)
    }
}
pub(crate) fn run(rx: Receiver<String>, send: &impl Fn(String) -> bool) {
    if !send("H\t3".into()) || rx.recv().as_deref() != Ok("READY\t3") {
        return;
    }
    let mut state = State {
        selection: vec![0],
        ..State::default()
    };
    if let Some(dir) = std::env::args_os().nth(2)
        && let Err(msg) = dir.to_str().ok_or(project::BAD).and_then(|d| state.open(d))
    {
        state.notice = msg.into();
    }
    if native_core() {
        state.initial_run();
        if matches!(state.screen, Screen::Open) && std::env::args_os().nth(2).is_none() {
            state.show_composer();
        }
    }
    let mut feed = live::Feed::default();
    let mut monitoring = false;
    for rev in 1..u64::MAX {
        let active = state.live();
        let meter = !active && matches!(state.screen, Screen::Run) && state.runner.meter_visible();
        let stats = !active && matches!(state.screen, Screen::Run) && state.runner.usage_live();
        let linked = matches!(state.screen, Screen::Home)
            && state.linked_run() == Some(&state.runner.snap.run)
            && state.runner.snap.steps.iter().any(|s| {
                matches!(
                    s.state.as_str(),
                    "running" | "ready" | "waiting" | "question"
                )
            });
        if monitoring && !meter {
            let _ = dd_platform_win::measure(&[], &[], false);
        }
        monitoring = meter;
        let run = if active { &state.runner.snap.run } else { "" };
        if !feed.attach(run, send) {
            return;
        }
        let page = state.page();
        let label = format!(
            "DayDream {}  ·  {} {} ",
            option_env!("DAYDREAM_RELEASE").unwrap_or("dev"),
            if active {
                &run[..run.floor_char_boundary(8.min(run.len()))]
            } else if crate::prefs::english() {
                "Local"
            } else {
                "로컬"
            },
            if !state.dirty {
                ""
            } else if crate::prefs::english() {
                " · Unsaved"
            } else {
                " · 미저장"
            }
        );
        DIRTY.store(state.dirty || state.composer.pending(), Ordering::Release);
        if !send(format!("STATE\t{}", work::encode(&label)))
            || !send(page.frame(rev))
            || if active {
                !feed.draw(&state.runner.snap, state.runner.current, send)
            } else if matches!(state.screen, Screen::Run)
                && let Some(qr) = state.runner.chart(rev).or_else(|| state.runner.qr(rev))
            {
                !send(qr)
            } else if matches!(state.screen, Screen::Compose) {
                false
            } else {
                !send(state.linked_board(rev))
            }
        {
            return;
        }
        let mut seq = 0;
        let mut poll = std::time::Instant::now();
        let action = loop {
            use std::{sync::mpsc::RecvTimeoutError, time::Duration};
            let line = if active {
                let busy = state.runner.snap.steps.iter().any(|s| s.state == "running");
                let interval = Duration::from_millis(if busy { 225 } else { 1700 });
                match rx.recv_timeout(interval.saturating_sub(poll.elapsed())) {
                    Ok(s) => s,
                    Err(RecvTimeoutError::Disconnected) => return,
                    Err(RecvTimeoutError::Timeout) => match state.runner.refresh() {
                        Err(error) => {
                            state.notice = runner::short(&error);
                            state.disconnect();
                            break None;
                        }
                        Ok(true) => break None,
                        Ok(false) => {
                            if !feed.draw(&state.runner.snap, state.runner.current, send) {
                                return;
                            }
                            poll = std::time::Instant::now();
                            continue;
                        }
                    },
                }
            } else if meter || stats || linked {
                match rx.recv_timeout(Duration::from_secs(if stats { 5 } else { 2 })) {
                    Ok(line) => line,
                    Err(RecvTimeoutError::Disconnected) => return,
                    Err(RecvTimeoutError::Timeout) => {
                        if linked {
                            let before = state.runner.snap.clone();
                            if state.runner.refresh().is_ok()
                                && before != state.runner.snap
                                && !send(state.linked_board(rev))
                            {
                                return;
                            }
                            continue;
                        }
                        if stats {
                            if let Some(frame) = state.runner.refresh_usage(rev)
                                && !send(frame)
                            {
                                return;
                            }
                            continue;
                        }
                        if !state.runner.chart(rev).is_some_and(send) {
                            return;
                        }
                        continue;
                    }
                }
            } else if let Ok(s) = rx.recv() {
                s
            } else {
                return;
            };
            if let Some(pick) = line.strip_prefix("PICK\t") {
                if active
                    && let Some((generation, index)) = pick.split_once('\t')
                    && generation.parse::<u64>() == Ok(feed.generation)
                    && let Ok(i) = index.parse::<usize>()
                    && state.runner.pick(i)
                {
                    state.notice.clear();
                    break None;
                }
                continue;
            }
            if let Some(key) = line.strip_prefix("KEY\t") {
                if !active
                    || key.split('\t').next().and_then(|v| v.parse::<u64>().ok()) != Some(rev)
                {
                    continue;
                }
                seq += 1;
                if let Err(e) = state.runner.key(&line, rev, seq) {
                    state.notice = runner::short(&e);
                    state.runner.pick(state.runner.current);
                    break None;
                }
                if !send(format!("ACK\t{rev}\t{seq}")) {
                    return;
                }
                if poll.elapsed() >= Duration::from_millis(125) {
                    if !feed.draw(&state.runner.snap, state.runner.current, send) {
                        return;
                    }
                    poll = std::time::Instant::now();
                }
                continue;
            }
            break Some(line);
        };
        let Some(action) = action else { continue };
        match state.apply(&page, rev, &action) {
            Err(e) => state.notice = e.into(),
            Ok(false) => {}
            Ok(true) => {
                let _ = HANDOFF.set((state.project.dir, state.saved));
                return;
            }
        }
    }
}
