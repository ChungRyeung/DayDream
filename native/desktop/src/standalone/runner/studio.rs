//! Live studio without a workflow. Reuse the same terminal feed, cursor,
//! keyboard ACL and native split-view on Windows and Linux.
use super::{INVALID, Reply, Runner, Snapshot, Step, Tab, call, displayable};
use crate::standalone::{live::STUDIO, ui::Page};

#[derive(Default)]
enum Mode {
    #[default]
    Overview,
    Input,
    History(Vec<(String, String, String)>),
    Select(String),
    Draft(String),
    Review {
        ticket: String,
        target: String,
        key: String,
        text: String,
    },
    Size,
}

#[derive(Default)]
pub(super) struct Panel {
    mode: Mode,
    previous: Option<(String, usize)>,
}
impl Panel {
    pub(super) fn reset(&mut self) {
        self.mode = Mode::Overview
    }
    pub(super) fn typing(&self) -> bool {
        matches!(self.mode, Mode::Input)
    }
    pub(super) fn refresh(&mut self, rebound: bool) -> bool {
        if rebound {
            self.reset()
        }
        // Never redraw a draft because another console opened or a timer ticked.
        matches!(self.mode, Mode::Overview)
    }
}
fn summary(s: &Step) -> String {
    if s.held > 0 {
        return format!(
            "{} · 보관 중 {:02}:{:02}",
            s.label,
            s.held / 60,
            s.held % 60
        );
    }
    let state = if s.cli() {
        "연결됨"
    } else if s.mode == "job" {
        "시작 중"
    } else if s.state == "done" {
        "종료 기록"
    } else {
        "시작 전"
    };
    format!("{}  {}  ·  {state}", s.label, s.model)
}
fn selected_lines(text: &str, first: &str, last: &str) -> Reply<String> {
    let number = |s: &str| s.trim().parse::<usize>().map_err(|_| INVALID);
    let (a, b) = (number(first)?, number(last)?);
    if a == 0 || b < a || b > text.lines().count() {
        return Err("화면에 보이는 줄 번호를 선택하세요.".into());
    }
    Ok(text
        .lines()
        .skip(a - 1)
        .take(b - a + 1)
        .collect::<Vec<_>>()
        .join("\n"))
}
impl Runner {
    pub(super) fn independent(&self) -> bool {
        self.snap.run == STUDIO
    }
    pub(super) fn restore_previous(&mut self) -> Reply<bool> {
        if !self.independent() {
            return Ok(!self.snap.run.is_empty());
        }
        let Some((run, index)) = self.studio.previous.clone() else {
            return Ok(false);
        };
        self.open(&run)?;
        self.pick(index);
        Ok(true)
    }
    pub(super) fn studio_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        if cmd == "rt.studio" {
            let snap = Snapshot::load(STUDIO)?;
            if !self.independent() {
                self.studio.previous =
                    (!self.snap.run.is_empty()).then(|| (self.snap.run.clone(), self.current));
                self.current = snap
                    .steps
                    .iter()
                    .position(|s| s.held > 0 || s.cli())
                    .unwrap_or(0);
            }
            self.snap = snap;
            self.view(Tab::Studio);
            return Ok(String::new());
        }
        if !self.independent() || self.tab != Tab::Studio {
            return Err(INVALID.into());
        }
        let s = self.step()?.clone();
        let value = |i| args.get(i).map(String::as_str).ok_or(INVALID);
        if matches!(self.studio.mode, Mode::Overview)
            && matches!(
                cmd,
                "rt.studio.start"
                    | "rt.studio.park"
                    | "rt.studio.stop"
                    | "rt.studio.input"
                    | "rt.studio.select"
                    | "rt.studio.attach"
                    | "rt.studio.remember"
                    | "rt.studio.history"
            )
            && value(0)? != s.id
        {
            return Err("역할 선택을 눌러 먼저 카드를 전환하세요.".into());
        }
        let run = |op: &str, fields: &[&str]| s.call(STUDIO, op, fields);
        let mode = match cmd {
            "rt.studio.previous" if self.restore_previous()? => return Ok(String::new()),
            "rt.studio.pick" => {
                let id = value(0)?;
                self.current = self
                    .snap
                    .steps
                    .iter()
                    .position(|x| x.id == id)
                    .ok_or(INVALID)?;
                Mode::Overview
            }
            "rt.studio.start" => {
                call("studio", &["open", &s.id, value(1)?.trim()])?;
                Mode::Overview
            }
            "rt.studio.remember" => {
                call("studio", &["open", &s.id, value(1)?.trim(), "remember"])?;
                Mode::Overview
            }
            "rt.studio.history" => {
                let rows = call("studio", &["conversations"])?;
                let mut entries = Vec::new();
                for row in rows.lines() {
                    let mut fields = row.split('\t');
                    let id = fields.next().ok_or(INVALID)?;
                    let model = fields.next().ok_or(INVALID)?;
                    let secs = fields
                        .next()
                        .and_then(|s| s.parse::<u64>().ok())
                        .ok_or(INVALID)?;
                    let title = format!(
                        "Claude Code {model} · {} · {}분 남음",
                        id.chars().take(8).collect::<String>(),
                        secs.div_ceil(60)
                    );
                    entries.push((title, id.to_owned(), model.to_owned()));
                }
                Mode::History(entries)
            }
            "rt.studio.resume" | "rt.studio.forget" => {
                let Mode::History(entries) = &self.studio.mode else {
                    return Err(INVALID.into());
                };
                let id = value(0)?;
                let (_, _, model) = entries
                    .iter()
                    .find(|(_, key, _)| key == id)
                    .ok_or(INVALID)?;
                if cmd == "rt.studio.resume" {
                    call("studio", &["open", &s.id, model, id])?;
                } else {
                    call("studio", &["forget", id])?;
                }
                Mode::Overview
            }
            "rt.studio.all" => {
                let mut failed = Vec::new();
                for step in self.snap.steps.iter().filter(|x| x.mode.is_empty()) {
                    let model = if step.provider == "ollama" {
                        "gemma4:12b"
                    } else {
                        ""
                    };
                    if let Err(reason) = call("studio", &["open", &step.id, model]) {
                        failed.push(reason);
                    }
                }
                self.refresh()?;
                return Ok(failed.join(" · "));
            }
            "rt.studio.end" => {
                let mut failed = Vec::new();
                for step in self.snap.steps.iter().filter(|x| !x.mode.is_empty()) {
                    if let Err(reason) = step.call(STUDIO, "close", &[]) {
                        failed.push(reason);
                    }
                }
                self.refresh()?;
                return Ok(failed.join(" · "));
            }
            "rt.studio.stop" => {
                run("close", &[])?;
                Mode::Overview
            }
            "rt.studio.interrupt" => {
                run("input", &["\x03"])?;
                Mode::Input
            }
            "rt.studio.park" => {
                run("detach", &[])?;
                Mode::Overview
            }
            "rt.studio.attach" => {
                run("attach", &[])?;
                Mode::Overview
            }
            "rt.studio.input" if s.cli() => Mode::Input,
            "rt.studio.size" if s.cli() => Mode::Size,
            "rt.studio.resize" => {
                run("resize", &[value(0)?, value(1)?])?;
                Mode::Input
            }
            "rt.studio.select" => Mode::Select(displayable(run("terminal", &[])?)?),
            "rt.studio.blank" => Mode::Draft(String::new()),
            "rt.studio.copy" => {
                let Mode::Select(text) = &self.studio.mode else {
                    return Err(INVALID.into());
                };
                Mode::Draft(selected_lines(text, value(0)?, value(1)?)?)
            }
            "rt.studio.preview" => {
                let id = value(0)?;
                let target = self
                    .snap
                    .steps
                    .iter()
                    .find(|x| x.id == id && x.id != s.id && x.cli())
                    .ok_or("대상 CLI 연결을 확인하세요.")?;
                let review = run("preview", &[id, &target.attempt, value(1)?])?;
                let (ticket, text) = review.split_once('\n').ok_or(INVALID)?;
                Mode::Review {
                    ticket: ticket.to_owned(),
                    target: id.to_owned(),
                    key: target.attempt.clone(),
                    text: text.into(),
                }
            }
            "rt.studio.revise" => {
                let Mode::Review { text, .. } = &self.studio.mode else {
                    return Err(INVALID.into());
                };
                Mode::Draft(text.clone())
            }
            "rt.studio.place" => {
                let Mode::Review {
                    ticket,
                    target,
                    key,
                    ..
                } = &self.studio.mode
                else {
                    return Err(INVALID.into());
                };
                let next = self
                    .snap
                    .steps
                    .iter()
                    .position(|x| x.id == *target && x.attempt == *key && x.cli())
                    .ok_or("대상 CLI가 변경되었습니다.")?;
                run("place", &[ticket])?;
                self.current = next;
                self.studio.mode = Mode::Input;
                return Ok(
                    "대상 CLI에 배치했습니다. 내용을 확인한 뒤 Enter로 직접 제출하세요.".into(),
                );
            }
            _ => return Err(INVALID.into()),
        };
        self.studio.mode = mode;
        self.refresh()?;
        Ok(String::new())
    }
    pub(super) fn studio_page(&self, s: &Step) -> Page {
        let targets = || {
            self.snap
                .steps
                .iter()
                .filter(|x| x.cli() && x.id != s.id)
                .map(|x| (summary(x), x.id.clone()))
                .collect::<Vec<_>>()
        };
        let mut q = match &self.studio.mode {
            Mode::Overview => {
                let entries = self
                    .snap
                    .steps
                    .iter()
                    .map(|x| {
                        (
                            if x.held > 0 && x.id != s.id {
                                format!("{} · 보관 중", x.label)
                            } else {
                                summary(x)
                            },
                            x.id.clone(),
                        )
                    })
                    .collect::<Vec<_>>();
                let mut q = Page::new(
                    "독립 CLI",
                    format!(
                        "라이브 스튜디오 · 이 PC\n{}\n\n{}\n\n프로젝트 파일과 워크플로우 입력을 공유하지 않습니다. 모델에 보낼 내용은 직접 확인하세요. 화면을 떠나기 전에 보관하세요. 미사용 2분 또는 서비스 종료 시 연결이 종료됩니다.",
                        summary(s),
                        entries
                            .iter()
                            .map(|(label, _)| label.as_str())
                            .collect::<Vec<_>>()
                            .join("\n")
                    ),
                );
                q.choice("독립 역할", &s.id, &entries);
                q.btn("역할 선택", "rt.studio.pick");
                if s.mode.is_empty() {
                    q.entry(
                        "모델",
                        'e',
                        if s.provider == "ollama" && s.model.is_empty() {
                            "gemma4:12b"
                        } else {
                            &s.model
                        },
                    );
                    q.confirm("CLI 열기","rt.studio.start",if s.provider=="claude"{super::CLAUDE_PERMISSION}else{"선택된 카드의 CLI를 빈 폴더에서 시작할까요? Ollama는 설치된 모델만 사용합니다. Codex는 읽기 전용이며 Claude Code는 도구가 꺼집니다."});
                    if s.provider == "claude" {
                        q.confirm("대화 기록 시작","rt.studio.remember","Claude Code 이용 권한을 확인하고 대화 기록을 허용할까요? 대화 참조는 이 서비스의 메모리에 최대 2시간 남습니다.");
                        q.btn("이전 대화", "rt.studio.history");
                    }
                } else {
                    if s.held > 0 {
                        q.btn("다시 연결", "rt.studio.attach");
                    } else if s.cli() {
                        q.btn("직접 입력", "rt.studio.input");
                        q.btn("CLI 유지 · 30분", "rt.studio.park");
                        if !targets().is_empty() {
                            q.btn("전달", "rt.studio.select");
                        }
                    }
                    q.confirm(
                        "CLI 종료",
                        "rt.studio.stop",
                        "이 독립 CLI를 종료할까요? 입력과 화면 내용은 저장하지 않습니다.",
                    );
                }
                if self.snap.steps.iter().any(|x| x.mode.is_empty()) {
                    q.confirm("모두 시작","rt.studio.all","Claude Code의 제품 내 실행 권한과 각 계정의 이용 조건을 확인했나요? 비어 있는 카드를 시작할까요? Ollama Gemma 4 12B, Codex 읽기 전용, Claude Code 도구 끔을 사용합니다. 입력은 자동 전송하지 않습니다.");
                }
                if self.snap.steps.iter().any(|x| !x.mode.is_empty()) {
                    q.confirm(
                        "모두 종료",
                        "rt.studio.end",
                        "보관 중인 독립 CLI도 모두 종료할까요? 참여 CLI는 유지됩니다.",
                    );
                }
                if self.studio.previous.is_some() {
                    q.btn("참여 CLI", "rt.studio.previous");
                }
                q.btn("실행 목록", "rt.list");
                return q;
            }
            Mode::History(entries) => {
                let mut q = Page::new(
                    "독립 CLI",
                    "Claude Code · 종료한 대화를 같은 계정과 모델로 새 CLI에서 엽니다. 연결 해제는 DayDream 참조만 지웁니다. 제공사의 대화 기록에는 영향을 주지 않습니다.",
                );
                let choices = entries
                    .iter()
                    .map(|(label, id, _)| (label.clone(), id.clone()))
                    .collect::<Vec<_>>();
                if choices.is_empty() {
                    q.body.push_str("\n\n이어갈 수 있는 대화 기록이 없습니다.");
                } else {
                    q.choice("이전 대화", "", &choices);
                    q.confirm("이전 대화 열기","rt.studio.resume","이용 권한을 확인하고 선택한 Claude Code 대화를 새 CLI로 다시 열까요? 이전 내용이 표시될 수 있습니다.");
                    q.confirm(
                        "연결 해제",
                        "rt.studio.forget",
                        "선택한 대화의 참조를 DayDream에서 지울까요?",
                    );
                }
                q
            }
            Mode::Input => {
                let mut q = Page::new(
                    "독립 CLI · 직접 입력",
                    format!(
                        "{}\n\n입력은 선택한 CLI로 바로 전송됩니다. Enter로 제출합니다. 비밀번호와 인증 정보를 입력하지 마세요. F10 확대 · F11 CLI 창",
                        summary(s)
                    ),
                );
                q.entry("직접 입력", 't', "");
                q.confirm(
                    "Ctrl+C",
                    "rt.studio.interrupt",
                    "선택한 CLI에 중단 신호를 보낼까요?",
                );
                q.btn("전달", "rt.studio.select");
                q.btn("크기 변경", "rt.studio.size");
                q.btn("CLI 유지 · 30분", "rt.studio.park");
                q.confirm("CLI 종료", "rt.studio.stop", "이 독립 CLI를 종료할까요?");
                q
            }
            Mode::Size => {
                let mut q = Page::new("독립 CLI", summary(s));
                q.entry("가로 칸", 'e', &s.cols.to_string());
                q.entry("세로 줄", 'e', &s.rows.to_string());
                q.btn("크기 변경", "rt.studio.resize");
                q
            }
            Mode::Select(text) => {
                let mut q = Page::new(
                    "독립 CLI · 전달",
                    text.lines()
                        .enumerate()
                        .map(|(i, line)| format!("{:>3}  {line}", i + 1))
                        .collect::<Vec<_>>()
                        .join("\n"),
                );
                if !text.trim().is_empty() {
                    q.entry("시작 줄", 'e', "1");
                    q.entry("마지막 줄", 'e', &text.lines().count().to_string());
                    q.btn("선택 영역 편집", "rt.studio.copy");
                }
                q.btn("직접 작성", "rt.studio.blank");
                q
            }
            Mode::Draft(text) => {
                let mut q = Page::new(
                    "독립 CLI · 전달",
                    format!(
                        "{}에서 선택한 내용을 2,048자 이하로 편집하세요. 비공개 정보와 명령은 보낼 수 없습니다.",
                        s.label
                    ),
                );
                let choices = targets();
                if choices.is_empty() {
                    q.body = "먼저 다른 독립 CLI를 여세요.".into();
                } else {
                    q.choice("전달 대상", "", &choices);
                    q.entry("전달 내용", 'm', text);
                    q.btn("전송 전 확인", "rt.studio.preview");
                }
                q
            }
            Mode::Review { target, text, .. } => {
                let label = self
                    .snap
                    .steps
                    .iter()
                    .find(|x| x.id == *target)
                    .map(summary)
                    .unwrap_or_default();
                let mut q = Page::new(
                    "독립 CLI · 전송 전 확인",
                    format!(
                        "{} → {label}\n\n{text}\n\n60초 안에 배치할 수 있습니다. Enter는 직접 누르세요.",
                        s.label
                    ),
                );
                q.btn("다시 편집", "rt.studio.revise");
                q.confirm(
                    "대상에 배치",
                    "rt.studio.place",
                    "검토한 문장만 대상 CLI에 붙여넣을까요? 제공사에 전송될 수 있습니다.",
                );
                q
            }
        };
        q.btn("독립 CLI", "rt.studio");
        q
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn independent_cards_keep_drafts_during_park_countdown() {
        let mut r=Runner{tab:Tab::Studio,snap:Snapshot::parse(STUDIO,"running\t\tstudio\ncode\trunning\tcodex\t코딩\tcode\t0\t0\t\tk1\t\t100\t28\tpty\ntest\trunning\tclaude\t테스트\ttest\t0\t180\t\tk2\t\t100\t28\tpty\tlease=k2:120").unwrap(),..Default::default()};
        assert!(r.active());
        assert!(!r.snap.steps[1].cli());
        assert!(r.page().body.contains("보관 중"));
        assert!(r.pick(1));
        assert!(r.page().body.contains("02:00"));
        assert!(
            r.page()
                .actions
                .iter()
                .any(|(_, cmd, _)| *cmd == "rt.studio.attach")
        );
        assert!(r.pick(0));
        r.studio.mode = Mode::Input;
        assert!(r.raw());
        r.studio.mode = Mode::Draft("hello".into());
        assert!(!r.studio.refresh(false));
        assert!(r.studio.refresh(true));
        assert!(!r.raw());
    }
    #[test]
    fn range_is_bound_to_snapshot() {
        assert_eq!(selected_lines("a\nb\nc", "2", "3").unwrap(), "b\nc");
        assert!(selected_lines("a", "1", "2").is_err());
    }
}
