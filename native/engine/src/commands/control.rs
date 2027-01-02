//! Owner-only response policies. The adapter transmits route templates,
//! transaction facts and error symbols, never token material or body text.
use crate::{Result, V, flag, integer, text};

fn error(code: &str, status: i64, parse: bool) -> i64 {
    let contains = |labels: &[&str]| labels.iter().any(|label| code.contains(label));
    let prefix = |labels: &[&str]| labels.iter().any(|label| code.starts_with(label));
    if status == 423 || contains(&["RECOVERY_REQUIRED", "PROJECT_LOCKED"]) {
        return 6;
    }
    if matches!(
        code,
        "DAEMON_OFFLINE"
            | "PORT_IN_USE"
            | "PORT_UNAVAILABLE"
            | "WRONG_DAEMON"
            | "VERSION_MISMATCH"
            | "STARTUP_FAILED"
            | "STARTUP_TIMEOUT"
    ) {
        return 5;
    }
    if matches!(status, 401 | 403)
        || code == "REVIEW_REQUIRED"
        || contains(&[
            "AUTH_REQUIRED",
            "LOGIN_REQUIRED",
            "LOCAL_ONLY",
            "SECRET_DETECTED",
            "HOOK_REVOKED",
            "SCOPE_CHANGED",
            "POLICY_CHANGED",
            "UNSAFE_PATH",
            "TRANSFER_CONFIRMATION_REQUIRED",
            "DIRECT_SCOPE_DENIED",
            "DIRECT_AUTH_REJECTED",
            "DIRECT_CONSENT_REQUIRED",
            "DIRECT_API_DISABLED",
            "EDITOR_TTY_REQUIRED",
            "NOT_IN_HANDOFF",
        ])
    {
        return 4;
    }
    if status == 409
        || prefix(&[
            "STALE_",
            "CANDIDATE_REVIEW_REQUIRED",
            "BASE_CHANGED",
            "RESOURCE_CHANGED",
            "PLAN_CHANGED",
            "UNDO_CONFLICT",
        ])
    {
        return 3;
    }
    if parse
        || status == 400
        || prefix(&[
            "INVALID_",
            "UNKNOWN_",
            "TEAM_REQUIRED",
            "MODEL_REQUIRED",
            "GROUP_REQUIRED",
            "TEST_REQUIRED",
            "FILE_REQUIRED",
            "GOAL_REQUIRED",
            "CHECKPOINT_REQUIRED",
            "CHECKPOINT_RECIPIENT_REQUIRED",
            "PROFILE_MISMATCH",
            "RECEIPT_MISMATCH",
            "SUBMISSION_MISMATCH",
        ])
    {
        return 2;
    }
    1
}

fn budget(path: &str, post: bool) -> i64 {
    let parts = path.split('/').collect::<Vec<_>>();
    match parts.as_slice() {
        [
            "",
            "providers" | "plan" | "sessions" | "questions" | "preview",
            ..,
        ]
        | ["", "flows", "run" | "plan"]
        | ["", "runs"]
        | ["", "runs", _, "prepare" | "retry" | "withdraw", ..]
        | ["", "bots", _, "resume"]
        | ["", "bot-automations", _, "toggle"] => 90_000,
        [.., "advice", "send"] => 130_000,
        [
            ..,
            "apply" | "recover" | "undo" | "exports" | "gc" | "release",
        ]
        | ["", "files" | "file-groups", "preview"]
            if post =>
        {
            1_100_000
        }
        _ => 10_000,
    }
}

fn route(path: &str) -> (&'static str, bool) {
    let parts = path.split('/').collect::<Vec<_>>();
    match parts.as_slice() {
        ["", "runs", "#", "apply"] => ("apply", false),
        ["", "receipts", "#", "undo"] => ("undo", false),
        ["", "receipts", "#", "recover"] => ("recover", false),
        ["", "receipts", "#", "confirm-kept"] => ("confirm-kept", false),
        ["", "runs"] | ["", "runs", "#", "retry"] | ["", "sessions", "#", "messages"] => ("", true),
        _ => ("", false),
    }
}

// Recover only a terminal snapshot, and never repeat an uncertain approval.
fn receipt(v: &V) -> Result<V> {
    let (op, _) = route(text(v, "path")?);
    let state = text(v, "status")?;
    let verified = matches!(
        state,
        "applied"
            | "partially_undone"
            | "undone"
            | "failed_rolled_back"
            | "aborted_before_write"
            | "partial"
            | "recovered_with_changes"
    ) && !op.is_empty()
        && op == text(v, "action")?
        && state == text(v, "state")?
        && flag(v, "sameKey")?
        && flag(v, "sameTarget")?
        && flag(v, "sameRun")?
        && flag(v, "sameHash")?
        && flag(v, "sameReceipt")?;
    Ok(verified.into())
}

fn result(kind: &str, state: &str) -> Result<V> {
    let code = match kind {
        "receipt" => match state {
            "partial" | "pending" | "undoing" | "preparing" => 6,
            "aborted_before_write" | "failed_rolled_back" => 3,
            _ => 0,
        },
        "run" => match state {
            "failed" | "unknown" | "stopped" => 1,
            "review_blocked" => 3,
            "recovery_required" => 6,
            _ => 0,
        },
        "export" => i64::from(state != "completed"),
        _ => return Err("INVALID_COMMAND"),
    };
    Ok(code.into())
}

pub(super) fn evaluate(op: &str, v: &V) -> Result<V> {
    match op {
        "commands.error" => {
            Ok(error(text(v, "code")?, integer(v, "status")?, flag(v, "parse")?).into())
        }
        "commands.result" => result(text(v, "kind")?, text(v, "state")?),
        "commands.api" => {
            let path = text(v, "path")?;
            let (action, can_record) = route(path);
            Ok(V::object([
                ("timeout", budget(path, flag(v, "post")?).into()),
                ("action", action.into()),
                ("record", can_record.into()),
            ]))
        }
        "commands.receipt" => receipt(v),
        "commands.retry" => Ok((route(text(v, "path")?).1
            && flag(v, "record")?
            && flag(v, "unreceived")?
            && flag(v, "matches")?
            && flag(v, "confirmed")?)
        .into()),
        "commands.remote" => {
            let port = integer(v, "port")?;
            if !(1024..=65535).contains(&port) || matches!(port, 8765 | 8767 | 8768) {
                return Err("REMOTE_PORT_INVALID");
            }
            if !flag(v, "secure")? {
                return Err("REMOTE_ORIGIN_INVALID");
            }
            Ok(true.into())
        }
        _ => Err("INVALID_COMMAND"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn priorities() {
        assert_eq!(error("INVALID_INPUT", 423, true), 6);
        assert_eq!(error("WRONG_DAEMON", 403, false), 5);
        assert_eq!(error("REVIEW_REQUIRED", 409, false), 4);
        assert_eq!(error("STALE_APPROVAL", 400, false), 3);
        assert_eq!(error("UNKNOWN_ACTION", 0, false), 2);
        assert_eq!(error("FAILED", 0, false), 1);
    }
    #[test]
    fn no_approval_retries() {
        for path in ["/runs/#/apply", "/receipts/#/undo", "/receipts/#/recover"] {
            assert!(!route(path).1);
            assert_eq!(budget(path, true), 1_100_000);
            assert_eq!(budget(path, false), 10_000);
        }
        assert_eq!(budget("/runs/#/prepare", true), 90_000);
        assert_eq!(budget("/a/advice/send", true), 130_000);
    }
}
