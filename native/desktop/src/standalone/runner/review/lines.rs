use super::*;
use serde_json::Value;
impl Runner {
    pub(super) fn line_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let id = &self.snap.run;
        let r = &mut self.review;
        let input = |i: usize| args.get(i).map(String::as_str).ok_or(INVALID);
        if cmd == "rt.rv_lines" && r.page == "changes" {
            r.current = input(0)?.into();
            r.page = "lines";
            r.side = "after";
        } else if r.page == "lines" {
            match cmd {
                "rt.rv_line_flip" => r.side = if r.side == "after" { "before" } else { "after" },
                "rt.rv_line_add" => {
                    call(
                        "review",
                        &[
                            "annotate",
                            id,
                            &r.stamp,
                            &r.current,
                            r.side,
                            input(0)?.trim(),
                            input(1)?,
                        ],
                    )?;
                }
                "rt.rv_line_resolve" | "rt.rv_line_reopen" => {
                    call(
                        "review",
                        &[
                            "line-state",
                            id,
                            &r.stamp,
                            &r.current,
                            input(2)?,
                            cmd.trim_start_matches("rt.rv_line_"),
                        ],
                    )?;
                }
                "rt.rv_line_back" => {
                    r.page = "changes";
                    self.data.clear();
                    return Ok(String::new());
                }
                _ => return Err(INVALID.into()),
            }
        } else {
            return Err(INVALID.into());
        }
        let data = call("review", &["lines", id, &r.stamp, &r.current, r.side])?;
        let report: Value = serde_json::from_str(&data).map_err(|_| INVALID)?;
        self.choices.clear();
        let mut rows = vec![format!(
            "{}  ·  {}  ·  검사 회차 {}",
            r.current,
            if r.side == "after" {
                "변경 후"
            } else {
                "변경 전"
            },
            report["attempt"].as_str().unwrap_or_default()
        )];
        for n in report["notes"].as_array().into_iter().flatten() {
            let who = format!(
                "{} L{} · {} · {}",
                n["side"].as_str().unwrap_or(""),
                n["line"],
                if n["resolved"] == true {
                    "해결"
                } else {
                    "미해결"
                },
                n["attempt"].as_str().unwrap_or("")
            );
            let text = n["text"].as_str().unwrap_or_default();
            let old = n["hash"] != report["hash"] || n["attempt"] != report["attempt"];
            rows.push(format!(
                "{} {who}\n{text}",
                if old { "[이전 회차]" } else { "" }
            ));
            self.choices.push((
                format!(
                    "{who} · {}",
                    text.chars()
                        .take(38)
                        .collect::<String>()
                        .replace(['\n', '\r'], " ")
                ),
                n["id"].as_str().ok_or(INVALID)?.into(),
            ));
        }
        rows.push(report["text"].as_str().ok_or(INVALID)?.into());
        self.data = displayable(rows.join("\n\n"))?;
        Ok(String::new())
    }
    pub(super) fn line_page(&self) -> Page {
        let mut q = Page::new("줄별 코드 리뷰", &self.data);
        q.entry("줄 번호", 'e', "1");
        q.entry("검토 의견", 'm', "");
        q.btn("의견 추가", "rt.rv_line_add");
        q.btn(
            if self.review.side == "after" {
                "수정 전 보기"
            } else {
                "수정 후 보기"
            },
            "rt.rv_line_flip",
        );
        if !self.choices.is_empty() {
            q.choice("이전 의견", "", &self.choices);
            q.btn("해결", "rt.rv_line_resolve");
            q.btn("다시 열기", "rt.rv_line_reopen");
        }
        q.btn("파일별 검토", "rt.rv_line_back");
        q
    }
}
