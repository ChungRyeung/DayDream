//! Native advanced canvas interaction. All edits and wire changes pass through
//! State::change so undo, redo and immutable saves have identical semantics.
use super::{BAD, Draft, Node, Result, Screen, State, graph, ui::Page};
use dd_client::call;
use serde_json::{Value, json};
mod blocks;
mod exchange;
mod node;
mod pages;
mod policy;
mod prices;
mod settings;
mod web_options;

#[derive(Default)]
pub(super) struct Editor {
    mode: &'static str,
    pair: (usize, usize),
    member: usize,
    choices: Vec<(String, String)>,
    preview: String,
    pin: Value,
    body: Value,
    incoming: Option<(String, Draft)>,
    params: (String, String),
    roles: Vec<prices::Role>,
    rate_form: prices::Form,
    memories: Vec<Value>,
    policy: policy::Form,
}

const QUICK: [&str; 16] = [
    "input",
    "workspace",
    "code",
    "check",
    "approval",
    "apply",
    "condition",
    "subflow",
    "plan",
    "test",
    "review",
    "human",
    "merge",
    "retry",
    "settings",
    "fanout",
];

fn key(w: &graph::Wire) -> String {
    format!("{}|{}", w.0, w.1)
}
fn label(port: &str) -> String {
    match port {
        "yes" => "참 · yes",
        "no" => "거짓 · no",
        "checks" => "검사 결과 · checks",
        "when" => "실행 조건 · when",
        "analysis" => "실패 분석 · analysis",
        "replan" => "재계획 · replan",
        "source" => "판정 입력 · source",
        "approval" => "승인 · approval",
        "policy" => "보완 정책 · policy",
        "results" => "병합 결과 · results",
        "request" => "요청 · request",
        "reference" => "참고 변경 · reference",
        "target" => "검토 대상 · target",
        "workspace" => "작업 파일 · workspace",
        "patch" => "변경 · patch",
        "patches" => "통합 대상 · patches",
        "final" => "최종 변경 · final",
        "items" => "합칠 항목 · items",
        "answer" => "응답 · answer",
        "plan" => "계획 · plan",
        "settings" => "공통 설정 · settings",
        s => s,
    }
    .to_owned()
}
impl State {
    fn panel(&mut self, mode: &'static str) {
        self.screen = Screen::Advanced;
        self.editor.mode = mode
    }
    fn wire_picker(&mut self, i: usize, j: usize, options: &[graph::Wire]) -> Result<()> {
        if options.is_empty() {
            return Err("연결 가능한 포트가 없습니다. 출력과 입력의 종류를 확인하세요.");
        }
        self.editor.pair = (i, j);
        let active = if self.draft.edges.contains(&(i, j)) {
            self.draft.expanded_wire(i, j)?
        } else {
            Vec::new()
        };
        self.editor.preview = active.first().map(key).unwrap_or_default();
        self.editor.choices = options
            .iter()
            .map(|w| {
                (
                    format!(
                        "{}{} → {}",
                        if active.contains(w) { "✓ " } else { "" },
                        label(&w.0),
                        label(&w.1)
                    ),
                    key(w),
                )
            })
            .collect();
        self.panel("pick");
        Ok(())
    }
    pub(super) fn add_card(&mut self, kind: &str, pos: (i32, i32)) -> Result<()> {
        if kind == "subflow" {
            self.pos = pos;
            if let Err(s) = self.open_bank() {
                self.notice = super::runner::short(&s)
            }
            return Ok(());
        }
        let mut draft = self.draft.clone();
        let mut node = Node::new(kind, pos.0, pos.1)?;
        if draft.local_only && node.agent() {
            node.provider = "ollama".into();
            node.model = "gemma4:12b".into();
        }
        draft.nodes.push(node);
        self.change(draft)?;
        self.selection = vec![self.draft.nodes.len() - 1];
        self.screen = Screen::Edit;
        Ok(())
    }
    pub(super) fn quick(&mut self, x: i32) -> Result<()> {
        self.quick_at(x, self.draft.free_position())
    }
    pub(super) fn quick_at(&mut self, x: i32, pos: (i32, i32)) -> Result<()> {
        self.pos = pos;
        if x == 0 {
            self.screen = Screen::Add;
            return Ok(());
        }
        let role = QUICK
            .get(x.checked_sub(1).ok_or(BAD)? as usize)
            .ok_or(BAD)?;
        self.add_card(role, self.pos)
    }
    pub(super) fn connect(&mut self, i: usize, j: usize, x: i32, y: i32) -> Result<()> {
        let left = self.draft.nodes.get(i).ok_or(BAD)?.ports().1;
        let right = self.draft.nodes.get(j).ok_or(BAD)?.ports().0;
        let by_index = |n: i32, text: &str, field: &str| {
            n <= 0 || text.split(" · ").nth((n - 1) as usize) == Some(field)
        };
        let compatible = self.draft.compatible(i, j)?;
        let mut options = compatible
            .iter()
            .filter(|(a, b)| by_index(x, &left, a) && by_index(y, &right, b))
            .cloned()
            .collect::<Vec<_>>();
        if options.is_empty() && !compatible.is_empty() {
            // A drag ending on the card rather than a socket still gets an
            // explicit compatible route chooser. Do not silently rewire it.
            return self.wire_picker(i, j, &compatible);
        }
        if options.len() != 1 {
            return self.wire_picker(i, j, &options);
        }
        let wire = options.remove(0);
        let mut draft = self.draft.clone();
        if draft.edges.contains(&(i, j)) && draft.expanded_wire(i, j)?.contains(&wire) {
            draft.disconnect(i, j, &wire)?
        } else {
            draft.link(i, j, wire)?
        }
        draft.order()?;
        self.change(draft)?;
        Ok(())
    }
    fn open_bank(&mut self) -> std::result::Result<(), String> {
        if !super::native_core() {
            return Err("하위 워크플로우는 Rust 작업실에서 지원합니다.".into());
        }
        self.editor.choices = call("subflow", &["list"])?
            .lines()
            .filter_map(|s| {
                let mut row = s.split('\t');
                let name = row.next()?;
                let ver = row.next()?;
                (!name.starts_with("legacy/"))
                    .then(|| (format!("{name} · v{ver}"), format!("{name}/{ver}")))
            })
            .take(256)
            .collect();
        self.panel("bank");
        Ok(())
    }
    pub(super) fn author(&mut self, cmd: &str, args: &[String]) -> std::result::Result<(), String> {
        let f = |i: usize| args.get(i).map(String::as_str).ok_or(BAD);
        let idx = |i: usize| f(i)?.parse::<usize>().map_err(|_| BAD);
        let selected = self
            .selection
            .first()
            .copied()
            .ok_or("캔버스에서 노드를 선택하세요.");
        match cmd {
            _ if cmd.starts_with("au.policy.") => self.policy_action(cmd, args)?,
            _ if cmd.starts_with("au.web.") => self.web_action(cmd, args)?,
            "au.home" => self.panel("home"),
            "au.prices" => self.open_prices()?,
            "au.price_form" if self.editor.mode == "prices" => {
                self.begin_rate_form(f(0)?, f(1)?)?
            }
            "au.price_next" | "au.price_back" | "au.price_pick" | "au.price_commit"
                if self.editor.mode == "rate_form" =>
            {
                self.edit_rate_form(cmd, args)?
            }
            "au.set_prices" if self.editor.mode == "prices" => {
                self.commit_rates(f(0)?, f(1)?)?;
            }
            "au.clear_prices" if self.editor.mode == "prices" => {
                let mut draft = self.draft.clone();
                draft.cost_plan = Value::Null;
                self.change(draft)?;
                self.panel("home");
            }
            _ if cmd.starts_with("au.pref.") => self.pref_action(cmd, args)?,
            "au.import" => self.panel("import"),
            "au.from_file" => self.stage_document(&exchange::read_file(f(0)?)?)?,
            "au.from_record" => {
                let raw = self.runner.visual_source()?.to_owned();
                self.stage_document(&raw)?;
            }
            "au.copy" if self.editor.mode == "copy" => self.import_copy(f(0)?)?,
            "au.ports" => self.panel("ports"),
            "au.arrange" => {
                let mut draft = self.draft.clone();
                draft.arrange()?;
                self.change(draft)?;
                self.screen = Screen::Home;
            }
            "au.choose" => {
                let (i, j) = (idx(0)?, idx(1)?);
                self.wire_picker(i, j, &self.draft.compatible(i, j)?)?;
            }
            "au.route" => {
                let (i, j, wire) = self.draft.routes().into_iter().nth(idx(2)?).ok_or(BAD)?;
                self.wire_picker(i, j, &self.draft.compatible(i, j)?)?;
                self.editor.preview = key(&wire);
            }
            "au.unlink" | "au.connect" if self.editor.mode == "pick" => {
                let (i, j) = self.editor.pair;
                let mut draft = self.draft.clone();
                if cmd == "au.unlink" {
                    if !draft.edges.contains(&(i, j)) {
                        return Err(BAD.into());
                    }
                    let chosen = f(0)?;
                    let selected = draft
                        .expanded_wire(i, j)?
                        .into_iter()
                        .find(|w| key(w) == chosen)
                        .ok_or("표시된 연결 중에서 선택하세요.")?;
                    draft.disconnect(i, j, &selected)?;
                } else {
                    let wire = f(0)?;
                    let selected = draft
                        .compatible(i, j)?
                        .into_iter()
                        .find(|w| key(w) == wire)
                        .ok_or(BAD)?;
                    draft.link(i, j, selected)?;
                    draft.order()?;
                }
                self.change(draft)?;
                self.selection = vec![j];
                self.screen = Screen::Home;
            }
            "au.upgrade" if self.draft.execution_version == Some(1) => {
                let mut draft = self.draft.clone();
                draft.execution_version = Some(2);
                self.change(draft)?;
                self.screen = Screen::Home;
                self.notice =
                    "실행 규칙 v2로 전환했습니다. 실행 계획에서 분기와 답변을 확인하세요.".into();
            }
            "au.settings" => {
                let mut draft = self.draft.clone();
                draft.scope = f(0)?.into();
                draft.parallel = f(1)?.trim().parse().map_err(|_| BAD)?;
                draft.timeout = f(2)?.trim().parse().map_err(|_| BAD)?;
                draft.max_calls = f(3)?.trim().parse().map_err(|_| BAD)?;
                self.change(draft)?;
                self.screen = Screen::Home;
            }
            "au.access" | "au.members" => {
                self.press("edit", args)?;
                if cmd == "au.access" {
                    self.panel("access")
                } else {
                    self.editor.member = idx(2)?;
                    self.panel("member")
                }
            }
            "au.save_access" => {
                let mut draft = self.draft.clone();
                let paths = draft
                    .files
                    .iter()
                    .chain(&draft.tests)
                    .cloned()
                    .collect::<Vec<_>>();
                draft
                    .nodes
                    .get_mut(selected?)
                    .ok_or(BAD)?
                    .save_access(args, &paths)?;
                self.change(draft)?;
                self.screen = Screen::Edit;
            }
            "au.member_save" | "au.member_add" | "au.member_remove"
                if self.editor.mode == "member" =>
            {
                let mut draft = self.draft.clone();
                let agents = draft.nodes.get_mut(selected?).ok_or(BAD)?.detail["agents"]
                    .as_array_mut()
                    .ok_or(BAD)?;
                let index = self.editor.member;
                let role = agents
                    .first()
                    .and_then(|v| v["config"]["role"].as_str())
                    .ok_or(BAD)?
                    .to_owned();
                if cmd == "au.member_remove" {
                    if index >= agents.len() || agents.len() < 3 {
                        return Err("병렬 팀은 두 명 이상이어야 합니다.".into());
                    }
                    agents.remove(index);
                    for (i, v) in agents.iter_mut().enumerate() {
                        v["y"] = (320 * i).into()
                    }
                } else {
                    let member = agents.get_mut(index).ok_or(BAD)?;
                    if f(0)?.trim().is_empty() || !graph::valid(f(0)?, 120) {
                        return Err(BAD.into());
                    }
                    member["label"] = f(0)?.trim().into();
                    let inherited = member["config"]["provider"] != f(1)?
                        && member["config"]["model"] == f(2)?.trim();
                    member["config"]["provider"] = f(1)?.into();
                    member["config"]["model"] = if inherited { "" } else { f(2)?.trim() }.into();
                    member["config"]["instruction"] = f(3)?.into();
                    member["config"]
                        .as_object_mut()
                        .ok_or(BAD)?
                        .remove("groupId");
                    if !f(4)?.trim().is_empty() {
                        member["config"]["groupId"] = f(4)?.trim().into();
                    }
                    if cmd == "au.member_add" {
                        let count = agents.len();
                        let mut new = graph::fan_member(count, &role, "ollama", "gemma4:12b", "");
                        let key = (1..=16)
                            .map(|i| format!("m{i}"))
                            .find(|id| agents.iter().all(|a| a["id"] != id.as_str()))
                            .ok_or(BAD)?;
                        new["id"] = key.into();
                        agents.push(new);
                    }
                }
                self.change(draft)?;
                if cmd == "au.member_add" {
                    self.editor.member = self.draft.nodes[selected?].detail["agents"]
                        .as_array()
                        .ok_or(BAD)?
                        .len()
                        - 1;
                } else {
                    self.screen = Screen::Edit
                }
            }
            "au.inspect" => {
                self.draft.order()?;
                let raw = self.draft.json(&self.project.dir)?;
                let preview: Value =
                    serde_json::from_str(&call("preview", &[&raw])?).map_err(|_| BAD)?;
                let mut lines = vec![format!(
                    "{} · 최대 {}개 동시 작업 · {}회 호출",
                    self.draft.name, self.draft.parallel, self.draft.max_calls
                )];
                if !preview["costPlan"].is_null() {
                    lines.push(dd_client::cost::summary(&preview["costPlan"])?);
                    lines.push("설정한 단가로 추정한 금액입니다. 직접 API는 프로젝트 예산과 함께 적용합니다. 대화형 CLI는 사용할 수 없습니다.".into());
                    for r in dd_client::cost::rows(&preview["costPlan"])? {
                        lines.push(format!(
                            "{} · 예상 입력 {} / 출력 {} · 1회 ${}",
                            r["id"].as_str().ok_or(BAD)?,
                            r["input"],
                            r["output"],
                            dd_client::cost::decimal(dd_client::cost::forecast(r)?, 9)
                        ));
                    }
                }
                for n in preview["nodes"].as_array().ok_or(BAD)? {
                    let c = &n["config"];
                    let list = [
                        n["id"].as_str(),
                        n["label"].as_str(),
                        n["kind"].as_str(),
                        c["provider"].as_str().map(graph::display_name),
                        c["model"].as_str(),
                    ]
                    .into_iter()
                    .flatten()
                    .filter(|s| !s.is_empty())
                    .collect::<Vec<_>>();
                    lines.push(list.join(" · "))
                }
                lines.push("\n데이터 전달 경로".into());
                for e in preview["edges"].as_array().ok_or(BAD)? {
                    lines.push(format!(
                        "{} → {}",
                        e["from"].as_str().ok_or(BAD)?,
                        e["to"].as_str().ok_or(BAD)?
                    ))
                }
                self.editor.preview = lines.join("\n");
                self.panel("inspect");
            }
            "au.bank" => {
                self.pos = self.draft.free_position();
                self.open_bank()?
            }
            "au.preview_block" if self.editor.mode == "bank" => {
                let (name, version) = f(0)?.split_once('/').ok_or(BAD)?;
                let data: Value =
                    serde_json::from_str(&call("subflow", &["inspect", name, version])?)
                        .map_err(|_| BAD)?;
                self.editor.pin = data["pin"].clone();
                self.editor.body = data["definition"].clone();
                self.panel("block");
            }
            "au.insert" if self.editor.mode == "block" => {
                let mut draft = self.draft.clone();
                draft.nodes.push(blocks::block(
                    &self.editor.pin,
                    &self.editor.body,
                    self.pos,
                )?);
                self.change(draft)?;
                self.selection = vec![self.draft.nodes.len() - 1];
                self.screen = Screen::Edit;
            }
            "au.capture" => {
                self.editor.body = self.draft.capture(&self.selection)?.body;
                self.panel("capture");
            }
            "au.store" | "au.collapse" if self.editor.mode == "capture" => {
                let name = f(0)?.trim();
                let bundle = self.draft.capture(&self.selection)?;
                if self.editor.body != bundle.body {
                    return Err("선택이 바뀌었습니다. 다시 저장하세요.".into());
                }
                if cmd == "au.collapse" {
                    let test = json!({"name":name,"digest":"0".repeat(64),"version":1});
                    self.draft.collapse(&self.selection, &bundle, &test)?;
                }
                let detail = call("subflow", &["save", name, &bundle.body.to_string()])?;
                let fields = detail.split('\t').collect::<Vec<_>>();
                let [key, ver, digest] = fields.as_slice() else {
                    return Err(BAD.into());
                };
                let pin = json!({"name":key,"version":ver.parse::<u64>().map_err(|_|BAD)?,"digest":digest});
                if cmd == "au.collapse" {
                    let next = self.draft.collapse(&self.selection, &bundle, &pin)?;
                    self.change(next)?;
                    self.selection = vec![self.draft.nodes.len() - 1];
                }
                self.screen = Screen::Home;
                self.notice = format!("하위 워크플로우 저장 완료 · {name} v{ver}");
            }
            _ => return Err(BAD.into()),
        }
        Ok(())
    }
}
