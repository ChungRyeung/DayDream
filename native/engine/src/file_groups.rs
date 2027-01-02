//! Independent PC receipts. Decisions use only digests and observed state.
//! Intent is not evidence of removal. A child never releases its parent.
use crate::{Result, flag, id, integer, list, require, text};
use dd_rules::V;
use std::collections::HashSet;
mod fence;
#[cfg(test)]
mod tests;

pub fn evaluate(op: &str, v: &V) -> Result<V> {
    match op {
        "groups.fence" => fence::evaluate(v),
        "groups.checkpoints" => fence::checkpoints(v),
        "groups.observe" => observe(v),
        "groups.position" => position(v),
        "groups.receipt" => receipt(v),
        "groups.claim" => claim(v),
        "groups.overlap" => overlap(v),
        "groups.order" => order(v),
        "groups.settle" => settle(v),
        _ => Err("INVALID_INPUT"),
    }
}

fn position(v: &V) -> Result<V> {
    let route = list(v, "route")?;
    let locations = list(v, "locations")?;
    require(
        (2..=3).contains(&route.len()) && locations.len() == 1,
        "MOVE_CONFLICT",
    )?;
    let entries = route
        .iter()
        .map(|item| item.text().filter(|a| !a.is_empty()).ok_or("MOVE_CONFLICT"))
        .collect::<Result<HashSet<_>>>()?;
    require(entries.len() == route.len(), "MOVE_CONFLICT")?;
    let at = route
        .iter()
        .position(|item| item == &locations[0])
        .ok_or("MOVE_CONFLICT")?;
    Ok(V::object([
        ("index", at.into()),
        (
            "probe",
            if at == 0 {
                1_i64.into()
            } else {
                (at - 1).into()
            },
        ),
    ]))
}

fn observe(v: &V) -> Result<V> {
    let actual = id(v, "actual")?;
    let before = id(v, "before")?;
    let after = text(v, "after")?;
    let restored = text(v, "restored")?;
    let index = [before, after, restored]
        .iter()
        .position(|s| *s == actual)
        .ok_or("DISK_CHANGED")?;
    if flag(v, "absent")? {
        let applied = flag(v, "confirmed")?;
        if flag(v, "existed")? {
            require(applied, "FILE_DELETION_UNCONFIRMED")?;
        } else if !after.is_empty() || !restored.is_empty() || applied {
            require(
                actual == restored && flag(v, "reverted")?,
                "FILE_DELETION_UNCONFIRMED",
            )?;
            return Ok(2_i64.into());
        }
    }
    Ok(index.into())
}

fn receipt(v: &V) -> Result<V> {
    let action = text(v, "action")?;
    let state = text(v, "state")?;
    let offline = flag(v, "offline")?;
    let valid = match action {
        "apply" => !offline && state == "new",
        "undo" => !offline && state == "applied",
        "recover" | "keep" => state == "partial" || (offline && state == "pending"),
        _ => false,
    };
    require(valid, "INVALID_RECEIPT_STATE")?;
    Ok(true.into())
}

// Action, first failure state, terminal state, and every intermediate move
// index are fixed before the durable claim. No await after the final guard.
fn claim(v: &V) -> Result<V> {
    receipt(v)?;
    let action = text(v, "action")?;
    let kind = text(v, "kind")?;
    require(
        matches!(kind, "move" | "binary" | "remove"),
        "INVALID_SELECTION",
    )?;
    require(
        id(v, "expected")? == id(v, "confirm")? && text(v, "generation")? == text(v, "current")?,
        "STALE_CONFIRMATION",
    )?;
    let forward = action == "apply";
    let reserve = matches!(action, "apply" | "undo");
    let at = integer(v, "index")?;
    let count = integer(v, "count")?;
    let mut steps = Vec::new();
    let mut replace = false;
    let mut end = if forward { "applied" } else { "undone" };
    if action == "keep" {
        end = "kept";
    } else if kind == "move" {
        require(
            (2..=3).contains(&count)
                && at < count
                && (!forward || at == 0)
                && (action != "undo" || at == count - 1),
            "MOVE_CONFLICT",
        )?;
        if forward {
            steps.extend((1..count).map(V::from));
        } else {
            steps.extend((0..at).rev().map(V::from));
            if at == 0 && !flag(v, "undoSeen")? {
                end = "aborted"
            }
        }
    } else {
        require(
            at <= 2 && (!forward || at == 0) && (action != "undo" || at == 1),
            "DISK_CHANGED",
        )?;
        replace = forward || at == 1;
        if !replace && at != 2 && !flag(v, "restored")? {
            end = "aborted"
        }
    }
    let interrupted = match action {
        "apply" => "aborted",
        "undo" => "applied",
        _ => "partial",
    };
    Ok(V::object([
        ("reserve", reserve.into()),
        ("replace", replace.into()),
        ("steps", V::Arr(steps)),
        ("end", end.into()),
        ("interrupted", interrupted.into()),
    ]))
}

