//! All decisions take a snapshot from the current transaction. No state is
//! reconstructed from the UI or from a previous engine process.
use crate::{Result, V, flag, id, integer, list, require, text};
use std::{
    collections::HashSet,
    time::{SystemTime, UNIX_EPOCH},
};

const STALE: &str = "STALE_APPROVAL";
const DAMAGED: &str = "INVALID_WRITE_SET";

fn now() -> Result<i64> {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .ok()
        .and_then(|d| i64::try_from(d.as_millis()).ok())
        .ok_or("NO_PROGRESS")
}

fn approval(v: &V) -> Result<V> {
    let a = v.get("approval").ok_or(STALE)?;
    if let Some(existing) = v.get("decision") {
        require(
            existing.text().is_some()
                && existing == v.get("requested").ok_or(STALE)?
                && id(v, "receipt").is_ok(),
            STALE,
        )?;
        return Ok("link".into());
    }
    let r = v.get("review").ok_or(STALE)?;
    let agrees = || -> Result<bool> {
        Ok(text(v, "state")? == "waiting_approval"
            && !flag(v, "queued")?
            && v.get("receipt").is_none()
            && integer(v, "version")? == integer(a, "stateVersion")?
            && integer(r, "generation")? == integer(a, "generation")?
            && id(r, "reviewHash")? == id(a, "reviewHash")?
            && r.get("acceptExisting") == a.get("acceptExisting")
            && id(r, "policyHash")? == id(v, "policy")?
            && now()? < integer(r, "expiry")?)
    };
    require(agrees().unwrap_or(false), STALE)?;
    Ok("claim".into())
}

fn names<'a>(v: &'a V, key: &str) -> Result<Vec<&'a str>> {
    let mut seen = HashSet::new();
    list(v, key)?
        .iter()
        .map(|s| {
            let s = s.text().ok_or("INVALID_GROUP")?;
            require(!s.is_empty() && seen.insert(s), "INVALID_GROUP")?;
            Ok(s)
        })
        .collect()
}

fn restore(v: &V) -> Result<V> {
    require(
        integer(v, "version")? == integer(v, "requested")?,
        "STALE_RECEIPT",
    )?;
    let state = text(v, "state")?;
    match text(v, "action")? {
        "undo" => {
            require(!flag(v, "expired")?, "BACKUP_EXPIRED")?;
            require(
                matches!(state, "applied" | "partially_undone"),
                "UNDO_NOT_AVAILABLE",
            )?;
            let left = names(v, "left")?;
            let selected = if v.get("groups").is_some() {
                names(v, "groups")?
            } else {
                left.clone()
            };
            require(
                !selected.is_empty() && selected.iter().all(|k| left.contains(k)),
                "INVALID_GROUP",
            )?;
            Ok(V::Arr(selected.into_iter().map(V::from).collect()))
        }
        "recover" | "confirm-kept" => {
            require(state == "partial", "RECOVERY_NOT_REQUIRED")?;
            require(
                id(v, "actual").is_ok() && v.get("actual") == v.get("observation"),
                "STALE_OBSERVATION",
            )?;
            Ok(V::Arr(vec![]))
        }
        _ => Err("INVALID_INPUT"),
    }
}

// A destination must be published before removing its source. Reversal MUST
// undo that order and never select one half of a move independently.
fn order(v: &V) -> Result<V> {
    let reverse = flag(v, "reverse")?;
    let selected = names(v, "selected")?;
    let blocked = names(v, "blocked")?;
    let mut paths = HashSet::new();
    let mut groups = HashSet::new();
    let mut writes = vec![];
    let mut removes = vec![];
    for (i, o) in list(v, "files")?.iter().enumerate() {
        let g = id(o, "group")?;
        groups.insert(g);
        require(paths.insert(id(o, "path")?), DAMAGED)?;
        if !selected.contains(&g) || blocked.contains(&g) {
            require(reverse, DAMAGED)?;
            continue;
        }
        require(!flag(o, "intent")?, "EFFECT_UNKNOWN")?;
        let applied = flag(o, "applied")?;
        let restored = flag(o, "restored")?;
        if reverse && (!applied || restored) {
            continue;
        }
        require(reverse || (!applied && !restored), DAMAGED)?;
        let dest = if flag(o, "remove")? {
            &mut removes
        } else {
            &mut writes
        };
        dest.push(V::Num(i as i64));
    }
    require(
        !selected.is_empty() && selected.iter().all(|g| groups.contains(g)),
        DAMAGED,
    )?;
    writes.extend(removes);
    if reverse {
        writes.reverse();
    }
    Ok(V::Arr(writes))
}

