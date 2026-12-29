//! Read-only projections of historical PC data. Record IDs are abbreviated.
//! No stored names, command lines, paths, bodies, authentication metadata,
//! pairing material, personal memories or hook definitions leave this module.
#![forbid(unsafe_code)]
use chrono::{DateTime, Utc};
use dd_storage::Profile;
use serde_json::Value;
use std::{collections::BTreeMap, fmt::Write};

type Call = (String, String, u64, u64);
type Checked<T> = Result<T, String>;
const BAD: &str = "PROFILE_RECORD_UNREADABLE";
const EMPTY: &str = "저장된 기록이 없습니다.";
const LIMIT: usize = 200;

fn tag(raw: &str, index: usize) -> String {
    if raw.len() == 36
        && raw.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
    {
        format!("{}…", &raw[..8])
    } else {
        format!("#{index:03}")
    }
}
fn date(value: Option<&str>) -> String {
    value
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok())
        .map(|d| d.with_timezone(&Utc).format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| "시간 미상".into())
}
fn state(value: &str) -> &str {
    match value {
        "queued"
        | "running"
        | "waiting_hook_approval"
        | "waiting_handoff"
        | "paused"
        | "superseded"
        | "waiting_selection"
        | "reject_pending"
        | "report_ready"
        | "waiting_tool_approval"
        | "cancelling"
        | "cancelled"
        | "stopped"
        | "failed"
        | "proposal_ready"
        | "preparing"
        | "waiting_approval"
        | "review_blocked"
        | "applying"
        | "applied"
        | "rejected"
        | "recovery_required"
        | "undone"
        | "partially_undone"
        | "recovered_with_changes"
        | "pending"
        | "aborted_before_write"
        | "failed_rolled_back"
        | "partial"
        | "undoing" => value,
        _ => "unknown",
    }
}
pub(crate) fn provider(name: &str) -> &str {
    match name {
        "codex" | "claude" | "gemini" | "ollama" | "lmstudio" | "isolated" | "antigravity"
        | "manual" | "anthropic-api" | "openai-api" | "gemini-api" | "xai-api" => name,
        _ => "기타",
    }
}
// Only display short public-looking model IDs. Avoid private namespaces,
// paths, URLs, long random identifiers, raw aliases or account nicknames.
pub(crate) fn model(name: &str) -> &str {
    let suffix = name.rsplit('/').next().unwrap_or("");
    if suffix.is_empty()
        || suffix.len() > 72
        || !suffix.as_bytes()[0].is_ascii_alphanumeric()
        || !suffix
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.:".contains(&b))
        || suffix.split(['-', '_', ':', '.']).any(|s| s.len() > 24)
        || suffix.contains("..")
        || dd_pty::looks_secret(name)
        || ![
            "gpt", "o1", "o3", "o4", "claude", "sonnet", "opus", "haiku", "gemini", "gemma",
            "qwen", "mistral", "llama", "deepseek", "codex", "grok", "phi", "devstral", "granite",
            "glm", "kimi", "minimax",
        ]
        .iter()
        .any(|p| suffix.to_ascii_lowercase().starts_with(p))
    {
        "모델 비공개"
    } else {
        suffix
    }
}
fn history(lines: &str) -> String {
    let mut out = String::from("이전 실행 기록 · 최근 200건 · UTC\n");
    if lines.trim().is_empty() {
        out.push_str(EMPTY)
    }
    for (n, line) in lines.lines().take(LIMIT).enumerate() {
        let mut parts = line.splitn(3, "  ");
        let id = tag(parts.next().unwrap_or_default(), n + 1);
        let status = state(parts.next().unwrap_or_default());
        let at = date(parts.next());
        let _ = writeln!(out, "{at}  {id}  {status}");
    }
    out
}

