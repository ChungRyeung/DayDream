use super::{INVALID, Reply, Runner, Tab, displayable};
use crate::standalone::ui::Page;
use dd_client::call;
mod inbox;

#[derive(Default)]
pub(super) enum Panel {
    #[default]
    Main,
    Inbox(Box<inbox::Desk>),
    Automation,
    Schedule,
    Device,
    Legacy,
    Preview {
        kind: String,
        id: String,
        template: String,
    },
}

impl Runner {
    pub(super) fn bot(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        if cmd == "rt.bots" {
            self.view(Tab::Bots);
            self.data = displayable(call("bots", &[])?)?;
            return Ok(String::new());
        }
        if self.tab != Tab::Bots {
            return Err(INVALID.into());
        }
        if cmd.starts_with("rt.bot.") {
            return self.inbox(cmd, args);
        }
        if cmd == "rt.bot_legacy" {
            let rows = displayable(call("bot", &["legacy", "list"])?)?;
            self.view(Tab::Bots);
            self.settings_panel = Panel::Legacy;
            self.choices = rows
                .lines()
                .filter_map(|line| {
                    let mut fields = line.split('\t');
                    let kind = fields.next()?;
                    let id = fields.next()?;
                    let name = fields.next().unwrap_or("-");
                    Some((format!("{kind} · {name} · {id}"), format!("{kind}/{id}")))
                })
                .take(500)
                .collect();
            self.data = rows;
            return Ok(String::new());
        }
        if cmd == "rt.bot_inspect" && matches!(self.settings_panel, Panel::Legacy) {
            let (kind, id) = self.field(args)?.split_once('/').ok_or(INVALID)?;
            let name = args.get(1).ok_or(INVALID)?.trim();
            let template = args.get(2).ok_or(INVALID)?.trim();
            let raw = displayable(call(
                "bot",
                &["legacy", "inspect", kind, id, name, template],
            )?)?;
            let (digest, preview) = raw.split_once('\n').ok_or(INVALID)?;
            if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(INVALID.into());
            }
            self.view(Tab::Bots);
            self.bot_name = name.to_owned();
            self.settings_panel = Panel::Preview {
                kind: kind.into(),
                id: id.into(),
                template: template.into(),
            };
            self.ticket = digest.to_owned();
            self.data = preview.into();
            return Ok(String::new());
        }
        if cmd == "rt.bot_import" {
            let Panel::Preview { kind, id, template } = &self.settings_panel else {
                return Err(INVALID.into());
            };
            let text = call(
                "bot",
                &[
                    "legacy",
                    "import",
                    kind,
                    id,
                    &self.bot_name,
                    template,
                    &self.ticket,
                ],
            )?;
            self.bot("rt.bots", &[])?;
            return Ok(text);
        }
        if cmd == "rt.bot_schedule_approve" {
            if !matches!(self.settings_panel, Panel::Schedule) {
                return Err(INVALID.into());
            }
            let msg = call("bot", &["schedule-approve", &self.bot_name, &self.ticket])?;
            self.bot("rt.bots", &[])?;
            return Ok(msg);
        }
        let value = |i: usize| args.get(i).map(|s| s.trim()).ok_or(INVALID);
        let name = value(0)?;
        self.bot_name = name.to_owned();
        let msg = match cmd {
            "rt.bot_run" => {
                let id = call("bot", &["run", name])?;
                self.view(Tab::Runs);
                self.open(id.trim())?;
                return Ok(String::new());
            }
            "rt.bot_more" => {
                self.view(Tab::Bots);
                self.settings_panel = Panel::Automation;
                self.data = displayable(call("bots", &[])?)?;
                return Ok(String::new());
            }
            "rt.bot_history" => {
                self.data = displayable(call("bot", &["history", name])?)?;
                return Ok(String::new());
            }
            "rt.bot_resume" => {
                let text = displayable(call("bot", &["schedule-review", name])?)?;
                let (digest, summary) = text.split_once('\n').ok_or(INVALID)?;
                if digest.len() != 64 || !digest.bytes().all(|b| b.is_ascii_hexdigit()) {
                    return Err(INVALID.into());
                }
                self.view(Tab::Bots);
                self.settings_panel = Panel::Schedule;
                self.ticket = digest.to_owned();
                self.data = summary.to_owned();
                return Ok(String::new());
            }
            "rt.bot_policy" => call("bot", &["policy", name, value(1)?, value(2)?, value(3)?])?,
            "rt.bot_mode" => call("bot", &["mode", name, value(4)?])?,
            "rt.bot_hook" => {
                if value(5)? == "off" {
                    call("bot", &["webhook", name, "off"])?
                } else {
                    call(
                        "bot",
                        &["webhook", name, value(5)?, value(6)?, value(7)?, value(8)?],
                    )?
                }
            }
            "rt.bot_every" => call("bot", &["every", name, value(1)?])?,
            "rt.bot_cron" => call("bot", &["cron", name, value(2)?, value(3)?])?,
            "rt.bot_pause" => call("bot", &["pause", name])?,
            "rt.bot_remove" => call("bot", &["remove", name])?,
            "rt.bot_memory" => return self.inbox("rt.bot.replace", args),
            _ => return Err(INVALID.into()),
        };
        self.bot("rt.bots", &[])?;
        Ok(msg)
    }
    fn bot_summary(&self) -> &str {
        if self.data.trim().is_empty()
            || (self.data.starts_with("이전 개인 봇 설정\n")
                && self.data.trim_end().ends_with("저장된 기록이 없습니다."))
        {
            if crate::prefs::english() {
                "No saved bots yet. Save a workflow from the run review."
            } else {
                "내 봇 0개  ·  실행 준비에서 ‘봇으로 저장’을 선택하세요."
            }
        } else {
            &self.data
        }
    }
    pub(super) fn bot_page(&self) -> Page {
        match &self.settings_panel {
            Panel::Inbox(inbox) => return inbox.page(&self.bot_name),
            Panel::Legacy => {
                let mut q = Page::new(
                    "개인 봇 · 이전 자료",
                    format!(
                        "기존 규칙은 ‘-’로 저장된 버전을 불러옵니다. 개인 봇과 확정된 기억은 새 봇의 기반이 될 기존 봇 이름을 입력하세요. 새 봇은 수동으로 생성됩니다.\n\n{}",
                        self.data
                    ),
                );
                if !self.choices.is_empty() {
                    q.choice("이전 자료", "", &self.choices);
                    q.entry("새 봇 이름", 'e', &self.bot_name);
                    q.entry("기반 봇 또는 -", 'e', "-");
                    q.btn("가져오기 검토", "rt.bot_inspect");
                }
                q.btn("봇 목록", "rt.bots");
                return q;
            }
            Panel::Preview { .. } => {
                let mut q = Page::new(
                    "봇 가져오기 · 검토",
                    format!(
                        "{}\n\n기존 기기 권한과 실행 승인은 이전하지 않습니다. 가져오기 후 자동화 → 예약 재개에서 일정과 작업 폴더를 재승인하세요. 미지원 조건은 새 일정을 직접 설정해야 합니다.",
                        self.data
                    ),
                );
                q.confirm(
                    "가져오기",
                    "rt.bot_import",
                    "검토한 봇을 PC 전용 수동 봇으로 저장할까요?",
                );
                q.btn("취소", "rt.bot_legacy");
                return q;
            }
            Panel::Schedule => {
                let mut q = Page::new("자동화 · 예약 재승인", &self.data);
                q.confirm("확인 후 재개","rt.bot_schedule_approve","검토한 작업 폴더와 조건으로 앞으로 실행할 일정을 승인할까요? 변경 적용은 따로 승인합니다.");
                q.btn("취소", "rt.bots");
                return q;
            }
            Panel::Automation => {
                let mut q = Page::new(
                    "봇 · 자동화 설정",
                    format!(
                        "{}\n\n기본 예약과 웹훅 중 하나를 선택합니다. 업무함에서 추가 규칙을 함께 사용할 수 있습니다. 웹훅은 HTTPS 프록시와 PC 환경 변수 설정이 필요합니다. 로컬 자동 진행은 PC 전용 로컬 워크플로우에서만 사용할 수 있습니다.",
                        self.bot_summary()
                    ),
                );
                q.entry("봇 이름", 'e', &self.bot_name);
                q.choice(
                    "실행 조건",
                    "always",
                    &[
                        ("항상".into(), "always".into()),
                        ("선택 파일 변경 시".into(), "changed".into()),
                    ],
                );
                q.entry("일일 한도 · 0 무제한", 'e', "10");
                q.entry("시간대", 'e', "Asia/Seoul");
                q.choice(
                    "실행 방식",
                    "manual",
                    &[
                        ("수동 준비".into(), "manual".into()),
                        ("로컬 자동 진행".into(), "local".into()),
                    ],
                );
                let events = [
                    ("끄기", "off"),
                    ("GitHub 댓글", "issue_comment"),
                    ("GitHub 이슈", "issue_opened"),
                    ("GitHub PR", "pull_opened"),
                    ("Actions 실패", "workflow_failure"),
                    ("Bitbucket PR", "bitbucket_pr"),
                ];
                q.choice(
                    "웹훅",
                    "off",
                    &events
                        .into_iter()
                        .map(|(k, v)| (k.into(), v.into()))
                        .collect::<Vec<_>>(),
                );
                q.entry("소유자/저장소", 'e', "");
                q.entry("저장소 ID", 'e', "");
                q.entry("허용 사용자 ID", 'e', "");
                q.confirm(
                    "조건 · 한도 저장",
                    "rt.bot_policy",
                    "실행 조건과 일일 한도 및 시간대를 변경할까요?",
                );
                q.confirm(
                    "방식 저장",
                    "rt.bot_mode",
                    "실행 방식을 변경할까요? 로컬 자동 진행도 원본 적용은 직접 승인해야 합니다.",
                );
                q.confirm(
                    "웹훅 저장",
                    "rt.bot_hook",
                    "기존 예약을 해제하고 선택한 웹훅 설정으로 교체할까요?",
                );
                q.confirm(
                    "예약 재개",
                    "rt.bot_resume",
                    "이 봇의 실행 조건과 작업 폴더를 확인할까요? 일정은 다음 화면에서 승인해야 재개됩니다.",
                );
                q.btn("최근 기록", "rt.bot_history");
                q.btn("이전 자료", "rt.bot_legacy");
                q.btn("봇 목록", "rt.bots");
                q.btn("현황 · 기록", "rt.reports");
                return q;
            }
            _ => {}
        }
        let mut q = Page::new(
            "개인 봇 · 일정",
            format!(
                "{}\n\n일정으로 시작한 작업도 CLI 호출과 코드 적용은 직접 확인하세요. 기억에는 비밀값을 넣지 마세요.",
                self.bot_summary()
            ),
        );
        q.entry("봇 이름", 'e', &self.bot_name);
        q.entry("간격(분)", 'e', "60");
        q.entry("Cron", 'e', "0 9 * * 1-5");
        q.entry("시간대", 'e', "Asia/Seoul");
        q.entry("새 기억", 'm', "");
        q.btn("업무함 · 목표 · 규칙", "rt.bot.desk");
        q.confirm(
            "한 번 실행",
            "rt.bot_run",
            "저장한 봇의 워크플로우를 지금 시작할까요?",
        );
        q.confirm(
            "간격 예약",
            "rt.bot_every",
            "입력한 간격으로 일정을 시작할까요? 이전 자료에서 가져온 봇은 저장 후 별도 승인이 필요합니다.",
        );
        q.confirm(
            "Cron 예약",
            "rt.bot_cron",
            "입력한 Cron과 시간대로 일정을 시작할까요? 이전 자료에서 가져온 봇은 저장 후 별도 승인이 필요합니다.",
        );
        q.confirm(
            "전체 예약 중지",
            "rt.bot_pause",
            "기본 예약과 추가 규칙을 모두 멈출까요?",
        );
        q.btn("기억 교체 검토", "rt.bot_memory");
        q.confirm(
            "봇 삭제",
            "rt.bot_remove",
            "이 봇과 연결된 예약을 삭제할까요?",
        );
        q.btn("자동화 · 가져오기", "rt.bot_more");
        q.btn("현황 · 기록", "rt.reports");
        q
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_fit_the_native_form_and_mutations_ask_for_confirmation() {
        let mut runner = Runner::default();
        for panel in [
            Panel::Automation,
            Panel::Schedule,
            Panel::Legacy,
            Panel::Device,
            Panel::Preview {
                kind: "bot-rule".into(),
                id: "123".into(),
                template: "-".into(),
            },
        ] {
            let device = matches!(panel, Panel::Device);
            runner.view(if device { Tab::Mobile } else { Tab::Bots });
            runner.settings_panel = panel;
            runner.choices = vec![("demo".into(), "bot-rule/123".into())];
            let q = runner.page();
            assert!(q.fields.len() <= 10 && q.actions.len() <= 8);
            for (_, cmd, prompt) in q.actions {
                if matches!(
                    cmd,
                    "rt.bot_policy"
                        | "rt.bot_mode"
                        | "rt.bot_hook"
                        | "rt.bot_resume"
                        | "rt.bot_import"
                        | "rt.bot_schedule_approve"
                        | "rt.manage"
                        | "rt.unmanage"
                        | "rt.mobile_restore"
                ) {
                    assert!(!prompt.is_empty())
                }
            }
        }
    }
}
