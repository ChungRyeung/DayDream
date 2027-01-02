//! Every tool and every return to a local role has a separate PC decision.
use super::{INVALID, Reply, Runner, Step, Tab};
use crate::standalone::ui::Page;
use serde_json::Value;

fn tr(ko: &'static str, en: &'static str) -> &'static str {
    if crate::prefs::english() { en } else { ko }
}

impl Runner {
    pub(super) fn local_tool_page(&self, s: &Step) -> Page {
        let v: Value = serde_json::from_str(&self.data).unwrap_or_default();
        let request = v["request"].as_str().unwrap_or("");
        let result = v["result"].as_str();
        let mut page = Page::new(
            tr("로컬 도구 · 단계별 승인", "Local tools · Per-step approval"),
            format!(
                "{} · {} · {} #{}\n{} {}/{} · {} {} · {} {}/2 · {} {}/2\n\n{}",
                s.label,
                s.provider,
                s.model,
                s.attempt.chars().take(8).collect::<String>(),
                tr("호출", "Calls"),
                v["calls"],
                v["limit"],
                tr("잔여", "Remaining"),
                v["remaining"],
                tr("검사", "Checks"),
                v["checks"],
                tr("분석", "Inspections"),
                v["inspections"],
                tr(
                    "작업 사본에서 승인한 도구만 실행합니다. 중간 검사는 원본 적용을 승인할 수 없습니다.",
                    "Only reviewed tools run on working copies. Intermediate checks cannot authorize project changes."
                )
            ),
        );
        if v["running"] == true {
            page.body
                .push_str(tr("\n\n도구 실행 중…", "\n\nTool running…"));
            page.confirm(
                tr("중지", "Stop"),
                "rt.stop",
                tr("현재 도구를 중지할까요?", "Stop this tool?"),
            );
        } else if let Some(result) = result {
            page.body.push_str(&format!(
                "\n\n{request}\n{}\n{}\n\n{result}",
                v["hash"].as_str().unwrap_or(""),
                tr("돌려줄 내용", "Reviewed result")
            ));
            page.confirm(tr("결과 전달 · 계속","Return and continue"),"rt.local_tools_send",tr("선택한 작업 사본과 표시된 결과를 같은 로컬 역할에 보내 한 번 더 호출할까요?","Send the working copy and this result to the same local role for one more call?"));
        } else if !self.ticket.is_empty() {
            let paths = v["files"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
                .collect::<Vec<_>>()
                .join(", ");
            page.body.push_str(&format!(
                "\n\n{}\n{}\n{}\n\n{}\n{paths}",
                request,
                v["runner"].as_str().unwrap_or(""),
                v["hash"].as_str().unwrap_or(""),
                tr("선택된 역할 범위", "Allowed role scope")
            ));
            if v["detail"] == true && request == "@check" {
                page.body.push_str(tr(
                    "\n실패 상세가 결과 검토에 표시됩니다.",
                    "\nFailure details will appear in the result review.",
                ));
            }
            page.confirm(tr("한 번 허용","Allow once"),"rt.local_tools_allow",tr("현재 작업 사본에 한해 표시한 요청을 실행할까요? 결과 전달은 별도입니다.","Run this tool against the selected copy? The result will be reviewed separately."));
        } else if s.state == "ready" {
            page.btn(tr("작업 검토", "Review task"), "rt.task");
        } else if v["remaining"] == 0 || v["consumed"] == true {
            page.body.push_str(tr(
                "\n\n호출 한도에 도달했거나 이미 처리한 요청입니다.",
                "\n\nNo calls remain or this request has already been processed.",
            ));
        } else if !request.is_empty() {
            page.body.push_str(&format!("\n\n{request}"));
            if request == "@check" {
                let choices = ["node", "pytest", "python", "vitest", "cargo"]
                    .map(|k| (k.to_string(), k.to_string()));
                page.choice(tr("고정 검사기", "Fixed checker"), "node", &choices);
            }
            page.btn(tr("검토할 범위", "Review scope"), "rt.local_tools_review");
        } else {
            page.body.push_str(&format!(
                "\n\n{}\n{}",
                tr(
                    "실행할 요청이 없거나 제안을 먼저 검토해야 합니다.",
                    "No request detected, or a file proposal needs review first."
                ),
                v["reason"].as_str().unwrap_or("")
            ));
        }
        if s.state == "waiting" {
            page.btn(tr("출력 채택", "Adopt output"), "rt.handoff_capture");
            page.btn(tr("결과 전달", "Send result"), "rt.finish");
        }
        page.btn(tr("다시 읽기", "Refresh"), "rt.local_tools");
        page.btn(tr("노드로", "Node"), "rt.node");
        page
    }
    pub(super) fn local_tool_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let step = self.step()?.clone();
        if step.local_steps < 2 || !step.generates() {
            return Err(INVALID.into());
        }
        let run = &self.snap.run;
        let data = match cmd {
            "rt.local_tools" => step.call(run, "local-info", &[])?,
            _ if self.tab != Tab::LocalTools => return Err(INVALID.into()),
            "rt.local_tools_review" => step.call(
                run,
                "local-plan",
                &[args.first().map_or("", String::as_str)],
            )?,
            "rt.local_tools_allow" if !self.ticket.is_empty() => {
                step.call(run, "local-run", &[&self.ticket])?
            }
            "rt.local_tools_send" if !self.ticket.is_empty() => {
                step.call(run, "generate", &[&self.ticket])?;
                self.view(Tab::Node);
                self.refresh()?;
                return Ok(tr(
                    "승인한 결과로 같은 역할을 이어갑니다.",
                    "Continuing the same role with the approved result.",
                )
                .into());
            }
            _ => return Err(INVALID.into()),
        };
        let state: Value = serde_json::from_str(&data).map_err(|_| INVALID)?;
        self.refresh()?;
        self.view(Tab::LocalTools);
        self.ticket = state["key"].as_str().unwrap_or_default().into();
        self.data = data;
        Ok(String::new())
    }
}
