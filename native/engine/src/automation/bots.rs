//! Bot identity, deadlines, decisions and resumable queue semantics. Inputs
//! are bounded summaries. No user-authored memory, skill or event text enters.
use crate::{Result, V, flag, id, integer, list, require, text};

fn profile(v: &V) -> Result<V> {
    require(flag(v, "project")?, "BOT_WORKSPACE_MISMATCH")?;
    require(
        !flag(v, "checkup")? || flag(v, "readOnly")?,
        "CHECKUP_READ_ONLY",
    )?;
    require(
        !flag(v, "testRequired")? || flag(v, "tests")?,
        "TEST_REQUIRED",
    )?;
    require(!flag(v, "restricted")? || flag(v, "local")?, "LOCAL_ONLY")?;
    require(!flag(v, "event")? || !flag(v, "local")?, "LOCAL_ONLY")?;
    Ok(true.into())
}
fn context(v: &V) -> Result<V> {
    let skills = list(v, "skills")?;
    require(skills.len() <= 12 && flag(v, "role")?, "BOT_CONTEXT_LIMIT")?;
    let mut enabled = vec![];
    for (i, skill) in skills.iter().enumerate() {
        if skill.flag().ok_or("BOT_CONTEXT_LIMIT")? {
            enabled.push(V::Num(i as i64));
        }
    }
    Ok(V::object([
        ("enabled", V::Arr(enabled)),
        ("memory", flag(v, "memory")?.into()),
    ]))
}

fn quota(v: &V) -> Result<V> {
    let day = id(v, "day")?;
    let today = id(v, "today")?;
    require(today >= day, "CLOCK_MOVED_BACK")?;
    let count = if day == today {
        integer(v, "count")?
    } else {
        0
    };
    let calls = if day == today {
        integer(v, "reserved")?
    } else {
        0
    };
    let limit = integer(v, "limit")?;
    let allowed = integer(v, "allowed")?;
    let need = integer(v, "calls")?;
    require((1..=24).contains(&limit) && count < limit, "DAILY_LIMIT")?;
    let reserved = calls.checked_add(need).ok_or("BOT_DAILY_CALLS")?;
    require(allowed == 0 || reserved <= allowed, "BOT_DAILY_CALLS")?;
    Ok(V::object([
        ("count", (count + 1).into()),
        ("reservedCalls", reserved.into()),
    ]))
}
fn manual(v: &V) -> Result<V> {
    require(id(v, "ruleBot")? == id(v, "bot")?, "BOT_RULE_MISMATCH")?;
    require(
        integer(v, "version")? == integer(v, "expected")?,
        "STALE_BOT_VERSION",
    )?;
    if flag(v, "replay")? {
        require(
            flag(v, "event")?
                && !flag(v, "copy")?
                && flag(v, "sameDefinition")?
                && !matches!(text(v, "status")?, "pending" | "queued"),
            "BOT_EVENT_NOT_REPLAYABLE",
        )?;
        Ok("replay".into())
    } else {
        require(!flag(v, "hookOnly")?, "BOT_WEBHOOK_ONLY")?;
        Ok("manual".into())
    }
}

fn take(v: &V) -> Result<V> {
    let last = id(v, "last")?;
    if last == "unknown" {
        return Ok("disable".into());
    }
    let logs = list(v, "logs")?;
    let Some(oldest) = logs.last() else {
        return Ok(V::Null);
    };
    let waiting = text(v, "waiting")?;
    let defer = flag(oldest, "event")?
        && (flag(v, "busy")? || (!waiting.is_empty() && waiting != text(oldest, "item")?));
    if !defer {
        return Ok(id(oldest, "id")?.into());
    }
    if !waiting.is_empty() {
        for row in logs {
            if text(row, "item")? == waiting {
                return Ok(id(row, "id")?.into());
            }
        }
    }
    Ok(V::Null)
}

fn suspend(v: &V) -> Result<V> {
    let mut changes = Vec::new();
    for row in list(v, "live")? {
        let status = match text(row, "state")? {
            "pending" if flag(row, "sent")? => "unknown",
            "pending" | "queued" | "needs_response" => "skipped",
            _ => return Err("STALE_OCCURRENCE"),
        };
        changes.push(V::from(status));
    }
    Ok(V::Arr(changes))
}

