//! Schedule migration is distinct from both importing a draft and authorizing
//! future work. Keep unsupported triggers manual until a new PC rule is reviewed.
use super::*;
use serde_json::Value;
use sha2::{Digest, Sha256};

pub(super) fn compatibility(row: &Value) -> std::result::Result<&'static str, String> {
    let cfg = &row["config"];
    let Some(fields) = cfg.as_object() else {
        return Err("수동 · 별도 일정 없음".into());
    };
    let mut reasons = Vec::new();
    let kind = cfg["kind"].as_str().unwrap_or("");
    if !matches!(kind, "interval" | "file" | "checkup" | "cron") {
        reasons.push(if kind == "event" {
            "외부 이벤트 출처와 발신자 재등록"
        } else {
            "일정 종류 미지원"
        });
    }
    if fields.contains_key("dailyCalls") || fields.contains_key("wonPerHour") {
        reasons.push("호출·비용 제한 재검토")
    }
    if fields.contains_key("condition") {
        reasons.push("사용자 조건 재설정")
    }
    if fields.get("useMemory").is_some_and(|v| *v != false) {
        reasons.push("기억 사용 재승인")
    }
    if !matches!(cfg["precheck"].as_str(), Some("always" | "changed")) {
        reasons.push("외부 사전 검사 재등록");
    }
    if fields.keys().any(|k| {
        !matches!(
            k.as_str(),
            "kind"
                | "precheck"
                | "timeZone"
                | "dailyLimit"
                | "flowId"
                | "version"
                | "minutes"
                | "cron"
                | "useMemory"
                | "dailyCalls"
                | "wonPerHour"
                | "condition"
                | "eventType"
                | "repo"
        )
    }) {
        reasons.push("알 수 없는 설정 확인");
    }
    if !cfg["dailyLimit"]
        .as_u64()
        .is_some_and(|v| (1..=1440).contains(&v))
        || row
            .get("count")
            .is_some_and(|v| v.as_u64().is_none() || row["day"].as_str().is_none())
    {
        reasons.push("일일 한도·기존 사용량 확인")
    }
    if cfg["timeZone"]
        .as_str()
        .and_then(|zone| zone.parse::<Tz>().ok())
        .is_none()
    {
        reasons.push("시간대 확인")
    }
    if kind == "cron"
        && cfg["cron"]
            .as_str()
            .and_then(|e| dd_engine::Cron::parse(e).ok())
            .is_none()
    {
        reasons.push("Cron 확인")
    }
    if matches!(kind, "interval" | "checkup")
        && !cfg["minutes"]
            .as_u64()
            .is_some_and(|n| (1..=525600).contains(&n))
    {
        reasons.push("간격 확인");
    }
    if row["logs"].as_array().is_some_and(|logs| {
        logs.iter()
            .any(|l| matches!(l["status"].as_str(), Some("queued" | "pending" | "unknown")))
    }) {
        reasons.push("이전 미완료 실행 확인")
    }
    if !reasons.is_empty() {
        Err(format!("수동 유지 · {}", reasons.join(" / ")))
    } else if kind == "file" {
        Ok("일정 호환 · 파일 변경을 1분 간격으로 확인 · PC 재승인")
    } else {
        Ok("일정 호환 · PC 재승인")
    }
}

pub(super) fn prepare(b: &mut Bot, row: &Value) -> Result<String> {
    let verdict = compatibility(row);
    let cfg = &row["config"];
    // A valid frequency cap also applies to manually prepared runs.
    if let (Some(limit @ 1..=1440), Some(zone)) =
        (cfg["dailyLimit"].as_u64(), cfg["timeZone"].as_str())
        && zone.parse::<Tz>().is_ok()
    {
        b.configure("always", &limit.to_string(), zone)?;
        b.policy.carry_day(row);
    }
    let note = match verdict {
        Err(reason) => reason,
        Ok(note) => {
            let pre = if cfg["kind"] == "file" {
                "changed"
            } else {
                cfg["precheck"].as_str().ok_or("INVALID_PRECHECK")?
            };
            b.configure(
                pre,
                &cfg["dailyLimit"].to_string(),
                cfg["timeZone"].as_str().ok_or("INVALID_TIME_ZONE")?,
            )?;
            match cfg["kind"].as_str() {
                Some("cron") => b.cron = one(cfg["cron"].as_str().ok_or("INVALID_CRON")?),
                Some("file") => b.minutes = 1,
                _ => b.minutes = cfg["minutes"].as_u64().ok_or("INVALID_INTERVAL")?,
            }
            note.into()
        }
    };
    b.policy.record(&note);
    b.policy.migration = note.clone();
    Ok(note)
}

