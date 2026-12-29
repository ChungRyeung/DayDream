//! PC outbox and mobile shell boundaries. A missing durable receipt does
//! not prove non-delivery. Only an unentered reservation owned by the live
//! daemon may receive a new, one-use retry nonce. Never accept a raw payload.
use crate::{Result, V, flag, id, integer, require, text};

const MISMATCH: &str = "REQUEST_KEY_CONFLICT";
const UNKNOWN: &str = "RETRY_UNPROVEN";

fn reserved(v: &V) -> Result<bool> {
    Ok(flag(v, "live")? && !flag(v, "entered")? && !flag(v, "receipt")?)
}

fn same(v: &V) -> Result<bool> {
    Ok(flag(v, "found")?
        && id(v, "expectedHash")? == id(v, "hash")?
        && id(v, "expectedPath")? == id(v, "path")?)
}

pub fn evaluate(op: &str, v: &V) -> Result<V> {
    match op {
        "access.reserve" => {
            require(!flag(v, "receipt")? && !flag(v, "found")?, MISMATCH)?;
            require(integer(v, "pending")? < 256, "OUTBOX_FULL")?;
        }
        "access.ack" => {
            if flag(v, "found")? {
                require(id(v, "expectedHash")? == id(v, "hash")?, MISMATCH)?;
            }
        }
        "access.retry" => {
            require(same(v)? && reserved(v)?, UNKNOWN)?;
        }
        "access.enter" => {
            require(same(v)?, MISMATCH)?;
            require(reserved(v)?, UNKNOWN)?;
            // A nonce must be absent on both sides or a digest on both.
            let retry = v.get("expectedNonce");
            require(
                retry == v.get("nonce")
                    && retry.is_none_or(|n| n.text().is_some_and(|s| s.len() == 64)),
                UNKNOWN,
            )?;
        }
        "access.mobile" => {
            let current = id(v, "current")?;
            let supplied = text(v, "client")?;
            // Older unversioned screens can read to reconcile pending actions.
            // A browser mutation requires the current shell in M8.
            if supplied != current && (!supplied.is_empty() || flag(v, "browserMutation")?) {
                return Ok("refresh".into());
            }
            return Ok("ok".into());
        }
        _ => return Err("INVALID_INPUT"),
    }
    Ok(true.into())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn entering_is_not_retryable_even_if_the_action_failed_before_a_receipt() {
        for bits in 0..16 {
            let b = |i| bits & (1 << i) != 0;
            let v = V::object([
                ("found", true.into()),
                ("live", b(0).into()),
                ("entered", b(1).into()),
                ("receipt", b(2).into()),
                ("path", "/runs".into()),
                ("expectedPath", "/runs".into()),
                ("hash", "abc".into()),
                ("expectedHash", if b(3) { "other" } else { "abc" }.into()),
            ]);
            assert_eq!(evaluate("access.retry", &v).is_ok(), bits == 1);
            assert_eq!(evaluate("access.enter", &v).is_ok(), bits == 1);
        }
    }
    #[test]
    fn stale_browser_cannot_send_a_command() {
        for (client, mutation, result) in [
            ("", false, "ok"),
            ("", true, "refresh"),
            ("previous", false, "refresh"),
            ("current", true, "ok"),
        ] {
            let v = V::object([
                ("client", client.into()),
                ("current", "current".into()),
                ("browserMutation", mutation.into()),
            ]);
            assert_eq!(evaluate("access.mobile", &v), Ok(result.into()));
        }
    }
}