fn accept(v: &V) -> Result<V> {
    if !flag(v, "enabled")? || flag(v, "paused")? || flag(v, "private")? || flag(v, "seen")? {
        return Ok(false.into());
    }
    let origin = v.get("source").ok_or("BOT_SOURCE_REQUIRED")?;
    let event = v.get("event").ok_or("BOT_EVENT_REQUIRED")?;
    let target = id(origin, "kind")?;
    if id(event, "kind")? != target
        || !id(origin, "repo")?.eq_ignore_ascii_case(id(event, "repo")?)
        || integer(event, "at")? < integer(origin, "start")?
    {
        return Ok(false.into());
    }
    let bb = target == "bitbucket_pr";
    Ok((flag(origin, "bitbucket")? == bb
        && flag(event, "bitbucket")? == bb
        && id(origin, "repository")? == id(event, "repository")?
        && id(origin, "actor")? == id(event, "actor")?)
    .into())
}
fn transition(v: &V) -> Result<V> {
    require(
        integer(v, "version")? == integer(v, "expected")?
            && flag(v, "before")? != flag(v, "after")?,
        "STALE_BOT_VERSION",
    )?;
    if flag(v, "after")? && flag(v, "rule")? {
        require(!flag(v, "paused")?, "BOT_PAUSED")?;
    }
    let next = integer(v, "version")?
        .checked_add(1)
        .ok_or("STALE_BOT_VERSION")?;
    Ok(next.into())
}
fn access(v: &V) -> Result<V> {
    require(
        !flag(v, "paused")? && integer(v, "generation")? == integer(v, "expected")?,
        "BOT_PAUSED",
    )?;
    if let Some(rule) = v.get("rule") {
        require(
            id(v, "bot")? == id(rule, "bot")?
                && flag(rule, "enabled")?
                && integer(rule, "version")? == integer(rule, "expected")?,
            "BOT_RULE_PAUSED",
        )?;
    }
    Ok(true.into())
}
pub(super) fn evaluate(op: &str, v: &V) -> Result<V> {
    match op {
        "automation.profile" => profile(v),
        "automation.context" => context(v),
        "automation.quota" => quota(v),
        "automation.manual" => manual(v),
        "automation.take" => take(v),
        "automation.suspend" => suspend(v),
        "automation.event" => accept(v),
        "automation.toggle" => transition(v),
        "automation.access" => access(v),
        "automation.enqueue" => {
            let logs = list(v, "logs")?;
            let mut live = 0;
            for row in logs {
                if matches!(row.text(), Some("pending" | "queued")) {
                    live += 1;
                }
            }
            require(live < 256, "BOT_QUEUE_LIMIT")?;
            Ok(true.into())
        }
        "automation.result" => Ok(matches!(
            text(v, "reason")?,
            "BOT_AUTHORITY_CHANGED"
                | "BOT_BITBUCKET_SETUP"
                | "BOT_CONDITION_CHANGED"
                | "BOT_CONDITION_REQUIRED"
                | "BOT_GH_LOGIN_OR_ACCESS"
                | "BOT_GITHUB_SOURCE_CHANGED"
                | "BOT_PROJECT_CHANGED"
                | "BOT_FILE_CONFLICT"
                | "DELIVERY_UNKNOWN"
                | "PROFILE_CHANGED"
                | "MEMORY_CHANGED"
                | "SECRET_DETECTED"
                | "LOCAL_INFERENCE_REQUIRED"
                | "RESEARCH_MODEL_RESTRICTED"
                | "LOCAL_ONLY_UNVERIFIED"
        )
        .into()),
        _ => Err("INVALID_INPUT"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stopped_delivery_must_not_be_replayed() {
        let rows = [("pending", true), ("pending", false), ("queued", false)]
            .map(|(s, b)| V::object([("state", s.into()), ("sent", b.into())]));
        assert_eq!(
            suspend(&V::object([("live", V::Arr(rows.into()))])),
            Ok(V::Arr(vec![
                "unknown".into(),
                "skipped".into(),
                "skipped".into()
            ]))
        );
    }
    #[test]
    fn clock_reversal_keeps_quota_fenced() {
        let request = |today: &str| {
            V::object([
                ("day", "2027-03-01".into()),
                ("today", today.into()),
                ("limit", 1i64.into()),
                ("allowed", 10i64.into()),
                ("calls", 2i64.into()),
                ("count", 1i64.into()),
                ("reserved", 1i64.into()),
            ])
        };
        assert_eq!(quota(&request("2027-02-28")), Err("CLOCK_MOVED_BACK"));
        assert_eq!(quota(&request("2027-03-01")), Err("DAILY_LIMIT"));
        assert!(quota(&request("2027-03-02")).is_ok());
    }
}