// The PC sends hashes of canonical path prefixes; full paths never cross
// the engine pipe. Duplicates inside a single unit refer to its own scope.
fn overlap(v: &V) -> Result<V> {
    let mut files = HashSet::new();
    let mut parents = HashSet::new();
    for unit in list(v, "units")? {
        let mut leaves = Vec::new();
        let mut dirs = Vec::new();
        for path in unit.list().ok_or("INVALID_INPUT")? {
            let (leaf, prefixes) = path
                .list()
                .and_then(|s| s.split_last())
                .ok_or("INVALID_INPUT")?;
            let leaf = leaf.text().ok_or("INVALID_INPUT")?;
            require(
                !files.contains(leaf) && !parents.contains(leaf),
                "OVERLAPPING_WORKSPACE",
            )?;
            for hash in prefixes {
                let hash = hash.text().ok_or("INVALID_INPUT")?;
                require(!files.contains(hash), "OVERLAPPING_WORKSPACE")?;
                dirs.push(hash);
            }
            leaves.push(leaf);
        }
        files.extend(leaves);
        parents.extend(dirs);
    }
    Ok(true.into())
}

fn order(v: &V) -> Result<V> {
    let action = text(v, "action")?;
    let rows = list(v, "files")?;
    require((1..=8).contains(&rows.len()), "DAMAGED_RECORD")?;
    let mut indices = Vec::new();
    let mut unsettled = Vec::new();
    let code = text(v, "code")?;
    require(
        code.is_empty() || flag(v, "hasCode")?,
        "CODE_RECEIPT_CHANGED",
    )?;
    let code_held = matches!(code, "pending" | "partial" | "undoing" | "preparing");
    for (index, row) in rows.iter().enumerate() {
        let state = text(row, "state")?;
        require(
            matches!(
                state,
                "" | "pending" | "partial" | "applied" | "undone" | "aborted" | "kept"
            ),
            "DAMAGED_RECORD",
        )?;
        let expired = flag(row, "expired")?;
        match action {
            "undo" => match state {
                "" | "aborted" | "undone" => {}
                "applied" if !expired => indices.push(V::from(index)),
                _ => return Err("SEPARATE_RECOVERY_REQUIRED"),
            },
            "resume" => match state {
                "" if flag(row, "claimed")? => return Err("REQUEST_UNCONFIRMED"),
                "" | "aborted" => indices.push(V::from(index)),
                "applied" if !expired => {}
                _ => return Err("SEPARATE_RECOVERY_REQUIRED"),
            },
            "close" | "offline" => {
                if matches!(state, "partial" | "pending") {
                    unsettled.push(V::from(index))
                }
            }
            _ => return Err("INVALID_INPUT"),
        }
    }
    let code_step = match action {
        "undo" => {
            indices.reverse();
            let needed = !matches!(code, "" | "undone");
            require(
                !needed
                    || (matches!(code, "applied" | "partially_undone") && !flag(v, "codeExpired")?),
                "SEPARATE_RECOVERY_REQUIRED",
            )?;
            require(needed || !indices.is_empty(), "UNDO_NOT_AVAILABLE")?;
            needed
        }
        "resume" => {
            require(
                code.is_empty() || (code == "applied" && !flag(v, "codeExpired")?),
                "CODE_RECEIPT_CHANGED",
            )?;
            if flag(v, "hasCode")? && code.is_empty() {
                require(
                    !flag(v, "codeClaim")? && indices.len() == rows.len(),
                    "CODE_RECEIPT_CHANGED",
                )?;
            }
            flag(v, "hasCode")? && code.is_empty()
        }
        "close" => {
            require(
                !code_held && unsettled.is_empty(),
                "SEPARATE_RECOVERY_REQUIRED",
            )?;
            false
        }
        _ => code_held,
    };
    Ok(V::object([
        ("indices", V::Arr(indices)),
        ("code", code_step.into()),
        ("pending", V::Arr(unsettled)),
    ]))
}

fn settle(v: &V) -> Result<V> {
    let action = text(v, "action")?;
    let status = text(v, "status")?;
    require(
        matches!(
            action,
            "pc-file-group" | "pc-group-undo" | "pc-group-resume" | "pc-group-stop"
        ) && matches!(status, "complete" | "closed" | "interrupted" | "stopped")
            && (status != "closed" || action == "pc-group-stop")
            && (action != "pc-group-stop" || status != "complete"),
        "DAMAGED_RECORD",
    )?;
    let mut state = text(v, "state")?;
    require(
        matches!(state, "applying" | "stopped" | "complete" | "closed"),
        "DAMAGED_RECORD",
    )?;
    let mut close = false;
    let mut undo = "";
    if action == "pc-group-undo" {
        require(flag(v, "undo")?, "DAMAGED_RECORD")?;
        undo = if status == "complete" {
            "complete"
        } else {
            "stopped"
        };
        if status == "complete" && state != "complete" {
            state = "closed";
            close = true
        }
    } else if status == "closed" {
        close = true;
        if state != "complete" {
            state = "closed"
        }
    } else if action != "pc-group-stop" {
        state = if status == "interrupted" {
            "stopped"
        } else {
            status
        }
    }
    Ok(V::object([
        ("state", state.into()),
        ("close", close.into()),
        ("release", matches!(status, "complete" | "closed").into()),
        ("undo", undo.into()),
    ]))
}