#[derive(Default)]
struct Totals {
    calls: u64,
    unknown: u64,
    input: u128,
    output: u128,
}
impl Totals {
    fn add(&mut self, counters: Option<(u64, u64)>) {
        self.calls += 1;
        if let Some((input, output)) = counters {
            self.input += u128::from(input);
            self.output += u128::from(output);
        } else {
            self.unknown += 1
        }
    }
}
#[derive(Default)]
struct Meter {
    total: Totals,
    by_model: BTreeMap<(String, String), Totals>,
    unsent: u64,
}
impl Meter {
    fn push(&mut self, name: &str, id: &str, counters: Option<(u64, u64)>) {
        self.total.add(counters);
        let key = (provider(name).to_string(), model(id).to_string());
        self.by_model.entry(key).or_default().add(counters);
    }
    fn historical(&mut self, row: &Value) {
        if row["state"] == "unsent" || row["awaitingSend"] == true {
            self.unsent += 1;
            return;
        }
        let name = row["provider"].as_str().unwrap_or_default();
        let id = row["model"].as_str().unwrap_or_default();
        let counter = |k: &str| row[k].as_u64().filter(|n| *n <= 10_000_000_000);
        let counts = if row["state"] == "reported" {
            counter("input").zip(counter("output")).map(|(mut i, o)| {
                // Claude can report cache traffic outside its input counter.
                if matches!(name, "claude" | "anthropic-api")
                    && row["cacheBasis"] == "separate-field"
                {
                    i += counter("cached").unwrap_or(0) + counter("written").unwrap_or(0);
                }
                (i, o)
            })
        } else {
            None
        };
        self.push(name, id, counts);
    }
    fn render(&self) -> String {
        let total = &self.total;
        let mut out = format!(
            "보낸 요청 {}회 · 미집계 {}회 · 미전송 {}회\n",
            total.calls, total.unknown, self.unsent
        );
        if total.calls == total.unknown {
            out.push_str("보고된 토큰 수가 없습니다.\n");
        } else {
            let _ = writeln!(
                out,
                "보고된 토큰 {} · 입력 {} · 출력 {}",
                total.input + total.output,
                total.input,
                total.output
            );
        }
        for ((name, id), sum) in self.by_model.iter().take(LIMIT) {
            let usage = if sum.calls == sum.unknown {
                "토큰 정보 없음".to_owned()
            } else {
                format!("입력 {} · 출력 {}", sum.input, sum.output)
            };
            let _ = writeln!(
                out,
                "{name} / {id}  {}회 · {usage} · 미집계 {}회",
                sum.calls, sum.unknown
            );
        }
        if self.by_model.len() > LIMIT {
            let _ = writeln!(out, "표시 생략 {}개 모델", self.by_model.len() - LIMIT);
        }
        out
    }
}

fn usage(records: Vec<(String, String)>, current: Vec<Call>) -> Checked<String> {
    let mut past = Meter::default();
    let mut native = Meter::default();
    for (_, data) in records {
        let entries: Vec<Value> = serde_json::from_str(&data).map_err(|_| BAD)?;
        for entry in entries {
            past.historical(&entry)
        }
    }
    for (name, id, i, o) in current {
        native.push(&name, &id, (i != 0 || o != 0).then_some((i, o)))
    }
    Ok(format!(
        "DayDream 사용량\n{}\n이전 프로필 · 최근 실행 최대 200건\n{}\n기록된 사용량만 표시합니다. 계정 한도와 잔여량은 제공사에서 확인하세요.",
        native.render(),
        past.render()
    ))
}

fn on_off(v: &Value, yes: &str, no: &str) -> String {
    match v.as_bool() {
        Some(true) => yes.into(),
        Some(false) => no.into(),
        None => "미상".into(),
    }
}
fn label(kind: &str, row: &Value) -> Checked<String> {
    if !row.is_object() {
        return Err(BAD.into());
    }
    let at = date(row["createdAt"].as_str());
    Ok(match kind {
        "role-resources" => {
            let roles = row.as_object().ok_or(BAD)?;
            let count = |key: &str| {
                roles
                    .values()
                    .filter_map(|role| role[key].as_array())
                    .map(Vec::len)
                    .sum::<usize>()
            };
            format!(
                "역할 {}개 · 스킬 연결 {}건 · 훅 연결 {}건",
                roles.len(),
                count("skills"),
                count("hooks")
            )
        }
        "remote-device" => {
            let status = if row["revokedAt"].is_null() {
                "이전 페어링"
            } else {
                "해제됨"
            };
            format!(
                "기기 · {status} · 마지막 사용 {}",
                date(row["lastSeen"].as_str())
            )
        }
        "personal-bot" => {
            let name = provider(row["provider"].as_str().unwrap_or_default());
            let mode = on_off(&row["localOnly"], "로컬 전용", "일반");
            let paused = on_off(&row["paused"], "중지", "대기");
            format!("봇 · {name} · {mode} · {paused} · {at}")
        }
        "automation-v1" | "bot-rule" => {
            let owner = if kind == "bot-rule" {
                "봇"
            } else {
                "워크플로우"
            };
            let trigger = match row["config"]["kind"].as_str() {
                Some("interval") => "간격",
                Some("cron") => "일정",
                Some("file") => "파일",
                Some("event") => "이벤트",
                Some("memory") => "기억",
                Some("checkup") => "점검",
                _ => "기타",
            };
            let status = on_off(&row["enabled"], "활성 설정", "비활성 설정");
            let runs = row["count"]
                .as_u64()
                .map(|n| n.to_string())
                .unwrap_or_else(|| "–".into());
            format!("{owner} · {trigger} · {status} · 기록 횟수 {runs}")
        }
        "receipt" | "file-receipt" | "file-group" => {
            let kind = match kind {
                "receipt" => "코드",
                "file-receipt" => "파일",
                _ => "파일 그룹",
            };
            let status = state(row["state"].as_str().unwrap_or_default());
            format!("{kind} · {status} · {at}")
        }
        _ => return Err("UNKNOWN_CATALOG".into()),
    })
}

