//! Receipt lookup can acknowledge delivery only. It cannot authorize an effect.
use crate::{Result, V, flag, id, integer, list, require};
use std::collections::{HashMap, HashSet};

pub(super) fn receipt(v: &V) -> Result<V> {
    require(flag(v, "active")?, "DEVICE_REQUIRED")?;
    require(
        flag(v, "found")? && flag(v, "sameGrant")?,
        "REQUEST_NOT_FOUND",
    )?;
    require(flag(v, "sameRequest")?, "REQUEST_KEY_CONFLICT")?;
    Ok(true.into())
}

pub(super) fn pending(v: &V) -> Result<V> {
    let now = integer(v, "now")?;
    let mut seen = HashSet::new();
    let mut output = vec![];
    for (index, row) in list(v, "items")?.iter().enumerate() {
        let at = integer(row, "at")?;
        if now.saturating_sub(at) < 7 * 86_400_000 && seen.insert(id(row, "key")?) {
            output.push(V::Num(index as i64));
            if output.len() == 24 {
                break;
            }
        }
    }
    Ok(V::Arr(output))
}

pub(super) fn bookmark(v: &V) -> Result<V> {
    let rows = list(v, "current")?;
    if rows.len() > 1000 || !flag(v, "sameDevice")? || !flag(v, "sameEpoch")? || !flag(v, "live")? {
        return Ok(false.into());
    }
    let mut now = HashMap::new();
    for row in rows {
        now.insert(id(row, "id")?, integer(row, "version")?);
    }
    for old in list(v, "prior")? {
        let version = integer(old, "version")?;
        if now.get(id(old, "id")?).is_none_or(|n| *n < version) {
            return Ok(false.into());
        }
    }
    Ok(true.into())
}
