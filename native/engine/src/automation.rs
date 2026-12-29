//! M8 scheduling and durable-claim decisions. No provider calls or ambient clock.
mod bots;
mod calendar;
use crate::{Result, V, flag, id, integer, require, text};
pub use calendar::Cron;

fn claim(v: &V) -> Result<V> {
    require(
        flag(v, "enabled")? && integer(v, "revision")? == integer(v, "requested")?,
        "AUTOMATION_PAUSED",
    )?;
    require(!flag(v, "pending")?, "AUTOMATION_BUSY")?;
    if v.get("due").is_some() {
        let due = integer(v, "due")?;
        require(
            due == integer(v, "cursor")? && due <= integer(v, "now")?,
            "STALE_OCCURRENCE",
        )?;
    }
    Ok(true.into())
}
fn gate(v: &V) -> Result<V> {
    require(id(v, "state")? != "unknown", "AUTOMATION_INTERRUPTED")?;
    let day = id(v, "day")?;
    let today = id(v, "today")?;
    Ok(if flag(v, "busy")? {
        "AUTOMATION_OVERLAP"
    } else if flag(v, "peer")? {
        "AUTOMATION_VERSION_BUSY"
    } else if day > today {
        "CLOCK_MOVED_BACK"
    } else if day == today && integer(v, "count")? >= integer(v, "limit")? {
        "AUTOMATION_DAILY_LIMIT"
    } else if integer(v, "slots")? >= 4 {
        "ENGINE_BUSY"
    } else {
        ""
    }
    .into())
}
pub(super) fn evaluate(op: &str, v: &V) -> Result<V> {
    match op {
        "automation.cron" => calendar::cron(v),
        "automation.advance" => calendar::advance(v),
        "automation.claim" => claim(v),
        "automation.gate" => gate(v),
        "automation.recover" => {
            let valid = flag(v, "linked")? && text(v, "action")? == "flow-run";
            Ok(if valid { "launched" } else { "unknown" }.into())
        }
        _ => bots::evaluate(op, v),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_the_current_slot_can_be_claimed() {
        let input = |slot: i64, pending: bool| {
            V::object([
                ("due", slot.into()),
                ("cursor", 10i64.into()),
                ("now", 50i64.into()),
                ("enabled", true.into()),
                ("revision", 3i64.into()),
                ("requested", 3i64.into()),
                ("pending", pending.into()),
            ])
        };
        assert_eq!(claim(&input(10, false)), Ok(true.into()));
        assert_eq!(claim(&input(10, true)), Err("AUTOMATION_BUSY"));
        assert_eq!(claim(&input(9, false)), Err("STALE_OCCURRENCE"));
    }
    #[test]
    fn delayed_wake_advances_from_cursor_not_current_time() {
        let req = V::object([
            ("now", 199i64.into()),
            ("prior", 50i64.into()),
            ("period", 20i64.into()),
            ("count", 2i64.into()),
        ]);
        assert_eq!(
            evaluate("automation.advance", &req),
            Ok(V::Arr(vec![V::Num(210), V::Num(230)]))
        );
    }
}
