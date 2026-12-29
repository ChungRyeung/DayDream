use super::*;
use serde_json::Value;
impl Review {
    pub(in crate::standalone::runner) fn is_retention(&self) -> bool {
        self.page.starts_with("ret_")
    }
}
impl Runner {
    pub(super) fn retention_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let field = |i: usize| args.get(i).map(String::as_str).ok_or(INVALID);
        let data = &self.review.retention;
        let page = self.review.page;
        let mut notice = String::new();
        match cmd {
            "rt.rv_ret" | "rt.rv_ret_find" => {}
            "rt.rv_ret_options" if page == "ret_list" => {
                self.review.page = "ret_options";
                return Ok(notice);
            }
            "rt.rv_ret_open" if page == "ret_list" => {
                let choice = field(2)?;
                let row = data["rows"]
                    .as_array()
                    .ok_or(INVALID)?
                    .iter()
                    .find(|r| r["stamp"] == choice)
                    .ok_or(INVALID)?
                    .clone();
                self.review.page = "ret_item";
                self.review.retention = row;
                return Ok(notice);
            }
            "rt.rv_ret_rule" if page == "ret_options" => {
                call(
                    "review",
                    &[
                        "backups",
                        "rule",
                        data["revision"].as_str().ok_or(INVALID)?,
                        field(0)?,
                        field(1)?,
                        field(2)?,
                    ],
                )?;
                notice = "보관 기준을 저장하고 기존 만료 예고를 취소했습니다.".into();
            }
            _ if page == "ret_item" => {
                let op = cmd.strip_prefix("rt.rv_ret_").ok_or(INVALID)?;
                if !data["actions"]
                    .as_array()
                    .is_some_and(|a| a.iter().any(|s| s == op))
                {
                    return Err(INVALID.into());
                }
                let receipt = data["receipt"].as_str().ok_or(INVALID)?;
                if matches!(op, "retire" | "cleanup") && field(0)? != receipt {
                    return Err("영수증 ID 전체를 입력하세요.".into());
                }
                let msg = call(
                    "review",
                    &[
                        "backups",
                        op,
                        data["run"].as_str().ok_or(INVALID)?,
                        receipt,
                        data["stamp"].as_str().ok_or(INVALID)?,
                    ],
                )?;
                notice = if msg == "OK" {
                    "보관 요청을 처리했습니다.".into()
                } else {
                    msg
                };
            }
            _ => return Err(INVALID.into()),
        }
        let (term, scope) = if cmd == "rt.rv_ret_find" {
            (field(0)?, field(1)?)
        } else {
            ("", "all")
        };
        let text = call("review", &["backups", "find", term, scope])?;
        let report: Value = serde_json::from_str(&text).map_err(|_| INVALID)?;
        self.review_open(
            "ret_list",
            report["summary"].as_str().ok_or(INVALID)?.into(),
        )?;
        self.review.rows = report["rows"]
            .as_array()
            .ok_or(INVALID)?
            .iter()
            .map(|r| {
                Ok((
                    r["label"].as_str().ok_or(INVALID)?.into(),
                    r["stamp"].as_str().ok_or(INVALID)?.into(),
                ))
            })
            .collect::<Reply<Vec<_>>>()?;
        self.review.current = term.into();
        self.review.stamp = scope.into();
        self.review.retention = report;
        Ok(notice)
    }
    pub(super) fn retention_page(&self) -> Page {
        let r = &self.review;
        let data = &r.retention;
        let mut q = Page::new("백업 보관 관리", &self.data);
        match r.page {
            "ret_list" => {
                q.entry("실행 ID 또는 영수증 검색", 'e', &r.current);
                q.choice(
                    "표시 범위",
                    &r.stamp,
                    &[
                        ("전체".into(), "all".into()),
                        ("기한 임박 · 경과 · 안내 · 보류".into(), "due".into()),
                    ],
                );
                if !r.rows.is_empty() {
                    q.choice("백업 기록", "", &r.rows);
                    q.btn("선택한 백업", "rt.rv_ret_open")
                }
                q.btn("검색", "rt.rv_ret_find");
                q.btn("보관 기준", "rt.rv_ret_options")
            }
            "ret_options" => {
                q.entry(
                    "보관 일수 · 0 무기한 · 최대 3650",
                    'e',
                    &data["days"].to_string(),
                );
                q.entry("사전 안내 일수 · 1~90", 'e', &data["warning"].to_string());
                q.entry(
                    "용량 알림 MiB · 0 끄기 · 최대 1048576",
                    'e',
                    &data["capacity"].to_string(),
                );
                q.confirm(
                    "보관 기준 저장",
                    "rt.rv_ret_rule",
                    "보관 기준을 변경하고 기존 만료 예고를 모두 취소할까요?",
                )
            }
            "ret_item" => {
                q.body = format!(
                    "{}\n\n보호 고정은 만료 예고를 취소합니다. 만료 시 해당 체크포인트로 돌아갈 수 없습니다. 원본 기록과 외부 내보내기 파일은 유지됩니다.",
                    data["detail"].as_str().unwrap_or("")
                );
                let has = |s: &str| {
                    data["actions"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|x| x == s))
                };
                if has("pin") {
                    q.btn("보호 고정", "rt.rv_ret_pin")
                }
                if has("unpin") {
                    q.confirm(
                        "고정 해제",
                        "rt.rv_ret_unpin",
                        "이 백업의 개인 고정을 해제할까요? 필수 보호는 계속됩니다.",
                    )
                }
                if has("schedule") {
                    q.confirm("만료 예고","rt.rv_ret_schedule","보관 기간과 사전 안내 기간이 모두 지난 뒤 만료 검토를 허용할까요? 자동 삭제되지 않습니다.")
                }
                if has("cancel") {
                    q.btn("예고 취소", "rt.rv_ret_cancel")
                }
                if has("retire") || has("cleanup") {
                    q.entry("삭제를 확인할 영수증 ID 전체", 'e', "");
                    if has("retire") {
                        q.confirm(
                            "만료 확정",
                            "rt.rv_ret_retire",
                            "이 체크포인트만 영구 삭제할까요? 여기서 다시 시작할 수 없게 됩니다.",
                        )
                    } else {
                        q.confirm(
                            "보류 사본 정리",
                            "rt.rv_ret_cleanup",
                            "만료한 체크포인트 사본 삭제를 다시 시도할까요?",
                        )
                    }
                }
            }
            _ => {}
        }
        q.btn("전체 목록", "rt.rv_ret");
        if !self.snap.run.is_empty() {
            q.btn("현재 실행", "rt.node")
        }
        q.btn("현황 · 기록", "rt.reports");
        q
    }
}
