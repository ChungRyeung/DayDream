//! Resolve key bindings once per board, keeping raw key presses out of IPC.
//! Verify each confirmation again against fresh response metadata.
use crate::{Result, V, flag, id, integer, list, text};
use std::time::{SystemTime, UNIX_EPOCH};

fn bindings() -> V {
    let keys = [
        ("\x1b[A", "up"),
        ("\x1b[B", "down"),
        ("\x1b[C", "right"),
        ("\x1b[D", "left"),
        ("\x1b[5~", "pgup"),
        ("\x1b[6~", "pgdn"),
        ("\x1b[H", "home"),
        ("\x1b[F", "end"),
        ("\x1bOA", "up"),
        ("\x1bOB", "down"),
        ("\x1bOC", "right"),
        ("\x1bOD", "left"),
        ("\x02", "prefix"),
        ("\x1b", "escape"),
        ("\x03", "interrupt"),
        ("\r", "enter"),
        ("\n", "enter"),
        ("\x7f", "delete"),
        ("\x08", "delete"),
    ];
    let actions = "a b l x u z c f p r e h o enter t g d n s v ] i m 4 5 6";
    V::object([
        (
            "keys",
            V::Obj(
                keys.into_iter()
                    .map(|(k, v)| (k.to_owned(), v.into()))
                    .collect(),
            ),
        ),
        (
            "actions",
            V::Arr(actions.split_ascii_whitespace().map(V::from).collect()),
        ),
        ("prefixMs", V::Num(5000)),
        ("refreshMs", V::Num(1100)),
    ])
}

fn timely(v: &V) -> bool {
    if v.get("deadlineMs").is_none() {
        return true;
    }
    let Ok(until) = integer(v, "deadlineMs") else {
        return false;
    };
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .is_ok_and(|now| now.as_millis() < until as u128)
}

fn bot(w: &V, s: &V) -> Result<bool> {
    if id(w, "botId")? != id(s, "id")? || integer(w, "generation")? != integer(s, "generation")? {
        return Ok(false);
    }
    let paused = flag(s, "paused")?;
    let version = integer(w, "version")?;
    if w.get("ruleId").is_some() {
        let rule_id = id(w, "ruleId")?;
        let enabled = flag(w, "enabled")?;
        return Ok((!paused || enabled)
            && list(s, "rules")?.iter().any(|r| {
                id(r, "id") == Ok(rule_id)
                    && integer(r, "version") == Ok(version)
                    && flag(r, "enabled") == Ok(enabled)
            }));
    }
    let item_id = id(w, "itemId")?;
    Ok(!paused
        && list(s, "items")?.iter().any(|item| {
            id(item, "id") == Ok(item_id)
                && integer(item, "version") == Ok(version)
                && item.get("decisionId") == w.get("decisionId")
                && item.get("deadline") == w.get("deadline")
        }))
}

fn run(w: &V, s: &V) -> Result<bool> {
    if integer(w, "version")? != integer(s, "stateVersion")? {
        return Ok(false);
    }
    if let Some(action) = w.get("action")
        && !list(s, "allowedActions")?.contains(action)
    {
        return Ok(false);
    }
    if w.get("receiptId").is_some()
        && (id(w, "receiptId")? != id(s, "receiptId")?
            || integer(w, "receiptVersion")? != integer(s, "receiptVersion")?)
    {
        return Ok(false);
    }
    if w.get("revision").is_some()
        && (!flag(s, "controllable")? || integer(w, "revision")? != integer(s, "revision")?)
    {
        return Ok(false);
    }
    Ok(true)
}

fn current(v: &V) -> Result<bool> {
    let w = v.get("watch").ok_or("INVALID_COMMAND")?;
    let state = v.get("current").ok_or("INVALID_COMMAND")?;
    if !timely(v) {
        return Ok(false);
    }
    if w.get("botId").is_some() {
        bot(w, state)
    } else {
        run(w, state)
    }
}

fn summary(v: &V) -> Result<V> {
    let runs = list(v, "runs")?;
    let bots = list(v, "bots")?;
    let mut pending = 0;
    for row in runs {
        let s = text(row, "state")?;
        if s.starts_with("waiting_") || s == "recovery_required" || flag(row, "question")? {
            pending += 1;
        }
    }
    let mut questions = 0i64;
    for n in bots {
        questions = questions
            .checked_add(n.num().filter(|n| *n >= 0).ok_or("INVALID_COMMAND")?)
            .ok_or("INVALID_COMMAND")?;
    }
    Ok(V::object([
        ("runs", V::Num(runs.len() as i64)),
        ("needsResponse", V::Num(pending)),
        ("bots", V::Num(bots.len() as i64)),
        ("botQuestions", V::Num(questions)),
    ]))
}

pub(super) fn evaluate(op: &str, v: &V) -> Result<V> {
    match op {
        "commands.bindings" => Ok(bindings()),
        "commands.watch" => Ok(current(v).unwrap_or(false).into()),
        "commands.summary" => summary(v),
        _ => Err("INVALID_COMMAND"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_stale_undo() {
        let watch = V::object([
            ("version", V::Num(2)),
            ("receiptId", "id".into()),
            ("receiptVersion", V::Num(4)),
            ("action", "undo".into()),
        ]);
        for version in [3, 4, 5] {
            let s = V::object([
                ("stateVersion", V::Num(2)),
                ("receiptId", "id".into()),
                ("receiptVersion", V::Num(version)),
                ("allowedActions", V::Arr(vec!["undo".into()])),
            ]);
            let frame = V::object([("watch", watch.clone()), ("current", s.clone())]);
            assert_eq!(current(&frame), Ok(version == 4));
            let late = V::object([
                ("watch", watch.clone()),
                ("current", s),
                ("deadlineMs", V::Num(0)),
            ]);
            assert_eq!(current(&late), Ok(false));
        }
    }
}
