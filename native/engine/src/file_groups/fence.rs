//! Ownership transaction predicates. No absolute paths or file contents enter this projection.
use crate::{Result, flag, id, integer, list, require, text};
use dd_rules::V;

const LOST: &str = "OWNERSHIP_UNCONFIRMED";

fn contains(a: &V, b: &V, key: &str) -> Result<bool> {
    let aa = list(a, key)?;
    let bb = list(b, key)?;
    let root = aa.first().and_then(V::text).ok_or("LOCK_DAMAGED")?;
    require(!root.is_empty() && !bb.is_empty(), "LOCK_DAMAGED")?;
    Ok(bb.iter().any(|item| item.text() == Some(root)))
}

fn overlap(a: &V, b: &V) -> Result<bool> {
    let repo = text(a, "repo")?;
    Ok(contains(a, b, "paths")?
        || contains(b, a, "paths")?
        || contains(a, b, "lineage")?
        || contains(b, a, "lineage")?
        || (!repo.is_empty() && repo == text(b, "repo")?))
}

pub(super) fn evaluate(v: &V) -> Result<V> {
    let operation = text(v, "action")?;
    let receipt = text(v, "receipt")?;
    let epoch = text(v, "epoch")?;
    let parent = text(v, "parent")?;
    let rows = list(v, "markers")?;
    let marker = |key: &str| {
        rows.iter()
            .find(|m| m.get("receipt").and_then(V::text) == Some(key))
            .ok_or(LOST)
    };
    require(
        matches!(operation, "check" | "assert" | "release"),
        "INVALID_INPUT",
    )?;
    if operation != "check" {
        let own = marker(receipt)?;
        require(
            flag(own, "mine")? && !epoch.is_empty() && text(own, "epoch")? == epoch,
            LOST,
        )?;
        if operation == "release" {
            require(
                !rows
                    .iter()
                    .any(|m| m.get("parent").and_then(V::text) == Some(receipt)),
                "WORKSPACE_LOCKED",
            )?;
            return Ok(true.into());
        }
        require(
            id(own, "area")? == id(v, "area")? && text(own, "parent")? == parent,
            LOST,
        )?;
    }
    if !parent.is_empty() {
        let hold = marker(parent)?;
        require(
            parent.starts_with("batch-")
                && parent != receipt
                && flag(hold, "mine")?
                && text(hold, "parent")?.is_empty()
                && id(hold, "epoch")? == id(v, "parentEpoch")?
                && id(hold, "area")? == id(v, "area")?,
            LOST,
        )?;
    }
    for row in rows {
        let current = id(row, "receipt")?;
        if current != parent && current != receipt {
            require(!overlap(row, v)?, "WORKSPACE_LOCKED")?;
        }
    }
    Ok(true.into())
}

pub(super) fn checkpoints(v: &V) -> Result<V> {
    for row in list(v, "rows")? {
        let minimum = integer(row, "revision")?;
        let current = integer(row, "current")?;
        require(
            current > minimum || (current == minimum && id(row, "actual")? == id(row, "expected")?),
            "UNSAFE_DOWNGRADE",
        )?;
    }
    Ok(true.into())
}
