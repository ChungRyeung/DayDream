//! Human node consultations. The owner's answer draft stays on the PC.
//! A provider response is never inserted into an answer or a CLI.
use super::{INVALID, Reply, Runner, Tab, displayable};
use crate::standalone::ui::Page;
#[derive(Default)]
pub(super) struct Panel {
    answer: String,
    text: String,
    choice: String,
    result: String,
}
impl Panel {
    pub(super) fn pending(&self) -> bool {
        self.result == "ADVICE_PENDING"
    }
}
fn t(ko: &'static str, en: &'static str) -> &'static str {
    if crate::prefs::english() { en } else { ko }
}
impl Runner {
    pub(super) fn read_advice(&mut self) -> Reply<()> {
        self.advisor.result =
            displayable(self.step()?.call(&self.snap.run, "advice-result", &[])?)?;
        Ok(())
    }
    pub(super) fn advice_page(&self) -> Page {
        let p = &self.advisor;
        let title = t("질문 · 외부 자문", "Question · external advice");
        if !p.result.is_empty() {
            let status = if p.pending() {
                t(
                    "자문 응답 대기 · 다시 전송하지 않습니다.",
                    "Waiting for advice. No automatic retry.",
                )
            } else {
                p.result.as_str()
            };
            let mut q = Page::new(title, status);
            q.btn(t("결과 확인", "Check result"), "rt.advice_refresh");
            q.btn(t("내 답변으로", "Return to my answer"), "rt.advice_back");
            return q;
        }
        let mut q = Page::new(title, &self.data);
        if self.ticket.is_empty() {
            q.choice(
                t("제공사 / 모델", "Provider / model"),
                &p.choice,
                &self.choices,
            );
            q.entry(
                t(
                    "보낼 한 줄 · 민감정보 제외",
                    "One line to send · exclude private data",
                ),
                'e',
                &p.text,
            );
            q.btn(
                t("전송 내용과 비용", "Review request and cost"),
                "rt.advice_preview",
            );
        } else {
            q.confirm(t("한 번 전송","Send once"),"rt.advice_send",
                t("본인 계정의 서비스 이용 자격과 자료 권한을 확인했습니다. 표시된 제공사에 이번 한 번 전송하고 한도 차감 또는 별도 비용을 승인할까요?",
                    "I have permission to use this service and send this data. Approve this one request and any quota consumption or charges?"));
            q.btn(t("내용 수정", "Edit request"), "rt.advice_edit");
        }
        q.btn(t("내 답변으로", "Return to my answer"), "rt.advice_back");
        q
    }
    pub(super) fn advice_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let step = self.step()?;
        if step.state != "question"
            || step.kind != "human"
            || step.advisor.is_empty()
            || self.snap.local_only
        {
            return Err(INVALID.into());
        }
        let run = &self.snap.run;
        match cmd {
            "rt.advice_back" if self.tab == Tab::Advice => {
                let answer = std::mem::take(&mut self.advisor.answer);
                self.view(Tab::Prompt);
                self.buffer = Some(answer);
            }
            "rt.advice" | "rt.advice_edit"
                if self.tab == Tab::Prompt || self.tab == Tab::Advice =>
            {
                let raw = displayable(step.call(run, "advice-options", &[]).map_err(|e| {
                    format!(
                        "{} · {e}",
                        t(
                            "PC에서 서비스를 설정하세요. 자문 없이도 응답할 수 있습니다",
                            "Configure this provider on the PC. You can still answer without advice"
                        )
                    )
                })?)?;
                let (items, question) = raw.split_once('\n').ok_or(INVALID)?;
                let choices: Vec<_> = items
                    .split('\t')
                    .filter(|v| !v.is_empty())
                    .map(|v| (v.to_string(), v.to_string()))
                    .collect();
                let choice = choices.first().ok_or(INVALID)?.1.clone();
                if self.tab == Tab::Prompt {
                    let answer = args.first().cloned().unwrap_or_default();
                    self.view(Tab::Advice);
                    self.advisor.answer = answer;
                    self.advisor.choice = choice;
                }
                self.ticket.clear();
                self.choices = choices;
                self.data = format!(
                    "{question}\n\n{}",
                    t(
                        "질문은 PC에만 표시됩니다. 아래에 별도로 작성한 문구와 안내문만 전송합니다. 파일과 대화 기록은 첨부되지 않습니다. 15분 이내, 실행당 최대 4회. 자문은 답변을 대신하지 않습니다.",
                        "Only the text you type below and the displayed instructions will be sent. No files or history. Within 15 minutes, up to four requests per run. You choose the final answer."
                    )
                );
            }
            "rt.advice_preview" if self.tab == Tab::Advice && self.ticket.is_empty() => {
                let choice = self.field(args)?;
                let text = args.get(1).ok_or(INVALID)?.trim();
                let raw = displayable(step.call(run, "advice-preview", &[choice, text])?)?;
                let (ticket, preview) = raw.split_once('\n').ok_or(INVALID)?;
                self.advisor.choice = choice.to_string();
                self.advisor.text = text.into();
                self.ticket = ticket.into();
                self.data = preview.into();
            }
            "rt.advice_send" if self.tab == Tab::Advice && !self.ticket.is_empty() => {
                let token = std::mem::take(&mut self.ticket);
                self.advisor.result = "ADVICE_PENDING".into();
                self.step()?
                    .call(&self.snap.run, "advice-send", &[&token, "approve-once"])?;
                self.read_advice()?;
            }
            "rt.advice_result" if self.tab == Tab::Prompt => {
                let result = displayable(step.call(run, "advice-result", &[])?)?;
                self.view(Tab::Advice);
                self.advisor.answer = args.first().cloned().unwrap_or_default();
                self.advisor.result = result;
            }
            "rt.advice_refresh" if self.tab == Tab::Advice => self.read_advice()?,
            _ => return Err(INVALID.into()),
        }
        Ok(String::new())
    }
}
