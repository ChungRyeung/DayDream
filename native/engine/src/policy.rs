//! Admission decisions for repeat calls, provider selection and private workspaces.
use crate::{Result, flag, id, integer, require, text};
use dd_rules::V;
use std::{
    collections::{HashMap, HashSet},
    time::Instant,
};

#[derive(Default)]
pub struct Budget {
    spent: i64,
    limit: Option<i64>,
    turns: HashSet<String>,
}
impl Budget {
    pub fn reserve(&mut self, v: &V) -> Result<V> {
        let token = id(v, "turn")?;
        let limit = integer(v, "limit")?;
        let spent = integer(v, "spent")?.max(self.spent);
        let held = integer(v, "held")?;
        require(
            self.limit.is_none_or(|n| n == limit) && limit > 0 && limit <= 100000,
            "INVALID_LIMIT",
        )?;
        require(!self.turns.contains(token), "STALE_ATTEMPT")?;
        require(spent < limit && held < limit - spent, "BUDGET_EXHAUSTED")?;
        self.limit = Some(limit);
        self.spent = spent + 1;
        self.turns.insert(token.into());
        Ok(self.spent.into())
    }
}

#[derive(Default)]
pub struct Retries(HashMap<String, (HashSet<String>, Instant, i64)>);
impl Retries {
    pub fn decide(&mut self, v: &V) -> Result<V> {
        let reason = text(v, "reason")?;
        let eligible = matches!(
            reason,
            "ASSERTION_CHANGED"
                | "NEW_TEST_REQUIRED"
                | "RED_NOT_REPRODUCED"
                | "GREEN_NOT_PROVEN"
                | "MISSING_TEST"
                | "REGRESSION"
                | "TARGET_MISSING"
                | "TARGET_NOT_PASSED"
                | "REMAINING_FAILURE"
                | "SKIPPED_TEST"
        );
        if !eligible || flag(v, "blocked")? {
            return Ok("RETRY_NOT_ALLOWED".into());
        }
        let key = id(v, "group")?;
        let round = integer(v, "round")?;
        let cap = integer(v, "limit")?.min(3);
        let timeout = integer(v, "timeout")?;
        let elapsed = integer(v, "elapsed")?;
        let failure = id(v, "failure")?;
        let (seen, start, limit) =
            self.0
                .entry(key.into())
                .or_insert((HashSet::new(), Instant::now(), cap));
        if seen.contains(failure) {
            return Ok("REPEATED_FAILURE".into());
        }
        if round != seen.len() as i64 + 1 || round > cap.min(*limit) {
            return Ok("RETRY_LIMIT".into());
        }
        if elapsed >= timeout || start.elapsed().as_millis() >= timeout as u128 {
            return Ok("TIMEOUT".into());
        }
        seen.insert(failure.into());
        let actor = match text(v, "role")? {
            "auto"
                if matches!(
                    reason,
                    "ASSERTION_CHANGED"
                        | "NEW_TEST_REQUIRED"
                        | "RED_NOT_REPRODUCED"
                        | "MISSING_TEST"
                        | "SKIPPED_TEST"
                ) =>
            {
                "test"
            }
            "auto" | "code" => "code",
            "test" => "test",
            _ => return Err("INVALID_INPUT"),
        };
        Ok(actor.into())
    }
}
pub fn provider(v: &V) -> Result<V> {
    let name = id(v, "provider")?;
    let local = matches!(name, "ollama" | "lmstudio");
    let paid = matches!(
        name,
        "anthropic-api" | "gemini-api" | "xai-api" | "openai-api"
    );
    let direct = flag(v, "direct")?;
    require(flag(v, "available")?, "PROVIDER_UNAVAILABLE")?;
    require(!flag(v, "localOnly")? || local, "LOCAL_ONLY_REQUIRED")?;
    let auth = text(v, "auth")?;
    let permitted = match name {
        "codex" => auth == "chatgpt",
        "claude" => auth == "claude.ai",
        "gemini" => auth == "google" && !direct,
        "ollama" => auth == "none",
        "lmstudio" => auth == "none" && !direct,
        "isolated" => !direct,
        _ => paid && auth == "dedicated_key_unverified",
    };
    require(permitted, "PROFILE_CHANGED")?;
    if !local {
        require(!flag(v, "unattended")?, "LOCAL_ONLY_REQUIRED")?;
    }
    if local {
        require(flag(v, "verified")?, "LOCAL_ONLY_REQUIRED")?
    } else if paid {
        require(!direct && flag(v, "authorized")?, "DIRECT_SCOPE_DENIED")?
    } else {
        require(
            matches!(name, "codex" | "claude" | "gemini" | "isolated"),
            "MANUAL_HANDOFF_REQUIRED",
        )?;
        require(
            !direct || matches!(name, "codex" | "claude"),
            "MANUAL_HANDOFF_REQUIRED",
        )?;
    }
    Ok(name.into())
}
pub fn workspace(v: &V) -> Result<V> {
    let choice = text(v, "preference")?;
    require(
        matches!(choice, "private" | "independent" | "auto"),
        "INVALID_INPUT",
    )?;
    let linked = flag(v, "private")?
        && flag(v, "head")?
        && !flag(v, "attributes")?
        && choice != "independent";
    require(linked || choice != "private", "UNSUPPORTED_WORKTREE")?;
    Ok(if !linked {
        "independent"
    } else if flag(v, "borrow")? {
        "borrow"
    } else {
        "private"
    }
    .into())
}
