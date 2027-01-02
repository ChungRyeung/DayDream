//! PC delivery receipts. Serialized by the sole host. A lost response is
//! never replayed. Reconciliation closes an unclaimed slot first, so a
//! delayed first delivery cannot race a new explicit user request.
use super::*;
use serde::{Deserialize, Serialize};
use serde_json::json;
#[derive(Serialize, Deserialize, Clone)]
struct Entry {
    key: String,
    action: String,
    run: String,
    at: u64,
    state: String,
    seen: bool,
}
const OLD: &str = "REQUEST_CLOSED_OR_UNKNOWN";
const LIMIT: usize = 2048;
const FILE: &str = "pc-receipts.json";
fn journal(dir: &Path) -> Result<Vec<Entry>> {
    let p = dir.join(FILE);
    if !p.try_exists().map_err(|_| OLD)? {
        return Ok(Vec::new());
    }
    read_json(&p)
}
fn persist(dir: &Path, log: &[Entry]) -> Result<()> {
    save(&dir.join(FILE), &log)
}
fn close(row: &mut Entry) {
    if row.state == "reserved" {
        row.state = "not_received".into()
    }
}
fn view(row: &Entry) -> serde_json::Value {
    let hint = match row.state.as_str() {
        "reserved" => "아직 미확인 · 접수 확인으로 전송 창을 닫으세요.",
        "not_received" => "미접수 확인 · 현재 상태를 검토한 후 새 요청으로 진행할 수 있습니다.",
        "completed" => "응답 생성 완료 · 해당 실행의 진행 상태와 영수증을 확인하세요.",
        "error" => "접수 후 오류 · 변경 여부와 복구 기록을 먼저 확인하세요.",
        _ => "접수됨 · 결과 미확인 · 실행, 원본, 백업 기록을 대조하세요.",
    };
    json!({"id":row.key,"action":row.action,"run":row.run,"time":row.at,"state":row.state,"seen":row.seen,"hint":hint})
}
pub(super) fn command(core: &Core, args: &[&str]) -> Result<String> {
    let mut log = journal(&core.dir)?;
    let response = match args {
        ["reserve", action, id]
            if !action.is_empty()
                && action.len() < 48
                && action
                    .bytes()
                    .all(|c| c.is_ascii_lowercase() || c == b'-' || c == b'_') =>
        {
            if log.len() >= LIMIT {
                let i = log
                    .iter()
                    .position(|r| r.seen && !matches!(r.state.as_str(), "received" | "reserved"))
                    .ok_or("REQUEST_REVIEW_REQUIRED")?;
                log.remove(i);
            }
            let key = nonce()?;
            log.push(Entry {
                key: key.clone(),
                action: action.to_string(),
                run: if core.runs.contains_key(*id) {
                    id.to_string()
                } else {
                    String::new()
                },
                at: epoch(),
                state: "reserved".into(),
                seen: false,
            });
            key
        }
        ["list"] | ["all"] => {
            let rows = log
                .iter()
                .rev()
                .filter(|row| !row.seen || args[0] == "all")
                .take(250)
                .map(view)
                .collect::<Vec<_>>();
            return Ok(json!(rows).to_string());
        }
        [op @ ("inspect" | "ack" | "get"), id] => {
            let row = log.iter_mut().find(|r| r.key == *id).ok_or(OLD)?;
            if *op == "get" {
                return Ok(view(row).to_string());
            }
            close(row);
            if *op == "ack" {
                row.seen = true
            }
            view(row).to_string()
        }
        _ => return Err(OLD.into()),
    };
    persist(&core.dir, &log)?;
    Ok(response)
}
pub(super) fn deliver(
    core: &mut Core,
    key: Option<&String>,
    op: &str,
    call: impl FnOnce(&mut Core) -> Result<String>,
) -> Result<String> {
    let Some(key) = key else { return call(core) };
    let mut log = journal(&core.dir)?;
    let row = log
        .iter_mut()
        .find(|r| {
            r.key == *key
                && r.state == "reserved"
                && r.action == op
                && epoch().saturating_sub(r.at) < 120
        })
        .ok_or(OLD)?;
    row.state = "received".into();
    persist(&core.dir, &log)?;
    let answer = call(core);
    let row = log.iter_mut().find(|r| r.key == *key).ok_or(OLD)?;
    row.state = if answer.is_ok() { "completed" } else { "error" }.into();
    if let Ok(id) = &answer
        && core.runs.contains_key(id.trim())
    {
        row.run = id.trim().to_string();
    }
    persist(&core.dir, &log).map_err(|_| "REQUEST_UNKNOWN")?;
    answer
}
#[test]
fn reconciliation_closes_an_undelivered_slot_only() {
    let mut e = Entry {
        key: String::new(),
        action: "start".into(),
        run: String::new(),
        at: 0,
        state: "reserved".into(),
        seen: false,
    };
    close(&mut e);
    assert_eq!(e.state, "not_received");
    e.state = "received".into();
    close(&mut e);
    assert_eq!(e.state, "received");
}