fn finish(v: &V) -> Result<V> {
    let selected = names(v, "selected")?;
    let blocked = names(v, "blocked")?;
    let mut restored = vec![];
    let mut all = true;
    for g in list(v, "groups")? {
        let key = id(g, "id")?;
        if selected.contains(&key) && !blocked.contains(&key) {
            require(!flag(g, "pending")?, "RESTORE_INCOMPLETE")?;
            restored.push(V::from(key));
        } else if !flag(g, "restored")? {
            all = false;
        }
    }
    let state = if !blocked.is_empty() {
        "partial"
    } else if text(v, "direction")? == "rollback" {
        "failed_rolled_back"
    } else if all {
        "undone"
    } else {
        "partially_undone"
    };
    Ok(V::object([
        ("groups", V::Arr(restored)),
        ("state", state.into()),
    ]))
}

fn failure(v: &V) -> Result<V> {
    if !flag(v, "changed")? {
        return Ok("abort".into());
    }
    let hold = flag(v, "stopped")?
        || matches!(
            text(v, "reason")?,
            "NO_PROGRESS"
                | "EFFECT_UNKNOWN"
                | "JOB_UNKNOWN"
                | "EFFECT_TIMEOUT"
                | "EFFECT_UNCONFIRMED"
                | "PROFILE_NO_SPACE"
                | "OWNERSHIP_NO_SPACE"
                | "PROJECT_NO_SPACE"
                | "SPACE_UNAVAILABLE"
                | "BACKUP_CHANGED"
                | "BACKUP_EXPIRED"
                | "NO_BACKUP"
        );
    Ok(if hold { "hold" } else { "rollback" }.into())
}

fn intent(v: &V) -> Result<V> {
    // Absence cannot prove the identity of the process that deleted a file.
    let before = id(v, "before")?;
    let actual = id(v, "actual")?;
    Ok(if actual == before {
        "unchanged"
    } else if flag(v, "present")? && actual == id(v, "planned")? {
        "confirm"
    } else {
        "block"
    }
    .into())
}

pub fn evaluate(op: &str, v: &V) -> Result<V> {
    match op {
        "journal.approve" => approval(v),
        "journal.order" => order(v),
        "journal.restore" => restore(v),
        "journal.finish" => finish(v),
        "journal.failure" => failure(v),
        "journal.intent" => intent(v),
        "journal.restart" => Ok(
            if text(v, "state")? == "preparing" && !flag(v, "changed")? {
                "abort"
            } else {
                "hold"
            }
            .into(),
        ),
        "journal.guard" => {
            require(
                now()?.abs_diff(integer(v, "last")?) <= 60_000,
                "NO_PROGRESS",
            )?;
            require(
                id(v, "expected")? == id(v, "repository")?,
                "REPOSITORY_CHANGED",
            )?;
            if v.get("policy").is_some() {
                require(id(v, "policy")? == id(v, "approved")?, "POLICY_CHANGED")?;
            }
            Ok(true.into())
        }
        _ => Err("INVALID_INPUT"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interrupted_deletion_requires_owner() {
        for (present, actual, expected) in [
            (true, "new", "confirm"),
            (false, "new", "block"),
            (true, "old", "unchanged"),
            (true, "foreign", "block"),
        ] {
            let v = V::object([
                ("present", present.into()),
                ("actual", actual.into()),
                ("before", "old".into()),
                ("planned", "new".into()),
            ]);
            assert_eq!(intent(&v), Ok(expected.into()));
        }
    }
    #[test]
    fn interruptions() {
        for (changed, stopped, reason, action) in [
            (false, false, "LOCKED", "abort"),
            (true, false, "LOCKED", "rollback"),
            (true, true, "LOCKED", "hold"),
            (true, false, "JOB_UNKNOWN", "hold"),
            (true, false, "BACKUP_CHANGED", "hold"),
            (true, false, "PROFILE_NO_SPACE", "hold"),
        ] {
            let v = V::object([
                ("changed", changed.into()),
                ("stopped", stopped.into()),
                ("reason", reason.into()),
            ]);
            assert_eq!(failure(&v), Ok(action.into()));
        }
    }
    #[test]
    fn moves_are_reversed_as_a_unit() {
        for reverse in [false, true] {
            let files = [("old", true), ("new", false)]
                .into_iter()
                .map(|(p, rm)| {
                    V::object([
                        ("path", p.into()),
                        ("group", "a".into()),
                        ("remove", rm.into()),
                        ("applied", reverse.into()),
                        ("restored", false.into()),
                        ("intent", false.into()),
                    ])
                })
                .collect();
            let v = V::object([
                ("files", V::Arr(files)),
                ("selected", V::Arr(vec!["a".into()])),
                ("blocked", V::Arr(vec![])),
                ("reverse", reverse.into()),
            ]);
            let first = if reverse { 0 } else { 1 };
            assert_eq!(
                order(&v),
                Ok(V::Arr(vec![V::Num(first), V::Num(1 - first)]))
            );
        }
    }
}
