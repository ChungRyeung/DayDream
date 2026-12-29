//! M8 mobile policy. No cookies, prompts, pairing credentials, project paths,
//! model messages, or PC bearer tokens enter this controller.
use crate::{Result, V, flag, id, integer, require, text};
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
mod actions;
mod delivery;
const DENIED: &str = "REMOTE_DENIED";
const EXPIRED: &str = "RETRY_PREVIEW_EXPIRED";

struct Preview {
    device: String,
    digest: String,
    expires: i64,
    started: Instant,
}
impl Preview {
    fn live(&self, now: i64) -> bool {
        self.expires > now && self.started.elapsed() < Duration::from_secs(120)
    }
}

/// Tickets are scoped to a specific remote instance. A process restart
/// invalidates every unconsumed preview, never a durable command receipt.
#[derive(Default)]
pub struct Sessions {
    previews: HashMap<(String, String), Preview>,
}
impl Sessions {
    fn retry(&mut self, v: &V) -> Result<V> {
        let now = integer(v, "now")?;
        let scope = id(v, "scope")?;
        let action = text(v, "action")?;
        let device = text(v, "device")?;
        if action == "disconnect" {
            self.previews.retain(|(s, _), grant| {
                s != scope || (!device.is_empty() && grant.device != device)
            });
            return Ok(true.into());
        }
        require(!device.is_empty(), DENIED)?;
        let key = (scope.to_owned(), id(v, "ticket")?.to_owned());
        match action {
            "issue" => {
                self.previews.retain(|_, grant| grant.live(now));
                require(
                    self.previews.len() < 1024
                        && self.previews.keys().filter(|(s, _)| s == scope).count() < 128,
                    "PREVIEW_BUSY",
                )?;
                require(!self.previews.contains_key(&key), "PLAN_CHANGED")?;
                let expires = now.checked_add(120000).ok_or(EXPIRED)?;
                self.previews.insert(
                    key,
                    Preview {
                        device: device.to_owned(),
                        digest: id(v, "digest")?.to_owned(),
                        expires,
                        started: Instant::now(),
                    },
                );
                Ok(expires.into())
            }
            "check" | "consume" => {
                let consume = action == "consume";
                let error = if consume { "PLAN_CHANGED" } else { EXPIRED };
                let grant = self.previews.get(&key).ok_or(error)?;
                require(grant.device == device && grant.live(now), error)?;
                if consume {
                    require(grant.digest == id(v, "digest")?, error)?;
                    self.previews.remove(&key);
                }
                Ok(true.into())
            }
            _ => Err(DENIED),
        }
    }
    pub fn evaluate(&mut self, op: &str, v: &V) -> Result<V> {
        match op {
            "remote.retry" => self.retry(v),
            "remote.route" => route(v),
            "remote.listen" => listen(v),
            "remote.pair" => pair(v),
            "remote.device" => device(v),
            "remote.controls" => actions::controls(v),
            "remote.scope" => actions::scope(v),
            "remote.confirm" => actions::confirm(v),
            "remote.command" => actions::command(v),
            "remote.restore" => actions::restore(v),
            "remote.pending" => delivery::pending(v),
            "remote.receipt" => delivery::receipt(v),
            "remote.bookmark" => delivery::bookmark(v),
            _ => Err(DENIED),
        }
    }
}

fn listen(v: &V) -> Result<V> {
    require(
        flag(v, "https")? && flag(v, "canonical")?,
        "REMOTE_ORIGIN_INVALID",
    )?;
    let port = integer(v, "port").map_err(|_| "REMOTE_PORT_INVALID")?;
    require(
        (port == 0 || (1024..=65535).contains(&port)) && !matches!(port, 8765 | 8767 | 8768),
        "REMOTE_PORT_INVALID",
    )?;
    Ok(true.into())
}

// Routes are Fastify's matched templates, never a device-supplied path.
// Explicit allow-list makes adding a PC route insufficient to expose it.
fn route(v: &V) -> Result<V> {
    let method = text(v, "method")?;
    let route = id(v, "route")?;
    require(
        flag(v, "active")?
            && flag(v, "host")?
            && flag(v, "https")?
            && !flag(v, "pcToken")?
            && flag(v, "origin")?
            && flag(v, "query")?,
        DENIED,
    )?;
    if !route.starts_with("/api/") {
        require(method == "GET" && flag(v, "static")?, DENIED)?;
        return Ok("asset".into());
    }
    require(flag(v, "sameSite")?, DENIED)?;
    if method != "GET" {
        require(flag(v, "source")? && flag(v, "json")?, DENIED)?
    }
    let level = match (method, route) {
        ("GET", "/api/session" | "/api/pairing/:id/status")
        | ("POST", "/api/pairing/claim" | "/api/pairing/:id/complete") => "bootstrap",
        (
            "GET",
            "/api/events"
            | "/api/snapshot"
            | "/api/push"
            | "/api/background"
            | "/api/bots"
            | "/api/bots/:id"
            | "/api/bots/:id/items"
            | "/api/bots/:id/automations"
            | "/api/runs/:id"
            | "/api/requests/:id",
        )
        | (
            "POST",
            "/api/logout"
            | "/api/events/bookmark"
            | "/api/push"
            | "/api/bots/:id/reply"
            | "/api/bots/:id/retract"
            | "/api/requests/seen"
            | "/api/flows/run"
            | "/api/runs/:id/retry/preview",
        )
        | ("POST" | "PATCH", "/api/bot-automations/:id/toggle") => "device",
        ("POST", "/api/runs/:id/:action") if actions::allowed(text(v, "action")?) => "device",
        _ => return Err(DENIED),
    };
    Ok(level.into())
}

fn device(v: &V) -> Result<V> {
    let status = if flag(v, "revoked")? {
        "revoked"
    } else if !flag(v, "live")? {
        "expired"
    } else if !flag(v, "generation")? {
        "revoked"
    } else {
        "active"
    };
    Ok(status.into())
}

// Node verifies secrets using its standard constant-time primitives. Only
// the match result and public state cross the private IPC boundary.
fn pair(v: &V) -> Result<V> {
    let phase = text(v, "phase")?;
    let action = text(v, "action")?;
    let failed = integer(v, "failed")?;
    let expired = flag(v, "expired")? && !matches!(phase, "complete" | "denied");
    let state = if expired { "expired" } else { phase };
    let mut attempts = failed;
    let mut error = "";
    let next = match action {
        "read" => state,
        _ if state == "expired" => return Err("PAIR_EXPIRED"),
        "claim" | "approve" => {
            if action == "claim" {
                require(state == "pending", "PAIR_EXPIRED")?;
            } else {
                require(matches!(state, "pending" | "awaiting_pc"), "PAIR_DECIDED")?;
                require(state == "awaiting_pc", "PAIR_NOT_CLAIMED")?;
            }
            if !flag(v, "matched")? {
                attempts = failed.saturating_add(1);
                if attempts >= 6 {
                    error = "PAIR_LIMIT";
                    "denied"
                } else {
                    error = "PAIR_MISMATCH";
                    state
                }
            } else if action == "claim" {
                attempts = 0;
                "awaiting_pc"
            } else {
                "approved"
            }
        }
        "deny" => {
            require(matches!(state, "pending" | "awaiting_pc"), "PAIR_DECIDED")?;
            "denied"
        }
        "complete" => {
            require(state == "approved", "PAIR_NOT_APPROVED")?;
            "complete"
        }
        _ => return Err(DENIED),
    };
    Ok(V::object([
        ("state", next.into()),
        ("failed", attempts.into()),
        ("error", error.into()),
    ]))
}
#[cfg(test)]
mod tests;