impl Bot {
    pub(super) fn review_schedule(&self, dir: &Path, name: &str) -> Result<(String, String)> {
        // Check fresh workspace inputs and script/material bindings before
        // generating the digest and on every attempt to consume it.
        if self.flow.paid() || (self.auto && !self.flow.local_only) {
            return Err("PC_ONLY".into());
        }
        let mut staged = self.clone();
        staged.resume()?;
        staged.flow.bind(dir)?;
        let stamp = policy::fingerprint(&staged.flow)?;
        let bytes = serde_json::to_vec(&(name, self, stamp)).map_err(|_| "INVALID_BOT")?;
        let digest = format!("{:x}", Sha256::digest(bytes));
        let (root, files) = self.flow.files()?;
        let schedule = if let Some(h) = &self.policy.hook {
            format!(
                "{} · {} · 저장소 {} · 사용자 {}",
                h.event, h.repo, h.repository, h.actor
            )
        } else if !self.cron.is_empty() {
            format!("Cron {}", self.cron)
        } else {
            format!("{}분마다", self.minutes)
        };
        let mode = if self.auto {
            "PC 전용 로컬 자동 진행"
        } else {
            "사본만 준비 · 실행은 수동"
        };
        let condition = if self.policy.changed {
            "선택 파일 변경 시"
        } else {
            "항상"
        };
        let limit = if self.policy.limit == 0 {
            "무제한".to_owned()
        } else {
            format!("{}건", self.policy.limit)
        };
        let origin = if self.policy.legacy.is_empty() {
            String::new()
        } else {
            format!(
                "\n이전 규칙 · {}\n새로 지정한 일정이 있으면 그 설정이 우선합니다.",
                self.policy.migration
            )
        };
        let summary = format!(
            "{name} · {mode}\n{schedule} · {} · {condition}\n일일 한도 {limit} · {} · 기억 {}자\n{} · 선택 파일 {}개 · 호출 상한 {}{origin}\n\n검토한 파일·설정이 달라지면 다시 확인합니다. 지난 실행은 재전송하지 않습니다.",
            if self.zone.is_empty() {
                "UTC"
            } else {
                &self.zone
            },
            self.policy.describe(),
            self.memory.chars().count(),
            one(&root.to_string_lossy()),
            files.len(),
            self.flow.max_calls
        );
        Ok((digest, summary))
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn rule() -> Value {
        json!({"config":{"kind":"interval","minutes":60,"timeZone":"Asia/Seoul","dailyLimit":3,"precheck":"changed","useMemory":false}})
    }
    #[test]
    fn never_automate_unknown_triggers_caps_or_pending_work() {
        assert!(compatibility(&rule()).is_ok());
        for (key, value) in [
            ("kind", json!("event")),
            ("dailyCalls", json!(50)),
            ("wonPerHour", json!(120)),
            ("precheck", json!("registered")),
            ("condition", json!("custom")),
            ("useMemory", json!(true)),
            ("minutes", json!(0)),
            ("extraPolicy", json!({})),
            ("dailyLimit", json!(0)),
        ] {
            let mut row = rule();
            row["config"][key] = value;
            assert!(compatibility(&row).is_err(), "{key}");
        }
        let mut row = rule();
        row["logs"] = json!([{"status":"pending"}]);
        assert!(compatibility(&row).is_err());
    }
}
