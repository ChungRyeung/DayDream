//! One revision-bound bot inbox for both native UIs. Only the PC renders
//! memory, assignments, paths and history; until commit all edits are proposals.
use super::*;
use serde_json::{Value, json};

#[derive(Clone, Copy, Default)]
enum Pane {
    #[default]
    Tasks,
    Create,
    Rules,
    AddRule,
    Memory,
    History,
}
struct Proposal {
    op: String,
    payload: String,
    token: String,
    preview: String,
}
#[derive(Default)]
pub(in super::super) struct Desk {
    data: Value,
    page: Pane,
    proposal: Option<Proposal>,
}
fn value(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn records(v: &Value) -> &[Value] {
    v.as_array().map(Vec::as_slice).unwrap_or_default()
}
fn choices(q: &mut Page, name: &str, options: &[(&str, &str)]) {
    q.choice(
        name,
        "",
        &options
            .iter()
            .map(|(a, b)| (a.to_string(), b.to_string()))
            .collect::<Vec<_>>(),
    );
}
fn short(s: &str) -> String {
    s.chars()
        .take(60)
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect()
}
fn access(q: &mut Page, question: bool) {
    choices(
        q,
        "기기 공유",
        &[
            ("PC 전용", "pc"),
            (
                if question {
                    "관리 기기에서 질문에 응답"
                } else {
                    "관리 기기에서 중지·재개"
                },
                "mobile",
            ),
        ],
    )
}
impl Desk {
    fn load(name: &str) -> Reply<Self> {
        let raw = displayable(call("bot", &["desk", name, "view"])?)?;
        let data: Value = serde_json::from_str(&raw).map_err(|_| INVALID)?;
        if value(&data["version"]).len() != 64 {
            return Err(INVALID.into());
        }
        Ok(Self {
            data,
            ..Default::default()
        })
    }
    fn propose(&mut self, name: &str, op: &str, body: Value) -> Reply<()> {
        let payload = body.to_string();
        let raw = displayable(call(
            "bot",
            &[
                "desk",
                name,
                "preview",
                value(&self.data["version"]),
                op,
                &payload,
            ],
        )?)?;
        let (token, preview) = raw.split_once('\n').ok_or(INVALID)?;
        if token.len() != 64 || !token.bytes().all(|x| x.is_ascii_hexdigit()) {
            return Err(INVALID.into());
        }
        self.proposal = Some(Proposal {
            op: op.into(),
            payload,
            token: token.into(),
            preview: preview.into(),
        });
        Ok(())
    }
    pub(super) fn page(&self, name: &str) -> Page {
        if let Some(v) = &self.proposal {
            let mut q = Page::new(
                "봇 변경 검토",
                format!(
                    "{}\n\n업무와 규칙을 새로 공유하거나 기억을 변경하면 해당 봇은 기기별로 다시 공유해야 합니다.",
                    v.preview
                ),
            );
            q.confirm(
                "확인 후 진행",
                "rt.bot.commit",
                "표시된 봇 설정과 범위로 진행할까요? 원본 적용은 별도 승인합니다.",
            );
            q.btn("취소", "rt.bot.back");
            return q;
        }
        let d = &self.data;
        let tasks = records(&d["tasks"]);
        let task_label = |t: &Value| {
            format!(
                "{} · {} → {} · {}",
                short(value(&t["goal"])),
                short(value(&t["step"])),
                value(&t["owner"]),
                value(&t["state"])
            )
        };
        let task_choices = tasks
            .iter()
            .map(|t| (task_label(t), value(&t["id"]).into()))
            .collect::<Vec<_>>();
        let task_for = |id: &Value| {
            tasks
                .iter()
                .find(|t| t["id"] == *id)
                .map(task_label)
                .unwrap_or_default()
        };
        let rules = records(&d["rules"]);
        let state = |r: &Value| {
            if r["reviewed"] != true {
                "재승인 필요"
            } else if r["enabled"] == true {
                "활성"
            } else {
                "중지"
            }
        };
        let mut q = match self.page {
            Pane::Tasks => {
                let mut rows = vec![format!(
                    "{name} · 업무 {} · 규칙 {}\n{}",
                    tasks.len(),
                    rules.len(),
                    value(&d["scope"])
                )];
                for t in tasks {
                    let run = value(&t["run"]);
                    rows.push(task_label(t));
                    if !value(&t["after"]).is_empty() {
                        rows.push(format!("  선행 업무  {}", task_for(&t["after"])));
                    }
                    if !value(&t["question"]).is_empty() {
                        rows.push(format!(
                            "  질문  {}\n  답변  {}",
                            value(&t["question"]),
                            value(&t["answer"])
                        ));
                    }
                    if !run.is_empty() {
                        rows.push(format!("  실행  {run}"));
                    }
                    let questions = records(&t["questions"])
                        .iter()
                        .map(value)
                        .collect::<Vec<_>>();
                    if !questions.is_empty() {
                        rows.push(format!("  실행에서 답변  {}", questions.join(", ")));
                    }
                    for usage in records(&t["usage"]) {
                        rows.push(format!(
                            "  {} {} · 입력 {} · 출력 {} 토큰",
                            value(&usage[0]),
                            value(&usage[1]),
                            usage[2],
                            usage[3]
                        ));
                    }
                }
                if tasks.is_empty() {
                    rows.push("목표를 등록하고 담당 역할을 지정하세요. 질문을 남기면 답변을 받을 때까지 대기합니다.".into())
                }
                let mut q = Page::new("개인 봇 · 업무함", rows.join("\n"));
                q.btn("목표 · 단계 추가", "rt.bot.create-task");
                q.btn("자동화 규칙", "rt.bot.rules");
                q.btn("기억 · 복원", "rt.bot.versions");
                q.btn("대화 · 실행 이력", "rt.bot.history");
                if !tasks.is_empty() {
                    q.choice("목표 · 담당", "", &task_choices);
                    q.entry("답변 또는 메모", 'm', "");
                    q.btn("답변 검토", "rt.bot.answer");
                    q.btn("메모 검토", "rt.bot.message");
                    q.btn("실행 · 재실행 검토", "rt.bot.run");
                    q.btn("최근 실행 열기", "rt.bot.open-run");
                    q.btn("중지 · 재개 검토", "rt.bot.toggle-task");
                    q.btn("실행 취소 검토", "rt.bot.stop");
                }
                q.btn("새로고침", "rt.bot.reload");
                q.btn("봇 목록", "rt.bots");
                return q;
            }
            Pane::Create => {
                let mut q = Page::new(
                    "목표 · 단계 추가",
                    format!(
                        "{name}\n선행 업무를 지정하면 완료 또는 적용 후 진행합니다. 관리 기기에 허용한 질문만 휴대폰에 표시합니다."
                    ),
                );
                q.entry("장기 목표", 'e', "");
                q.entry("이번 단계", 'm', "");
                q.choice(
                    "담당 역할",
                    "",
                    &records(&d["owners"])
                        .iter()
                        .map(|n| {
                            (
                                format!(
                                    "{} · {} · {}",
                                    value(&n["label"]),
                                    value(&n["id"]),
                                    value(&n["provider"])
                                ),
                                value(&n["id"]).into(),
                            )
                        })
                        .collect::<Vec<_>>(),
                );
                let mut before = vec![("없음".into(), "-".into())];
                before.extend(task_choices);
                q.choice("선행 업무", "-", &before);
                q.entry("질문 · 선택", 'm', "");
                access(&mut q, true);
                q.btn("업무 검토", "rt.bot.task");
                q
            }
            Pane::Rules => {
                let mut rows = vec![format!(
                    "{name}\n기본 예약과 함께 최대 16개의 추가 규칙을 등록할 수 있습니다. 날짜별 한도와 동시 실행 제한은 공유합니다."
                )];
                for r in rules {
                    rows.push(format!(
                        "{} · {} · {}\n{}분 {} {} · {} {} · {} · {}\n최근 결과  {}",
                        task_for(&r["task"]),
                        value(&r["trigger"]),
                        state(r),
                        r["minutes"],
                        value(&r["cron"]),
                        value(&r["zone"]),
                        value(&r["repo"]),
                        value(&r["event"]),
                        value(&r["condition"]),
                        if r["mobile"] == true {
                            "관리 기기"
                        } else {
                            "PC"
                        },
                        value(&r["last"])
                    ));
                }
                let mut q = Page::new("개인 봇 · 자동화 규칙", rows.join("\n\n"));
                if !tasks.is_empty() {
                    q.btn("추가 규칙 만들기", "rt.bot.create-rule");
                }
                if !rules.is_empty() {
                    q.choice(
                        "규칙",
                        "",
                        &rules
                            .iter()
                            .map(|r| {
                                (
                                    format!(
                                        "{} · {} · {}",
                                        value(&r["trigger"]),
                                        task_for(&r["task"]),
                                        state(r)
                                    ),
                                    value(&r["id"]).into(),
                                )
                            })
                            .collect::<Vec<_>>(),
                    );
                    q.btn("규칙 중지 · 재개", "rt.bot.toggle-rule");
                    q.btn("규칙 재승인", "rt.bot.reapprove");
                    q.btn("규칙 삭제 검토", "rt.bot.remove-rule");
                }
                q.btn("전체 예약 중지", "rt.bot.pause-all");
                q.btn("새로고침", "rt.bot.reload");
                q
            }
            Pane::AddRule => {
                let mut q = Page::new(
                    "추가 규칙 만들기",
                    format!(
                        "{name}\nGitHub는 5분 이상 간격으로 공개 저장소의 최근 이벤트를 확인합니다. 최초 조회는 기준만 저장합니다. 전송 대상과 비용을 다음 화면에서 확인하세요."
                    ),
                );
                q.choice("업무", "", &task_choices);
                choices(
                    &mut q,
                    "실행 조건",
                    &[
                        ("시간 간격", "every"),
                        ("파일 변경", "changed"),
                        ("Cron", "cron"),
                        ("GitHub 공개 이벤트", "github"),
                    ],
                );
                q.entry("간격(분)", 'e', "60");
                q.entry("Cron", 'e', "0 9 * * 1-5");
                q.entry("시간대", 'e', "Asia/Seoul");
                choices(
                    &mut q,
                    "이전 실행 결과",
                    &[
                        ("항상", "always"),
                        ("완료 · 적용", "success"),
                        ("실패 · 취소", "failed"),
                        ("검사 완료", "checked"),
                        ("적용 완료", "applied"),
                    ],
                );
                q.entry("소유자/저장소", 'e', "");
                choices(
                    &mut q,
                    "GitHub 이벤트",
                    &[
                        ("이슈 등록", "issue_opened"),
                        ("이슈 댓글", "issue_comment"),
                        ("PR 등록", "pull_opened"),
                        ("워크플로우 실패", "workflow_failure"),
                    ],
                );
                access(&mut q, false);
                q.btn("규칙 검토", "rt.bot.rule");
                q
            }
            Pane::Memory => {
                let versions = records(&d["versions"]);
                let mut q = Page::new(
                    "개인 봇 · 기억 기록",
                    format!(
                        "{name} · 이전 기억 {}개\n\n현재 기억\n{}",
                        versions.len(),
                        value(&d["memory"])
                    ),
                );
                q.entry("새 기억", 'm', value(&d["memory"]));
                q.btn("교체 검토", "rt.bot.memory");
                if !versions.is_empty() {
                    q.choice(
                        "이전 버전",
                        "",
                        &versions
                            .iter()
                            .rev()
                            .map(|v| {
                                (
                                    format!("{} · {}", v["at"], short(value(&v["text"]))),
                                    value(&v["id"]).into(),
                                )
                            })
                            .collect::<Vec<_>>(),
                    );
                    q.btn("복원 검토", "rt.bot.restore");
                }
                q
            }
            Pane::History => {
                let mut rows = vec![format!("{name} · 대화")];
                for m in records(&d["messages"]).iter().rev() {
                    rows.push(format!(
                        "{} · {} · {}\n{}",
                        m["at"],
                        task_for(&m["task"]),
                        value(&m["kind"]),
                        value(&m["text"])
                    ));
                }
                rows.push("실행 기록".into());
                let log = records(&d["log"]);
                for r in log.iter().rev() {
                    rows.push(format!(
                        "{} · {}\n{} → {}",
                        r["at"],
                        task_for(&r["task"]),
                        value(&r["reason"]),
                        value(&r["run"])
                    ));
                }
                let mut q = Page::new("개인 봇 · 대화와 실행", rows.join("\n"));
                if !log.is_empty() {
                    q.choice(
                        "실행",
                        "",
                        &log.iter()
                            .rev()
                            .map(|r| {
                                (
                                    format!("{} · {}", value(&r["run"]), task_for(&r["task"])),
                                    value(&r["run"]).into(),
                                )
                            })
                            .collect::<Vec<_>>(),
                    );
                    q.btn("실행 열기", "rt.bot.history-run");
                }
                q
            }
        };
        q.btn("업무함", "rt.bot.back");
        q
    }
}
fn draft(data: &Value, verb: &str, args: &[String]) -> Reply<(String, Value)> {
    let field = |i: usize| args.get(i).map(|s| s.trim()).ok_or(INVALID);
    let picked = |key: &str| {
        records(&data[key])
            .iter()
            .find(|v| args.first().is_some_and(|k| v["id"] == *k))
            .ok_or(INVALID)
    };
    let mut op = verb;
    let payload = match verb {
        "task" => {
            json!({"goal":field(0)?,"step":field(1)?,"owner":field(2)?,"after":field(3)?.trim_matches('-'),"question":field(4)?,"mobile":field(5)?=="mobile"})
        }
        "rule" => {
            let trigger = field(1)?;
            let mins = if trigger == "cron" {
                0
            } else {
                field(2)?.parse::<u64>().map_err(|_| INVALID)?
            };
            json!({"id":picked("tasks")?["id"],"trigger":trigger,"minutes":mins,"cron":if trigger=="cron"{field(3)?}else{""},
                "zone":if trigger=="cron"{field(4)?}else{""},"condition":field(5)?,
                "repo":if trigger=="github"{field(6)?}else{""},"event":if trigger=="github"{field(7)?}else{""},"mobile":field(8)?=="mobile"})
        }
        "memory" => json!({"text":field(0)?}),
        "restore" => json!({"id":field(1)?}),
        "answer" | "message" => json!({"id":picked("tasks")?["id"],"text":field(1)?}),
        "run" | "stop" => json!({"id":picked("tasks")?["id"]}),
        "toggle-task" => {
            let row = picked("tasks")?;
            op = if row["paused"] == true {
                "resume-task"
            } else {
                "pause-task"
            };
            json!({"id":row["id"]})
        }
        "toggle-rule" => {
            let row = picked("rules")?;
            op = if row["enabled"] == true {
                "pause-rule"
            } else {
                "resume-rule"
            };
            json!({"id":row["id"]})
        }
        "reapprove" | "remove-rule" => json!({"id":picked("rules")?["id"]}),
        "pause-all" => json!({}),
        _ => return Err(INVALID.into()),
    };
    Ok((op.into(), payload))
}
impl Runner {
    pub(super) fn inbox(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let verb = cmd.strip_prefix("rt.bot.").ok_or(INVALID)?;
        if matches!(verb, "desk" | "replace") {
            let name = args.first().ok_or(INVALID)?.trim();
            let mut desk = Desk::load(name)?;
            if verb == "replace" {
                desk.propose(name, "memory", json!({"text":args.get(4).ok_or(INVALID)?}))?;
                desk.page = Pane::Memory;
            }
            self.view(Tab::Bots);
            self.bot_name = name.into();
            self.settings_panel = Panel::Inbox(Box::new(desk));
            return Ok(String::new());
        }
        let Panel::Inbox(desk) = &mut self.settings_panel else {
            return Err(INVALID.into());
        };
        if verb == "back" {
            if desk.proposal.take().is_none() {
                desk.page = Pane::Tasks;
            }
        } else if verb == "commit" {
            let p = desk.proposal.take().ok_or(INVALID)?;
            let res = call(
                "bot",
                &[
                    "desk",
                    &self.bot_name,
                    "commit",
                    value(&desk.data["version"]),
                    &p.op,
                    &p.payload,
                    &p.token,
                ],
            )?;
            if p.op == "run" {
                self.open(res.trim())?;
                return Ok(String::new());
            }
            let page = match desk.page {
                Pane::Create => Pane::Tasks,
                Pane::AddRule => Pane::Rules,
                p => p,
            };
            **desk = Desk::load(&self.bot_name)?;
            desk.page = page;
        } else if desk.proposal.is_some() {
            return Err(INVALID.into());
        } else if verb == "reload" {
            desk.data = Desk::load(&self.bot_name)?.data;
        } else if matches!(verb, "open-run" | "history-run") {
            let id = args.first().ok_or(INVALID)?;
            let run = if verb == "open-run" {
                let t = records(&desk.data["tasks"])
                    .iter()
                    .find(|t| t["id"] == *id)
                    .ok_or(INVALID)?;
                value(&t["run"])
            } else {
                if !records(&desk.data["log"]).iter().any(|r| r["run"] == *id) {
                    return Err(INVALID.into());
                }
                id
            }
            .to_owned();
            if run.is_empty() {
                return Err("아직 연결된 실행이 없습니다.".into());
            }
            self.open(&run)?;
        } else {
            desk.page = match verb {
                "create-task" => Pane::Create,
                "rules" => Pane::Rules,
                "versions" => Pane::Memory,
                "history" => Pane::History,
                "create-rule" => Pane::AddRule,
                _ => {
                    let (op, body) = draft(&desk.data, verb, args)?;
                    desk.propose(&self.bot_name, &op, body)?;
                    desk.page
                }
            }
        }
        Ok(String::new())
    }
}
#[cfg(test)]
#[test]
fn bounded_inbox_forms_and_explicit_public_rule() {
    let mut desk = Desk {
        data: json!({"owners":[{"id":"worker"}],"tasks":[{"id":"step1"}],"rules":[{"id":"rule1"}],"versions":[{"id":"old"}],"log":[{"run":"r"}]}),
        ..Default::default()
    };
    for p in [
        Pane::Tasks,
        Pane::Create,
        Pane::Rules,
        Pane::AddRule,
        Pane::Memory,
        Pane::History,
    ] {
        desk.page = p;
        let page = desk.page("bot");
        assert!(page.fields.len() <= 10 && page.actions.len() <= 12);
    }
    let mut args = [
        "step1",
        "every",
        "15",
        "",
        "",
        "always",
        "example/project",
        "pull_opened",
        "mobile",
    ]
    .map(String::from);
    let (_, interval) = draft(&desk.data, "rule", &args).unwrap();
    assert_eq!(interval["repo"], "");
    args[1] = "github".into();
    let (_, public) = draft(&desk.data, "rule", &args).unwrap();
    assert_eq!(public["repo"], "example/project");
    assert_eq!(public["event"], "pull_opened");
    assert_eq!(public["mobile"], true);
}
