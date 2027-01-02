//! Mobile actions are derived from current PC facts and policy on each grant.
use super::DENIED;
use crate::{Result, V, flag, id, list, require, text};
use std::collections::HashSet;

const COMMON: &[&str] = &[
    "cancel", "proceed", "approve", "reject", "withdraw", "prepare", "retry", "comment", "decide",
    "undo", "recover",
];
pub(super) fn allowed(s: &str) -> bool {
    COMMON.contains(&s) || matches!(s, "answer" | "human")
}

pub(super) fn scope(v: &V) -> Result<V> {
    let visible = match text(v, "kind")? {
        "run" => {
            !flag(v, "paidGraph")?
                && !flag(v, "private")?
                && !flag(v, "cycle")?
                && (!flag(v, "bot")? || flag(v, "sharedBot")?)
        }
        "bot" => flag(v, "shared")? && !flag(v, "private")? && flag(v, "local")?,
        "plan" => {
            flag(v, "published")?
                && flag(v, "sources")?
                && !flag(v, "private")?
                && flag(v, "pin")?
                && flag(v, "routes")?
        }
        _ => return Err(DENIED),
    };
    Ok(visible.into())
}

// This second check runs against the actual question, tool or reviewed
// candidate. A mobile button or run cursor alone cannot authorize its payload.
pub(super) fn confirm(v: &V) -> Result<V> {
    let permitted = match text(v, "action")? {
        "human" => {
            flag(v, "current")? && flag(v, "safe")? && flag(v, "choice")? && flag(v, "graph")?
        }
        "answer" => flag(v, "current")? && flag(v, "safe")?,
        "decide" => {
            flag(v, "current")?
                && match text(v, "decision")? {
                    "deny" => true,
                    "allow_once" => !flag(v, "paid")? && !flag(v, "sensitive")? && flag(v, "safe")?,
                    _ => false,
                }
        }
        "approve" => {
            flag(v, "safe")?
                && (!flag(v, "externalCheck")? || (flag(v, "isolated")? && !flag(v, "postTest")?))
        }
        _ => false,
    };
    require(permitted, DENIED)?;
    Ok(true.into())
}

pub(super) fn controls(v: &V) -> Result<V> {
    let mut actions: Vec<&str> = vec![];
    let mut notes: Vec<&str> = vec![];
    for a in list(v, "pc")? {
        let a = a.text().ok_or(DENIED)?;
        if COMMON.contains(&a) && !actions.contains(&a) {
            actions.push(a);
        }
    }
    if flag(v, "human")? {
        actions.push("human");
    } else if flag(v, "waitingHuman")? {
        notes.push("human");
    }
    let state = text(v, "state")?;
    match state {
        "waiting_hook_approval" => notes.push("hook"),
        "waiting_handoff" | "paused" => notes.push("direct"),
        _ => {}
    }
    match text(v, "tool")? {
        "paid_pc" => notes.push("paid"),
        "sensitive_pc" => notes.push(if flag(v, "reviewTool")? {
            "recipient"
        } else {
            "sensitive"
        }),
        _ => {}
    }
    if flag(v, "toolExpired")? {
        actions.retain(|x| *x != "decide");
    }
    if flag(v, "answer")?
        && !matches!(
            state,
            "queued" | "running" | "cancelling" | "paused" | "preparing"
        )
    {
        actions.push("answer");
        actions.retain(|x| *x != "prepare");
    }
    let local = flag(v, "local")?;
    if flag(v, "canvas")?
        && matches!(
            state,
            "stopped"
                | "failed"
                | "report_ready"
                | "waiting_selection"
                | "review_blocked"
                | "waiting_approval"
                | "proposal_ready"
        )
    {
        if flag(v, "bot")? {
            notes.push("bot");
            actions.retain(|x| *x != "retry");
        } else if flag(v, "published")? {
            if !actions.contains(&"retry") {
                actions.push("retry");
            }
        } else {
            actions.retain(|x| *x != "retry");
            if flag(v, "question")? {
                notes.push(if local { "publish" } else { "cloud" });
            }
        }
    }
    if flag(v, "instructions")? {
        if actions.contains(&"retry") {
            notes.push("instructions");
        }
        actions.retain(|x| !matches!(*x, "comment" | "retry"));
    }
    if flag(v, "steps")? && actions.contains(&"retry") {
        actions.retain(|x| *x != "retry");
        notes.push("steps");
    }
    if flag(v, "closed")? {
        actions.retain(|x| !matches!(*x, "prepare" | "retry" | "comment" | "answer"));
    }
    let original = actions.len();
    if !flag(v, "localAnswer")? {
        actions.retain(|x| *x != "answer");
    }
    if flag(v, "team")? {
        if !flag(v, "canRetry")? {
            actions.retain(|x| *x != "retry");
        }
        if !local || !flag(v, "localRun")? {
            actions.retain(|x| !matches!(*x, "proceed" | "decide"));
        }
        if !local && flag(v, "reviewers")? {
            actions.retain(|x| *x != "prepare");
        }
    }
    if actions.len() != original {
        notes.push("local");
    }
    if state == "waiting_approval" {
        for key in ["check", "existing", "tests", "expired"] {
            if flag(v, key)? {
                notes.push(key);
                actions.retain(|x| *x != "approve");
            }
        }
    }
    if state == "recovery_required" {
        notes.push("recovery");
    }
    let arr = |values: Vec<&str>| V::Arr(values.into_iter().map(V::from).collect());
    Ok(V::object([
        ("actions", arr(actions)),
        ("notes", arr(notes)),
    ]))
}

pub(super) fn command(v: &V) -> Result<V> {
    require(flag(v, "active")? && flag(v, "sameEpoch")?, DENIED)?;
    let action = text(v, "action")?;
    if matches!(
        action,
        "launch" | "bot-reply" | "bot-retract" | "bot-toggle"
    ) {
        return Ok(action.into());
    }
    require(allowed(action), DENIED)?;
    require(flag(v, "cursor")? && flag(v, "version")?, "STALE_RUN")?;
    require(
        list(v, "allowed")?
            .iter()
            .any(|item| item.text() == Some(action)),
        DENIED,
    )?;
    Ok(match action {
        "approve" => "apply",
        "comment" => "comments",
        "decide" => "decision",
        x => x,
    }
    .into())
}

pub(super) fn restore(v: &V) -> Result<V> {
    require(
        flag(v, "version")? && flag(v, "observation")?,
        "STALE_OBSERVATION",
    )?;
    let mut eligible = Vec::new();
    let mut blocked = HashSet::new();
    for row in list(v, "actual")? {
        let group = id(row, "group")?;
        if !flag(row, "matches")? {
            blocked.insert(group);
        }
        if flag(row, "restorable")? && !eligible.contains(&group) {
            eligible.push(group);
        }
    }
    eligible.retain(|g| !blocked.contains(g));
    require(!eligible.is_empty(), "NO_CONFIRMED_FILES")?;
    if text(v, "action")? == "recover" {
        return Ok(V::Arr(vec![]));
    }
    require(text(v, "action")? == "undo", DENIED)?;
    if v.get("groups").is_some() {
        let mut selected = vec![];
        for value in list(v, "groups")? {
            let k = value.text().ok_or("INVALID_GROUP")?;
            require(
                eligible.contains(&k) && !selected.contains(&k),
                "INVALID_GROUP",
            )?;
            selected.push(k);
        }
        require(!selected.is_empty(), "INVALID_GROUP")?;
        eligible = selected;
    }
    Ok(V::Arr(eligible.into_iter().map(V::from).collect()))
}
