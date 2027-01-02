//! A project-scoped work board. Edits, evidence, exports and memory handoff
//! are separate PC actions; saving a task never starts a workflow.
use super::{Screen, State, live::Reply, ui::Page};
use crate::prefs::english;
use serde_json::{Value, json};

const BAD: &str = "카드가 변경되었습니다. 다시 열어 주세요.";
#[cfg(test)]
#[test]
fn decision_board_search_conditions_and_editor_limits() {
    let mut s = State::default();
    let item = json!({"card":{"title":"Rust workflow","stage":"open","question":"which tool?","links":[{"run":"x"}]},"blocked":["question"]});
    assert!(matches(&item, "rust", "question", "") && matches(&item, "tool", "here", "x"));
    assert!(!matches(&item, "", "ready", ""));
    s.decisions.draft = item["card"].clone();
    s.decisions.mode = Mode::Edit;
    assert_eq!(s.board_page().fields.len(), 10);
    s.decisions.mode = Mode::Links;
    assert_eq!(s.board_page().fields.len(), 4);
    assert!(relation_options(&s.decisions.draft)[0].1 == "links:0");
}
fn tr(kr: &'static str, en: &'static str) -> &'static str {
    if english() { en } else { kr }
}
fn text<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or("")
}
fn arr<'a>(v: &'a Value, k: &str) -> &'a [Value] {
    v[k].as_array().map(Vec::as_slice).unwrap_or(&[])
}
fn short(id: &str) -> &str {
    &id[..id.floor_char_boundary(8)]
}
fn label(s: &str) -> &'static str {
    match s {
        "open" => tr("논의 중", "Open"),
        "research" => tr("조사 중", "Research"),
        "doing" => tr("진행 중", "Doing"),
        "confirm" => tr("확인 대기", "Confirm"),
        "done" => tr("결정됨", "Decided"),
        "dropped" => tr("폐기", "Dropped"),
        "topic" => tr("논의", "Topic"),
        "ticket" => tr("작업", "Task"),
        "all" => tr("전체", "All"),
        "blocked" => tr("대기", "Blocked"),
        "ready" => tr("시작 가능", "Ready"),
        "question" => tr("미답변", "Unanswered"),
        "here" => tr("이 실행", "Current run"),
        "decision" => tr("결정 확정", "Decision"),
        "checked" => tr("검사 통과", "Checked"),
        "reviewed" => tr("최종본 리뷰 통과", "Reviewed"),
        "applied" => tr("원본 적용", "Applied"),
        "reference" => tr("참고만", "Reference only"),
        "plan" => tr("계획", "Plan"),
        "code" => tr("구현", "Code"),
        "test" => tr("테스트", "Tests"),
        "review" => tr("리뷰", "Review"),
        _ => "",
    }
}
fn opts(names: &[&str]) -> Vec<(String, String)> {
    names
        .iter()
        .map(|s| (label(s).into(), s.to_string()))
        .collect()
}
fn message(s: String) -> String {
    let msg = match s.as_str() {
        "BOARD_STALE" => tr(
            "카드나 근거가 바뀌었습니다. 새로고침 후 다시 확인하세요.",
            "Evidence or cards changed. Refresh before editing.",
        ),
        "BOARD_BLOCKED" => tr(
            "미답변 질문과 선행 조건을 먼저 확인하세요.",
            "Resolve questions and prerequisites first.",
        ),
        "BOARD_CYCLE" => tr(
            "선행 조건이 중복되었거나 순환합니다.",
            "Duplicate or cyclic prerequisite.",
        ),
        "BOARD_REFERENCE" => tr(
            "선행 카드와 관련 실행을 확인하세요.",
            "Check the prerequisite card and linked run.",
        ),
        "BOARD_LINK_INVALID" | "BOARD_EVIDENCE_CHANGED" => tr(
            "시도나 근거가 변경됐습니다. 연결을 제거하고 다시 검토하세요.",
            "The attempt or evidence changed. Remove and review the link.",
        ),
        "BOARD_DECISION_REQUIRED" => tr(
            "결론을 적어야 확정할 수 있습니다.",
            "Provide a conclusion before marking this decided.",
        ),
        "BOARD_INVALID" => tr(
            "길이와 형식을 확인하고 비밀값을 제외하세요.",
            "Check field lengths and exclude secrets.",
        ),
        _ => return s,
    };
    msg.into()
}
#[derive(Default, PartialEq)]
enum Mode {
    #[default]
    List,
    Card,
    Edit,
    Links,
    Pin,
}
#[derive(Default)]
pub(super) struct Panel {
    project: String,
    board: Value,
    id: String,
    mode: Mode,
    draft: Value,
    filter: String,
    query: String,
}
fn matches(row: &Value, query: &str, filter: &str, run: &str) -> bool {
    let c = &row["card"];
    let hay = [
        "title", "owner", "body", "criteria", "decision", "reason", "question", "answer",
    ]
    .iter()
    .map(|k| text(c, k))
    .collect::<Vec<_>>()
    .join(" ")
    .to_lowercase();
    hay.contains(&query.trim().to_lowercase())
        && match filter {
            "ticket" => c["kind"] == "ticket",
            "done" => c["stage"] == "done" && arr(row, "blocked").is_empty(),
            "blocked" => !arr(row, "blocked").is_empty() && c["stage"] != "dropped",
            "ready" => {
                !matches!(text(c, "stage"), "dropped" | "done") && arr(row, "blocked").is_empty()
            }
            "question" => {
                !text(c, "question").is_empty()
                    && text(c, "answer").is_empty()
                    && c["stage"] != "dropped"
            }
            "here" => !run.is_empty() && arr(c, "links").iter().any(|l| l["run"] == run),
            _ => true,
        }
}
fn relation_options(c: &Value) -> Vec<(String, String)> {
    let mut rows = vec![];
    for l in arr(c, "links") {
        rows.push((
            format!(
                "{} · {} · {}",
                short(text(l, "run")),
                text(l, "role"),
                short(text(l, "attempt"))
            ),
            format!("links:{}", rows.len()),
        ));
    }
    for (i, d) in arr(c, "depends").iter().enumerate() {
        rows.push((
            format!(
                "{} · {} · {}",
                label(text(d, "gate")),
                short(text(d, "id")),
                short(text(d, "run"))
            ),
            format!("depends:{i}"),
        ));
    }
    for (i, id) in arr(c, "references").iter().enumerate() {
        rows.push((
            format!(
                "{} · {}",
                label("reference"),
                short(id.as_str().unwrap_or(""))
            ),
            format!("references:{i}"),
        ));
    }
    rows
}
impl Panel {
    fn row(&self) -> Reply<&Value> {
        arr(&self.board, "cards")
            .iter()
            .find(|r| r["card"]["id"] == self.id)
            .ok_or(BAD.into())
    }
    fn call(&mut self, op: &str, args: &[&str]) -> Reply<String> {
        let mut values = vec![op, self.project.as_str()];
        if op != "view" {
            values.push(text(&self.board, "revision"));
        }
        values.extend_from_slice(args);
        let raw = dd_client::call("board", &values).map_err(message)?;
        if op == "export" {
            return Ok(raw);
        }
        let fresh: Value = serde_json::from_str(&raw).map_err(|_| BAD)?;
        if !text(&fresh, "selected").is_empty() {
            self.id = text(&fresh, "selected").into();
        }
        self.board = fresh;
        self.mode = if self.row().is_ok() {
            Mode::Card
        } else {
            Mode::List
        };
        Ok(String::new())
    }
    fn run_links(&self) -> Vec<(String, String)> {
        let mut rows = vec![];
        for r in arr(&self.board, "runs") {
            let id = text(r, "id");
            let caption = format!(
                "{} · {} {} {}",
                short(id),
                text(r, "name"),
                text(r, "state"),
                text(r, "bot")
            );
            rows.push((caption.clone(), json!({"run":id}).to_string()));
            for role in arr(r, "roles") {
                if rows.len() >= 500 {
                    break;
                }
                rows.push((
                    format!(
                        "{} ↳ {} · {}",
                        caption,
                        text(role, "label"),
                        short(text(role, "attempt"))
                    ),
                    json!({"run":id,"role":role["id"],"attempt":role["attempt"]}).to_string(),
                ));
            }
            if rows.len() >= 500 {
                break;
            }
        }
        rows
    }
    fn relations(&self) -> Vec<(String, String)> {
        let mut rows = vec![];
        for r in arr(&self.board, "cards") {
            let c = &r["card"];
            let id = text(c, "id");
            if id == text(&self.draft, "id") {
                continue;
            }
            let title = text(c, "title");
            rows.push((format!("{} · {title}", short(id)), format!("{id}:")));
            for l in arr(c, "links") {
                let run = text(l, "run");
                let key = format!("{id}:{run}");
                if !rows.iter().any(|(_, v)| v == &key) {
                    rows.push((format!("{} · {title} / {}", short(id), short(run)), key));
                }
            }
        }
        rows.truncate(500);
        rows
    }
    fn edit(&self) -> Page {
        let mut q = Page::new(
            tr("결정·업무 편집", "Edit work item"),
            tr(
                "답변은 보드에만 남습니다. 실행 중인 질문은 해당 실행에서 따로 답하세요. 카드 변경 시 연결한 기억은 재승인이 필요합니다.",
                "Answers stay on the board. Reply separately to active runs. Updating a card revokes its memory binding.",
            ),
        );
        let c = &self.draft;
        q.choice(
            tr("유형", "Kind"),
            text(c, "kind"),
            &opts(&["topic", "ticket"]),
        );
        q.choice(
            tr("상태", "Stage"),
            text(c, "stage"),
            &opts(&["open", "research", "doing", "confirm", "done", "dropped"]),
        );
        for (key, title, kind) in [
            ("title", tr("제목", "Title"), 'e'),
            ("owner", tr("담당자", "Owner"), 'e'),
            ("body", tr("메모", "Notes"), 'm'),
            ("decision", tr("결론", "Conclusion"), 'm'),
            ("reason", tr("선택 근거", "Rationale"), 'm'),
            ("criteria", tr("완료 조건", "Acceptance criteria"), 'm'),
            ("question", tr("확인할 질문", "Open question"), 'm'),
            ("answer", tr("답변", "Answer"), 'm'),
        ] {
            q.entry(title, kind, text(c, key));
        }
        q.btn(
            tr("근거 · 선행 조건", "Evidence & prerequisites"),
            "pb.links",
        );
        q.btn(tr("카드 저장", "Save item"), "pb.save");
        q.btn(tr("취소", "Cancel"), "pb.list");
        q
    }
    fn links(&self) -> Page {
        let selected = relation_options(&self.draft);
        let mut q = Page::new(
            tr("근거 · 선행 조건", "Evidence & prerequisites"),
            format!(
                "{}\n\n{}",
                tr(
                    "검사·리뷰·적용 조건은 선행 카드의 실행을 선택하세요. 봇 실행과 로컬 자료가 연결되면 로컬 전용입니다. 변경은 카드 저장 시 반영됩니다.",
                    "Select a run on the parent item for check, review or apply gates. Bot runs and private inputs enforce local-only handling. Save the card to commit changes."
                ),
                selected
                    .iter()
                    .map(|v| v.0.as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        );
        let choices = self.run_links();
        let candidates = self.relations();
        let none = (tr("선택 안 함", "None").into(), String::new());
        let add = |v: &[(String, String)]| {
            std::iter::once(none.clone())
                .chain(v.iter().cloned())
                .collect::<Vec<_>>()
        };
        q.choice(
            tr("실행 · 역할 시도 · 봇", "Run · role attempt · bot"),
            "",
            &add(&choices[..choices.len().min(499)]),
        );
        if !choices.is_empty() {
            q.btn(tr("이 실행 연결", "Link run"), "pb.link");
        }
        q.choice(
            tr("선행 카드 · 실행", "Prerequisite · run"),
            "",
            &add(&candidates[..candidates.len().min(499)]),
        );
        q.choice(
            tr("관계", "Requirement"),
            "reference",
            &opts(&["reference", "decision", "checked", "reviewed", "applied"]),
        );
        if !candidates.is_empty() {
            q.btn(tr("관계 추가", "Add relation"), "pb.depend");
        }
        q.choice(tr("해제할 연결", "Remove relation"), "", &add(&selected));
        if !selected.is_empty() {
            q.btn(tr("연결 해제", "Unlink"), "pb.unlink");
        }
        if self.draft["localOnly"] != true {
            q.btn(tr("로컬 전용으로 제한", "Mark local only"), "pb.private");
        }
        q.btn(tr("카드 편집으로", "Back to edit"), "pb.back");
        q
    }
}
impl State {
    fn decision_targets(&self, row: &Value) -> Vec<(String, String)> {
        self.draft
            .nodes
            .iter()
            .enumerate()
            .filter(|(i, n)| {
                n.agent()
                    && self.draft.can_bind_material(*i, 3)
                    && arr(row, "roles").iter().any(|r| r == &n.kind)
                    && n.detail["memoryIdsMode"] != "empty"
                    && (n.detail["inheritance"] != "empty"
                        || matches!(text(&n.detail, "memoryIdsMode"), "inherit" | "replace"))
            })
            .map(|(i, n)| {
                (
                    format!("{} · {} · {}", n.name, n.provider, self.draft.node_id(i)),
                    i.to_string(),
                )
            })
            .collect()
    }
    pub(super) fn board_page(&self) -> Page {
        let p = &self.decisions;
        let cards = arr(&p.board, "cards");
        if p.mode == Mode::Edit {
            return p.edit();
        }
        if p.mode == Mode::Links {
            return p.links();
        }
        if matches!(p.mode, Mode::Card | Mode::Pin)
            && let Ok(r) = p.row()
        {
            let c = &r["card"];
            if p.mode == Mode::Pin {
                let mut q = Page::new(
                    tr("기억 고정 검토", "Review memory pin"),
                    format!(
                        "{}\n\n{}\n{}\n\n{}",
                        tr(
                            "확정 결론만 이 프로젝트의 허용한 로컬 역할에 연결합니다. 새로 고정하면 기존 연결은 무효가 됩니다.",
                            "Only this decision may be linked to the chosen local role in this project. Re-pinning revokes older links."
                        ),
                        text(c, "title"),
                        text(c, "decision"),
                        text(c, "reason")
                    ),
                );
                q.choice(
                    tr("허용 역할", "Allowed role"),
                    "plan",
                    &opts(&["plan", "code", "test", "review"]),
                );
                q.entry(
                    tr("유효 시간 · 1~8760", "Lifetime · 1–8760 hours"),
                    'e',
                    "168",
                );
                q.confirm(
                    tr("이 결론 고정", "Pin decision"),
                    "pb.pin",
                    tr(
                        "선택한 로컬 역할에만 고정할까요?",
                        "Pin for the selected local role only?",
                    ),
                );
                q.btn(tr("취소", "Cancel"), "pb.card");
                return q;
            }
            let ready = arr(r, "blocked").is_empty();
            let closed = c["stage"] == "done" && ready;
            let mut body = format!(
                "{} · {} · {} · {}  {}\n{}\n",
                label(text(c, "kind")),
                label(text(c, "stage")),
                text(c, "owner"),
                short(text(c, "id")),
                if c["localOnly"] == true {
                    tr("로컬 전용", "Local only")
                } else {
                    ""
                },
                text(c, "title")
            );
            for (name, key) in [
                (tr("메모", "Notes"), "body"),
                (tr("질문", "Question"), "question"),
                (tr("답변", "Answer"), "answer"),
                (tr("결론", "Decision"), "decision"),
                (tr("근거", "Rationale"), "reason"),
                (tr("완료 조건", "Criteria"), "criteria"),
            ] {
                if !text(c, key).is_empty() {
                    body.push_str(&format!("\n{name}   {}\n", text(c, key)));
                }
            }
            for reason in arr(r, "blocked") {
                body.push_str(&format!("\n⚠ {}", reason.as_str().unwrap_or("")));
            }
            for (candidate, _) in relation_options(c) {
                body.push_str(&format!("\n↳ {candidate}"));
            }
            for old in arr(r, "history").iter().rev() {
                body.push_str(&format!(
                    "\n\n{}   {} · {}\n{}   {}   {}",
                    old["at"],
                    label(text(old, "stage")),
                    text(old, "title"),
                    text(old, "decision"),
                    text(old, "reason"),
                    text(old, "answer")
                ));
            }
            let mut q = Page::new(tr("결정 기록", "Decision record"), body);
            q.btn(tr("편집", "Edit"), "pb.edit");
            if closed {
                if c["kind"] == "topic" {
                    q.btn(
                        tr("후속 작업 만들기", "Create dependent task"),
                        "pb.promote",
                    );
                }
                q.confirm(tr("Markdown 내보내기","Export Markdown"),"pb.export",tr("제목·결론·완료 조건만 이 PC의 사용자 데이터 폴더에 저장할까요?","Export only the title, decision and criteria into your private data folder?"));
                if c["localOnly"] != true {
                    q.btn(tr("기억 고정 검토", "Review memory"), "pb.pin_review");
                }
                if !text(r, "pin").is_empty() {
                    let allowed = arr(r, "roles")
                        .iter()
                        .map(|s| label(s.as_str().unwrap_or("")))
                        .collect::<Vec<_>>()
                        .join(", ");
                    q.body.insert_str(
                        0,
                        &format!(
                            "{} · {allowed} · {} {}\n\n",
                            tr("허용한 로컬 역할", "Local roles"),
                            tr("만료 시각 (Unix)", "Expires (Unix)"),
                            r["expires"]
                        ),
                    );
                    let targets = self.decision_targets(r);
                    if !targets.is_empty() {
                        q.choice(
                            tr("다음 실행의 로컬 역할", "Local role in next run"),
                            "",
                            &targets,
                        );
                        q.confirm(tr("초안에 기억 연결","Link to draft"),"pb.attach",tr("표시한 결론을 이 로컬 역할에 연결할까요? 실행은 별도입니다.","Bind this decision to this local role? The workflow is started separately."));
                    } else {
                        q.body.push_str(tr(
                            "\n허용한 로컬 역할을 먼저 구성하세요.",
                            "\nConfigure an eligible local role first.",
                        ));
                    }
                }
            }
            if !text(r, "pin").is_empty() {
                q.btn(tr("기억 해제", "Revoke memory"), "pb.unpin");
            }
            q.btn(tr("시작 가능한 작업", "Ready work"), "pb.ready");
            q.btn(tr("카드 목록", "All items"), "pb.list");
            q.btn(tr("새로고침", "Refresh"), "pb.refresh");
            q.btn(tr("캔버스", "Canvas"), "home");
            return q;
        }
        let rows = cards
            .iter()
            .filter(|r| matches(r, &p.query, &p.filter, &self.runner.snap.run))
            .map(|r| {
                let c = &r["card"];
                let mark = if arr(r, "blocked").is_empty() {
                    "·"
                } else {
                    "⚠"
                };
                (
                    format!(
                        "{mark} {} · {}  {}  {}",
                        label(text(c, "kind")),
                        label(text(c, "stage")),
                        text(c, "title"),
                        text(c, "owner")
                    ),
                    text(c, "id").to_string(),
                )
            })
            .collect::<Vec<_>>();
        let mut q = Page::new(
            tr("프로젝트 결정 · 업무", "Project decisions & tasks"),
            format!(
                "{}\n{} / {}\n\n{}",
                p.project,
                rows.len(),
                cards.len(),
                rows.iter()
                    .map(|r| r.0.as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        );
        q.entry(tr("검색", "Search"), 'e', &p.query);
        q.choice(
            tr("필터", "Filter"),
            &p.filter,
            &opts(&[
                "all", "question", "blocked", "done", "ticket", "ready", "here",
            ]),
        );
        q.btn(tr("검색 · 필터", "Search & filter"), "pb.filter");
        if !rows.is_empty() {
            q.choice(tr("카드", "Item"), &p.id, &rows);
            q.btn(tr("카드 열기", "Open item"), "pb.open");
        }
        q.btn(tr("새 논의", "New topic"), "pb.new");
        q.btn(tr("새 업무", "New task"), "pb.ticket");
        q.btn(tr("새로고침", "Refresh"), "pb.refresh");
        q.btn(tr("캔버스", "Canvas"), "home");
        q
    }
    pub(super) fn board_action(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        if cmd == "n38" {
            if self.project.dir.is_empty() {
                self.screen = Screen::Open;
                return Err("보드에 사용할 작업 폴더를 먼저 여세요.".into());
            }
            let mut p = Panel {
                project: self.project.dir.clone(),
                ..Panel::default()
            };
            p.call("view", &[])?;
            self.decisions = p;
            self.screen = Screen::Decisions;
            return Ok(());
        }
        if self.decisions.project != self.project.dir {
            return Err(BAD.into());
        }
        let f = |i: usize| args.get(i).map(|s| s.trim()).ok_or(BAD);
        let p = &mut self.decisions;
        match cmd {
            "pb.refresh" => {
                let list = p.mode == Mode::List;
                p.call("view", &[])?;
                if list {
                    p.mode = Mode::List;
                }
            }
            "pb.filter" => {
                p.query = f(0)?.into();
                p.filter = f(1)?.into();
                p.mode = Mode::List;
            }
            "pb.list" | "pb.ready" => {
                p.query.clear();
                p.filter = if cmd == "pb.ready" { "ready" } else { "all" }.into();
                p.mode = Mode::List;
            }
            "pb.open" => {
                p.id = f(2)?.into();
                p.row()?;
                p.mode = Mode::Card;
            }
            "pb.card" => p.mode = Mode::Card,
            "pb.new" | "pb.ticket" => {
                p.draft = json!({"kind":if cmd=="pb.ticket"{"ticket"}else{"topic"},"stage":"open","localOnly":self.draft.local_only,"links":[],"depends":[],"references":[]});
                p.mode = Mode::Edit;
            }
            "pb.promote" => {
                let c = &p.row()?["card"];
                p.draft = json!({"kind":"ticket","stage":"open","title":c["title"],"body":c["decision"],"criteria":c["criteria"],"localOnly":c["localOnly"],"links":[],"references":[],"depends":[{"id":p.id,"gate":"decision"}]});
                p.mode = Mode::Edit;
            }
            "pb.edit" => {
                p.draft = p.row()?["card"].clone();
                p.mode = Mode::Edit;
            }
            "pb.save" | "pb.links" if p.mode == Mode::Edit => {
                for (i, key) in [
                    "kind", "stage", "title", "owner", "body", "decision", "reason", "criteria",
                    "question", "answer",
                ]
                .iter()
                .enumerate()
                {
                    p.draft[*key] = json!(f(i)?);
                }
                if cmd == "pb.save" {
                    p.call("put", &[&p.draft.to_string()])?;
                } else {
                    p.mode = Mode::Links;
                }
            }
            "pb.private" => p.draft["localOnly"] = true.into(),
            "pb.link" => {
                let key = f(0)?;
                if !p.run_links().iter().any(|r| r.1 == key) {
                    return Err(BAD.into());
                }
                p.draft["links"]
                    .as_array_mut()
                    .ok_or(BAD)?
                    .push(serde_json::from_str(key).map_err(|_| BAD)?);
            }
            "pb.depend" => {
                let key = f(1)?;
                if !p.relations().iter().any(|r| r.1 == key) {
                    return Err(BAD.into());
                }
                let (id, run) = key.split_once(':').ok_or(BAD)?;
                let gate = f(2)?;
                let (field, value) = if gate == "reference" {
                    ("references", json!(id))
                } else {
                    if gate != "decision" && run.is_empty() {
                        return Err("선행 카드에 연결된 실행을 선택하세요.".into());
                    }
                    (
                        "depends",
                        json!({"id":id,"run":if gate=="decision"{""}else{run},"gate":gate}),
                    )
                };
                p.draft[field].as_array_mut().ok_or(BAD)?.push(value);
            }
            "pb.unlink" => {
                let key = f(3)?;
                if !relation_options(&p.draft).iter().any(|r| r.1 == key) {
                    return Err(BAD.into());
                }
                let (field, i) = key.split_once(':').ok_or(BAD)?;
                p.draft[field]
                    .as_array_mut()
                    .ok_or(BAD)?
                    .remove(i.parse().map_err(|_| BAD)?);
            }
            "pb.back" => p.mode = Mode::Edit,
            "pb.pin_review" => p.mode = Mode::Pin,
            "pb.pin" => {
                p.call("pin", &[&p.id.clone(), f(0)?, f(1)?])?;
            }
            "pb.unpin" => {
                p.call("unpin", &[&p.id.clone()])?;
            }
            "pb.export" => {
                self.notice = p.call("export", &[&p.id.clone()])?;
            }
            "pb.attach" => {
                let key = f(0)?;
                let expected = p.row()?.clone();
                p.call("view", &[])?;
                if &expected != p.row()?
                    || text(&expected, "pin").is_empty()
                    || !arr(&expected, "blocked").is_empty()
                {
                    return Err(BAD.into());
                }
                if !self.decision_targets(&expected).iter().any(|r| r.1 == key) {
                    return Err(BAD.into());
                }
                let i = key.parse::<usize>().map_err(|_| BAD)?;
                let mut next = self.draft.clone();
                let n = &mut next.nodes[i];
                let mut ids = arr(&n.detail, "memoryIds").to_vec();
                if !ids.contains(&expected["pin"]) {
                    ids.push(expected["pin"].clone());
                }
                n.detail["memoryIds"] = json!(ids);
                n.detail.as_object_mut().ok_or(BAD)?.remove("snapshot");
                self.change(next)?;
                self.selection = vec![i];
                self.screen = Screen::Full;
            }
            _ => return Err(BAD.into()),
        }
        Ok(())
    }
}
