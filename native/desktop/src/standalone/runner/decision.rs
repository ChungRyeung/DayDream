use super::*;
use crate::standalone::ui::Page;
use serde_json::Value;
use std::time::{Duration, Instant};

#[derive(Default)]
pub(super) struct Panel {
    deadline: Option<Instant>,
    reason: String,
    summary: String,
    generation: u64,
    baseline: bool,
}
fn clock(ms: u64) -> String {
    let sec = ms / 1000;
    format!(
        "{:02}:{:02}:{:02} UTC",
        sec / 3600 % 24,
        sec / 60 % 60,
        sec % 60
    )
}
impl Panel {
    #[cfg(test)]
    pub(super) fn allow_fixture(&mut self) {
        self.deadline = Some(Instant::now() + Duration::from_secs(5));
    }
    pub(super) fn valid(&self) -> bool {
        self.reason.is_empty() && self.deadline.is_some_and(|d| d > Instant::now())
    }
    fn parse(t: Instant, info: &Value, evidence: &Value, hash: &str) -> Self {
        let mut panel = Self::default();
        let ids = evidence["targets"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut rows = vec![];
        if !ids.is_empty() {
            let current = evidence["current"] == true && info["hash"] == evidence["hash"];
            rows.push(format!(
                "목표 테스트 · {} · {}",
                evidence["runner"].as_str().unwrap_or("—"),
                if current {
                    "현재 회차"
                } else {
                    "근거 확인 필요"
                }
            ));
            if !current {
                panel.reason = "현재 변경본으로 목표 테스트를 다시 실행하세요.".into();
            }
            for id in ids {
                let passed = evidence["executed"]
                    .as_array()
                    .is_some_and(|a| a.contains(id));
                rows.push(format!(
                    "{}  {}",
                    if passed && current {
                        "✓"
                    } else if passed {
                        "이전 실행"
                    } else {
                        "미확인"
                    },
                    id.as_str().unwrap_or("—")
                ));
            }
        }
        if matches!(
            info["state"].as_str(),
            Some("review" | "reject_pending" | "rejected")
        ) {
            if let Some(ids) = evidence["existing"].as_array().filter(|a| !a.is_empty()) {
                rows.push(format!(
                    "기준본과 변경본에서 모두 실패 · 기준본 {}\n{}",
                    evidence["baseline"].as_str().unwrap_or("—"),
                    ids.iter()
                        .filter_map(Value::as_str)
                        .collect::<Vec<_>>()
                        .join("\n")
                ));
                panel.baseline = evidence["accepted"] != true && panel.reason.is_empty();
                if panel.baseline {
                    panel.reason = "기존 실패를 별도로 확인하세요.".into();
                }
            }
            panel.generation = info["generation"].as_u64().unwrap_or(0);
            let remaining = info["remainingMs"].as_u64().unwrap_or(0).min(900_000);
            let when = if panel.generation == 0 {
                "이전 버전 · 재발급 필요".into()
            } else {
                clock(info["expiresAt"].as_u64().unwrap_or(0))
            };
            rows.insert(0,format!("승인 #{}   검사 회차 {}\n검사한 변경본 {}\n승인 기한 {when} · 조회 시 {}초 남음",panel.generation,info["attempt"].as_str().unwrap_or("—"),info["hash"].as_str().unwrap_or("—"),remaining/1000));
            if info["digest"] == hash && info["valid"] == true && remaining > 0 {
                panel.deadline = Some(t + Duration::from_millis(remaining))
            }
            if info["state"] == "reject_pending" {
                rows.push(format!(
                    "철회 가능 시간 · 조회 시 {}초",
                    info["withdrawMs"].as_u64().unwrap_or(0).div_ceil(1000)
                ));
            }
        }
        panel.summary = rows.join("\n");
        panel
    }
    pub(super) fn controls(&self, q: &mut Page, state: &str, same: bool) {
        if !self.summary.is_empty() {
            q.body
                .insert_str(0, &format!("{}\n{}\n\n", self.summary, self.reason));
        }
        if !same {
            return;
        }
        if state == "review" {
            if self.baseline {
                q.confirm(
                    "기존 실패 확인",
                    "rt.accept-existing",
                    "표시된 기존 실패만 이번 회차에 허용할까요? 원본 적용은 별도 승인합니다.",
                );
            }
            if !self.valid() && self.reason.is_empty() {
                q.body
                    .insert_str(0, "승인 기한이 지났습니다. 재발급 후 다시 검토하세요.\n");
            }
            q.confirm(
                "승인 재발급",
                "rt.renew",
                "기존 승인 요청을 무효화하고 같은 변경본을 다시 검토할까요?",
            );
            q.confirm(
                "반려",
                "rt.reject",
                "원본을 유지하고 변경을 반려할까요? 10초 이내에 철회할 수 있습니다.",
            );
        } else if state == "reject_pending" {
            q.btn("반려 철회", "rt.withdraw");
        }
    }
}
impl Runner {
    pub(super) fn load_decision(&mut self) -> Reply<()> {
        let run = &self.snap.run;
        let diff = displayable(call("diff", &[run])?)?;
        let (key, body) = diff.split_once('\n').ok_or(INVALID)?;
        let t = Instant::now();
        let decision: Value =
            serde_json::from_str(&call("decision", &[run])?).map_err(|_| INVALID)?;
        let evidence: Value =
            serde_json::from_str(&call("targets", &[run])?).map_err(|_| INVALID)?;
        self.view(Tab::Diff);
        self.digest = key.trim().into();
        self.decision = Panel::parse(t, &decision, &evidence, &self.digest);
        self.data = body.into();
        Ok(())
    }
}
#[test]
fn evidence_and_generation_follow_the_diff() {
    use serde_json::json;
    let i = json!({"valid":true,"state":"review","generation":2,"remainingMs":1000,"digest":"D","hash":"H"});
    let mut e = json!({"targets":["unit"],"executed":["unit"],"current":true,"hash":"H"});
    assert!(Panel::parse(Instant::now(), &i, &e, "D").valid());
    assert!(!Panel::parse(Instant::now(), &i, &e, "old").valid());
    e["hash"] = json!("other");
    assert!(!Panel::parse(Instant::now(), &i, &e, "D").valid());
}
