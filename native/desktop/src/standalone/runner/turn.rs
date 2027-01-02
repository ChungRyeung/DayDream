use super::{INVALID, Reply, Runner, Tab, call, displayable};
use crate::standalone::ui::Page;
use serde_json::Value;
use std::fmt::Write;
#[derive(Default)]
pub(super) struct Panel {
    goal: String,
    catalog: Value,
    detail: Value,
    plan: Value,
}
fn tr(ko: &'static str, en: &'static str) -> &'static str {
    if crate::prefs::english() { en } else { ko }
}
fn list(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn s(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn parse(raw: String) -> Reply<Value> {
    serde_json::from_str(&displayable(raw)?).map_err(|_| INVALID.into())
}
fn join(v: &Value) -> String {
    list(v)
        .iter()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join(", ")
}
fn links(v: &Value) -> String {
    list(v)
        .iter()
        .map(|row| {
            format!(
                "{} → {} · {}",
                s(&row["source"]),
                s(&row["target"]),
                s(&row["mode"])
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}
impl Runner {
    pub(super) fn turn_page(&self) -> Page {
        let p = &self.turn;
        let mut q = Page::new(tr("연속 작업 · 컨텍스트", "Turn context"), String::new());
        if !p.plan.is_null() {
            let doc = &p.plan;
            q.body = format!(
                "{}\n{}\n\n{} {}\n{}\n{}",
                tr("공통 지시", "Shared input"),
                s(&doc["goal"]),
                tr("제외", "Excluded"),
                join(&doc["excluded"]),
                links(&doc["basket"]),
                tr(
                    "텍스트와 파일 용량은 UTF-8 기준입니다. 실행 중 생성될 결과와 도구 지시는 포함하지 않습니다.",
                    "UTF-8 sizes exclude future results and tool prompts."
                )
            );
            for role in list(&doc["roles"]) {
                let _ = write!(
                    q.body,
                    "\n\n{} · {} · {}\n{} {} B · {} {} B · {} {} B\n{}\n{}\n{}",
                    s(&role["label"]),
                    s(&role["id"]),
                    s(&role["provider"]),
                    tr("지시·맥락", "Context"),
                    role["bytes"],
                    tr("현재 파일", "Project"),
                    role["current"],
                    tr("분기 파일", "Fork"),
                    role["fork"],
                    join(&role["paths"]),
                    s(&role["instruction"]),
                    s(&role["context"])
                );
            }
            q.confirm(
                tr("현재 원본에서 시작", "New from project"),
                "rt.turn_next",
                tr(
                    "현재 원본에서 새 실행을 만들까요? AI 호출은 별도입니다.",
                    "Start a separate run from project files? Models require a separate action.",
                ),
            );
            q.confirm(tr("사본에서 분기","Fork draft"),"rt.turn_fork",tr("현재 사본과 표시한 자료를 새 실행에 이어갈까요? 검토와 승인은 이어받지 않습니다.","Copy the working files and reviewed context into a new run? Checks and approval are not reused."));
            q.btn(tr("첨부 수정", "Edit attachments"), "rt.turn_back");
        } else if !p.detail.is_null() {
            let v = &p.detail;
            q.body = format!(
                "{} · {}\n{} B → {} B\n{}\n{}\n\n{}\n{}",
                s(&v["title"]),
                s(&v["id"]),
                v["bytes"],
                v["after"],
                tr("압축 미리보기", "Condensed excerpt"),
                s(&v["summary"]),
                tr("원문", "Original"),
                s(&v["original"])
            );
            let recipients = list(&v["roles"])
                .iter()
                .map(|id| {
                    let label = self
                        .snap
                        .steps
                        .iter()
                        .find(|n| n.id == s(id))
                        .map_or("", |n| n.label.as_str());
                    (format!("{label} · {}", s(id)), s(id).to_string())
                })
                .collect::<Vec<_>>();
            if !recipients.is_empty() && p.catalog["local"] == true {
                q.choice(tr("받을 역할", "Recipient"), "", &recipients);
                q.choice(
                    tr("전달 범위", "Include"),
                    "summary",
                    &[
                        (tr("압축", "Condensed").into(), "summary".into()),
                        (tr("전체", "Full").into(), "full".into()),
                    ],
                );
                q.btn(tr("첨부", "Attach"), "rt.turn_attach");
                q.btn(tr("이 역할에서 제외", "Detach"), "rt.turn_detach");
            }
            q.btn(tr("목록", "Sources"), "rt.turn_back");
        } else {
            let doc = &p.catalog;
            q.body = format!(
                "{}\n{}\n\n{}\n{}\n\n{} {}",
                tr("현재 역할에 전달된 자료", "Received this turn"),
                links(&doc["delivered"]),
                tr("다음 턴 첨부", "Next turn"),
                links(&doc["basket"]),
                tr("제외", "Excluded"),
                join(&doc["excluded"])
            );
            q.body.push_str(if doc["local"]==true{
                tr("\n직접 첨부하면 자동 상속 대신 지정한 역할에만 전달됩니다. 같은 내용은 한 번만 보냅니다.","\nExplicit attachments replace automatic history. Each selected role receives a single copy.")
            }else{tr("\n혼합 팀에서는 비공개 기록을 자동 전달하지 않습니다. 승인한 프로젝트 기억은 역할 설정에서 고르세요.","\nPrivate history is withheld from mixed teams. Choose reviewed project memory in role settings.")});
            let choices = list(&doc["sources"])
                .iter()
                .map(|row| {
                    let key = s(&row["id"]);
                    (
                        format!(
                            "{}  {} · {} B · {}",
                            key.chars().take(8).collect::<String>(),
                            s(&row["title"]),
                            row["bytes"],
                            s(&row["preview"])
                        ),
                        key.to_owned(),
                    )
                })
                .collect::<Vec<_>>();
            q.entry(tr("다음 지시", "Next instruction"), 'm', &p.goal);
            if !choices.is_empty() {
                q.choice(tr("근거 · 출처", "Source"), "", &choices);
                q.btn(tr("원문과 압축 비교", "Compare excerpt"), "rt.turn_detail");
            }
            if !list(&doc["basket"]).is_empty() {
                q.btn(tr("첨부 비우기", "Clear attachments"), "rt.turn_clear");
            }
            q.btn(tr("역할별 연결 내용", "Preview by role"), "rt.turn_plan");
        }
        q.btn(tr("세션 관리", "Session"), "rt.desk");
        q
    }
    pub(super) fn turn_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let val = |i: usize| args.get(i).map(String::as_str).ok_or(INVALID);
        let id = self.snap.run.clone();
        let current = self.tab == Tab::Turn;
        let mut goal = self.turn.goal.clone();
        let mut catalog = self.turn.catalog.clone();
        let mut detail = Value::Null;
        let mut plan = Value::Null;
        match cmd {
            "rt.turn_open" | "rt.turn_sources" | "rt.turn_back" => {
                if cmd == "rt.turn_sources" {
                    goal = val(0)?.to_string()
                }
                catalog = parse(call("session", &["sources", &id])?)?;
            }
            "rt.turn_detail" if current => {
                goal = val(0)?.into();
                detail = parse(call("session", &["source", &id, val(1)?])?)?;
            }
            "rt.turn_attach" | "rt.turn_detach" if current => {
                let source = &self.turn.detail;
                let op = if cmd == "rt.turn_attach" {
                    vec![
                        "attach",
                        &id,
                        s(&source["id"]),
                        val(0)?,
                        val(1)?,
                        s(&source["stamp"]),
                    ]
                } else {
                    vec!["detach", &id, s(&source["id"]), val(0)?]
                };
                catalog = parse(call("session", &op)?)?;
            }
            "rt.turn_clear" if current => {
                goal = val(0)?.into();
                catalog = parse(call("session", &["clear-sources", &id])?)?;
            }
            "rt.turn_plan" => {
                goal = val(0)?.into();
                plan = parse(call("session", &["compose", &id, &goal])?)?;
            }
            "rt.turn_next" | "rt.turn_fork" if current => {
                let stamp = self.turn.plan["stamp"].as_str().ok_or(INVALID)?;
                let next = if cmd == "rt.turn_next" {
                    "next"
                } else {
                    "fork"
                };
                let child = call("session", &[next, &id, &goal, stamp])?;
                self.open(&child)?;
                return Ok(String::new());
            }
            _ => return Err(INVALID.into()),
        }
        self.view(Tab::Turn);
        self.turn = Panel {
            goal,
            catalog,
            detail,
            plan,
        };
        Ok(String::new())
    }
}