pub fn summary(profile: &Profile, op: &str, usage_rows: Vec<Call>) -> Checked<String> {
    if !profile.valid() {
        return Err("PROFILE_CHANGED".into());
    }
    let out = match op {
        "history" => history(&profile.history()?),
        "usage" => usage(profile.records("measured-usage-v1")?, usage_rows)?,
        _ => {
            let (title, kinds): (&str, &[&str]) = match op {
                "skills" => ("이전 실행의 역할별 스킬·훅 연결 기록", &["role-resources"]),
                "devices" => (
                    "이전 기기 기록 · 재사용하려면 다시 연결하세요",
                    &["remote-device"],
                ),
                "bots" => ("이전 개인 봇 설정", &["personal-bot"]),
                "automation" => (
                    "이전 자동화 설정 · 현재 실행 상태와 별도",
                    &["automation-v1", "bot-rule"],
                ),
                "receipts" => (
                    "이전 적용 및 복구 기록",
                    &["receipt", "file-receipt", "file-group"],
                ),
                _ => return Err("UNKNOWN_CATALOG".into()),
            };
            let mut text = format!("{title}\n유형별 최근 200건 · 읽기 전용 · UTC\n");
            let mut count = 0;
            for kind in kinds {
                for (key, data) in profile.records(kind)? {
                    count += 1;
                    let row: Value = serde_json::from_str(&data).map_err(|_| BAD)?;
                    let _ = writeln!(text, "{}  {}", tag(&key, count), label(kind, &row)?);
                }
            }
            if count == 0 {
                text.push_str(EMPTY)
            }
            text
        }
    };
    if !profile.valid() {
        return Err("PROFILE_CHANGED".into());
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn masks_untrusted_records() {
        let test = json!({"provider":"private","state":"private","name":"private","config":{"kind":"private"},"dir":"private","role":{"skills":[{"name":"private"}],"hooks":[{"name":"private"}]}});
        for kind in [
            "role-resources",
            "remote-device",
            "personal-bot",
            "automation-v1",
            "bot-rule",
            "receipt",
            "file-receipt",
            "file-group",
        ] {
            assert!(!label(kind, &test).unwrap().contains("private"));
        }
        assert!(!history("private  private  private\n").contains("private"));
        assert!(
            history("53de5d14-c3fb-475d-b2d2-6d239e674d45  waiting_approval  2025-05-18T02:30:00Z")
                .contains("2025-05-18 02:30  53de5d14…  waiting_approval")
        );
    }

    #[test]
    fn cache_is_counted_once_and_missing_usage_is_unknown() {
        let entries = json!([
            {"state":"reported","provider":"claude","model":"claude-sonnet-4","cacheBasis":"separate-field","input":30,"cached":10,"written":5,"output":4},
            {"state":"reported","provider":"codex","model":"gpt-5","cacheBasis":"input-detail","input":12,"cached":6,"output":3},
            {"state":"unknown","model":"private","provider":"private"},
            {"state":"unsent","input":77,"output":11}
        ]);
        let text = usage(
            vec![("run".into(), entries.to_string())],
            vec![("ollama".into(), "private/gemma4:e4b".into(), 23, 9)],
        )
        .unwrap();
        assert!(text.contains("입력 57 · 출력 7"));
        assert!(text.contains("미집계 1회 · 미전송 1회"));
        assert!(text.contains("입력 23 · 출력 9"));
        assert!(!text.contains("private"));
    }
}
