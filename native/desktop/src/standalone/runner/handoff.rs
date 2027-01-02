//! Freeze the visible attempt, narrow to a contiguous excerpt, and review
//! once. The service owns both the review ticket and the working-copy guard.
use super::{INVALID, Reply, Runner, Step, Tab, approved_text, call, displayable};
use crate::standalone::ui::Page;
use serde_json::Value;

#[derive(Default)]
pub(super) struct Panel {
    pub(super) follow: bool,
    message: bool,
    proposal: bool,
    reviewing: bool,
    extracted: bool,
}
fn tr(ko: &'static str, en: &'static str) -> &'static str {
    if crate::prefs::english() { en } else { ko }
}
fn decode(s: &str) -> Reply<Value> {
    serde_json::from_str(s).map_err(|_| INVALID.to_owned())
}
fn field<'a>(v: &'a Value, key: &str) -> Reply<&'a str> {
    v[key].as_str().ok_or_else(|| INVALID.to_owned())
}
fn candidate(text: &str) -> Option<&str> {
    for (at, _) in text.match_indices('{').take(48) {
        let body = &text[at..];
        let mut parser = serde_json::Deserializer::from_str(body).into_iter::<Value>();
        if let Some(Ok(val)) = parser.next()
            && val["files"].as_array().is_some_and(|files| {
                !files.is_empty()
                    && files
                        .iter()
                        .all(|f| f["path"].is_string() && f["content"].is_string())
            })
        {
            return body.get(..parser.byte_offset());
        }
    }
    None
}
fn describe(kind: &str) -> &str {
    match kind {
        "sent" => tr("CLI 전송", "Sent to CLI"),
        "interrupt" => tr("중단 입력", "Interrupt"),
        "relay" => tr("직접 전달", "Relay"),
        "staged" => tr("변경안 채택", "Staged"),
        "adopted" => tr("답변 채택", "Adopted"),
        "reply" => tr("응답 도착", "Received"),
        "answer" => tr("질문 응답", "Answered"),
        "request" => tr("작업 전달", "Request"),
        "review" => tr("검토 요청", "Review"),
        "checked" => tr("검사", "Checked"),
        "applied" => tr("적용", "Applied"),
        _ => kind,
    }
}
fn brief(text: &str) -> String {
    text.chars().take(8).collect()
}
impl Runner {
    pub(super) fn read_transfers(&mut self) -> Reply<()> {
        let v = decode(&call("transfers", &[&self.snap.run])?)?;
        let mut lines = vec![];
        for item in v.as_array().ok_or(INVALID)?.iter().take(64) {
            let node = |id: &str, attempt: &str| -> Reply<String> {
                let who = field(item, id)?;
                let stamp = brief(field(item, attempt)?);
                if stamp.is_empty() {
                    return Ok(who.into());
                }
                let label = self
                    .snap
                    .steps
                    .iter()
                    .find(|s| s.id == who)
                    .map_or(who, |s| s.label.as_str());
                Ok(format!("{label} · {who} #{stamp}"))
            };
            let at = item["at"].as_u64().unwrap_or(0);
            let when = format!("{:02}:{:02}:{:02}", at / 3600 % 24, at / 60 % 60, at % 60);
            let marker = if item["current"] == true {
                "●"
            } else {
                "○"
            };
            lines.push(format!(
                "{marker} {when} UTC · {}\n{} → {}",
                describe(field(item, "kind")?),
                node("from", "source")?,
                node("to", "attempt")?
            ))
        }
        if lines.is_empty() {
            lines.push(tr("아직 기록된 전달이 없습니다.", "No transfers recorded.").into());
        }
        self.data = lines.join("\n\n");
        Ok(())
    }
    pub(super) fn handoff_page(&self, s: &Step) -> Page {
        let p = &self.handoff;
        let mut q = Page::new(
            tr("참여 CLI · 전달", "Participating CLI · Transfers"),
            format!(
                "{} · {} · {} #{}\n\n",
                brief(&self.snap.run),
                s.label,
                s.id,
                brief(&s.attempt)
            ),
        );
        if p.follow {
            q.body.push_str(tr("최근 64건 · ● 현재 시도  ○ 이전 시도\n굵은 녹색 선은 전달이 확인된 경로입니다. 수동 입력과 선택만으로는 연결선을 강조하지 않습니다.\n\n","Latest 64 · ● current  ○ earlier\nBold green edges mark recorded transfers. Selection and arbitrary keystrokes do not mark an edge.\n\n"));
            q.body.push_str(&self.data);
            q.btn(tr("갱신", "Refresh"), "rt.handoff_log");
        } else if p.message {
            q.body.push_str(tr("현재 프로세스에 한 번 입력하고 Enter를 보냅니다. CLI에 따라 실행 중인 응답에 반영되거나 다음 입력으로 대기합니다. 비밀 정보와 명령어를 넣지 마세요.","Send text and Enter once to this process. The CLI may steer the active turn or queue a new one. Do not include commands or secrets."));
            q.entry(tr("추가 지시", "Instruction"), 'm', "");
            q.confirm(
                tr("전송", "Send"),
                "rt.handoff_send",
                tr(
                    "현재 CLI에 이 내용을 전송할까요? 제공사로 전달될 수 있습니다.",
                    "Send this instruction to the current CLI? It may be shared with the provider.",
                ),
            );
        } else if p.reviewing {
            q.body.push_str(&self.data);
            let question = if p.proposal {
                tr(
                    "표시한 파일 전체 내용을 이 역할의 작업 사본에만 반영할까요? 원본 변경은 별도 승인이 필요합니다.",
                    "Stage the complete file contents in this role’s working copy? Applying to the project requires separate approval.",
                )
            } else {
                tr(
                    "이 참여 세션을 마치고 표시한 답변을 후속 역할과 공유할까요? 외부 역할이 읽을 수 있습니다.",
                    "Finish this role and share the reviewed answer with downstream roles? External roles can read it.",
                )
            };
            q.confirm(
                if p.proposal {
                    tr("사본에 채택", "Stage proposal")
                } else {
                    tr("답변 채택", "Adopt answer")
                },
                "rt.handoff_adopt",
                question,
            );
        } else {
            q.body.push_str(tr("현재 출력의 복사본입니다. 앞뒤를 지워 연속된 발췌문만 남기세요. 임의로 수정한 글은 ‘결과 전달’에서 보낼 수 있습니다. 3분 내 검토하세요.","Frozen output. Keep one contiguous excerpt by trimming either end. Use Send result for edited text. Review within 3 minutes."));
            q.entry(
                tr("선택한 출력", "Selected output"),
                'm',
                self.buffer.as_deref().unwrap_or_default(),
            );
            q.btn(tr("답변 검토", "Review answer"), "rt.handoff_note");
            if matches!(s.kind.as_str(), "code" | "test") {
                if !p.extracted {
                    q.btn(
                        tr("파일 후보 추출", "Find file proposal"),
                        "rt.handoff_extract",
                    );
                }
                q.btn(tr("변경안 검토", "Review files"), "rt.handoff_files");
            }
        }
        if s.can_finish() && !s.provider.is_empty() {
            q.btn(tr("출력 다시 읽기", "Capture output"), "rt.handoff_capture");
        }
        if s.cli() {
            q.btn(tr("직접 입력", "Direct input"), "rt.input");
        }
        if !p.follow {
            q.btn(tr("전달 기록", "Transfers"), "rt.handoff_log");
        }
        q.btn(tr("노드로", "Node"), "rt.node");
        q
    }
    pub(super) fn handoff_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let field_text = || args.first().map(String::as_str).ok_or(INVALID);
        let step = self.step()?.clone();
        let run = &self.snap.run;
        match cmd {
            "rt.handoff_log" => {
                self.view(Tab::Handoff);
                self.handoff.follow = true;
                self.read_transfers()?;
            }
            "rt.handoff_capture" => {
                let value = decode(&step.call(run, "excerpt", &[])?)?;
                let text = displayable(field(&value, "text")?.into())?;
                if text.len() > 65536 {
                    return Err(
                        tr("64 KiB 이하의 출력을 선택하세요.", "Select up to 64 KiB.").into(),
                    );
                }
                self.view(Tab::Handoff);
                self.ticket = field(&value, "snapshot")?.into();
                self.buffer = Some(text);
            }
            "rt.handoff_input" if step.cli() => {
                self.view(Tab::Handoff);
                self.handoff.message = true;
            }
            _ if self.tab != Tab::Handoff => return Err(INVALID.into()),
            "rt.handoff_send" if self.handoff.message && step.cli() => {
                let msg = field_text()?.trim();
                if msg.is_empty() || msg.starts_with(['!', '/', '@']) {
                    return Err(tr(
                        "일반 텍스트로 입력하세요.",
                        "Enter a plain-text instruction.",
                    )
                    .into());
                }
                step.call(run, "input", &[&approved_text(msg)?])?;
                self.view(Tab::Input);
            }
            "rt.handoff_extract" if !self.ticket.is_empty() && !self.handoff.reviewing => {
                let selected = candidate(field_text()?).ok_or(tr(
                    "전체 파일 JSON을 찾지 못했습니다.",
                    "No complete file proposal found.",
                ))?;
                self.buffer = Some(selected.to_owned());
                self.handoff.extracted = true;
            }
            "rt.handoff_note" | "rt.handoff_files"
                if !self.ticket.is_empty() && !self.handoff.reviewing =>
            {
                let files = cmd == "rt.handoff_files";
                let mode = if files { "proposal" } else { "note" };
                let value = decode(&step.call(
                    run,
                    "adopt-preview",
                    &[&self.ticket, mode, field_text()?.trim()],
                )?)?;
                self.data = displayable(field(&value, "preview")?.into())?;
                self.ticket = field(&value, "ticket")?.into();
                self.handoff.reviewing = true;
                self.handoff.proposal = files;
                self.buffer = None;
            }
            "rt.handoff_adopt" if self.handoff.reviewing && !self.ticket.is_empty() => {
                step.call(run, "adopt", &[&self.ticket])?;
                let proposal = self.handoff.proposal;
                self.view(Tab::Node);
                self.refresh()?;
                if !proposal {
                    self.current = self.snap.next(self.current + 1);
                }
                return Ok(if proposal {
                    tr(
                        "작업 사본에 반영했습니다. 변경 검토에서 확인하세요.",
                        "Staged in the working copy. Open Review to see the diff.",
                    )
                } else {
                    tr("검토한 답변을 전달했습니다.", "Reviewed answer delivered.")
                }
                .into());
            }
            _ => return Err(INVALID.into()),
        }
        Ok(String::new())
    }
}
#[test]
fn candidate_never_pastes_surrounding_terminal_commands() {
    let candidate_json = r#"{"files":[{"path":"app.rs","content":"nested { } \"\""}]}"#;
    let text = format!("noise {{unrelated\n{candidate_json}\nextra output");
    assert_eq!(candidate(&text), Some(candidate_json));
    assert_eq!(candidate("{\"files\":[{}]}"), None)
}
