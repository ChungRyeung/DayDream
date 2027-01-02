//! A short-lived mobile grant. Only the PC can issue it. The transport
//! binds its own loopback listener, behind the configured HTTPS proxy.
#![forbid(unsafe_code)]
mod access;
mod controls;
mod devices;
mod push;
#[cfg(test)]
mod tests;
mod workflow;
use crate::http::{Request, Response};
use hmac::{Hmac, Mac};
use qrcode::{QrCode, render::unicode::Dense1x2};
use serde::Deserialize;
use serde_json::{Value, json};
use std::time::{Duration, Instant};

type Denied = (u16, &'static str);
type Checked<T> = Result<T, Denied>;
const DENY: Denied = (403, "MOBILE_DENIED");
const STALE: Denied = (409, "REFRESH_REQUIRED");
const BAD: Denied = (400, "INVALID_REQUEST");
const COOKIE: &str = "__Host-DayDreamNative";
const SHELL: &str = concat!(env!("CARGO_PKG_VERSION"), "-native");
const PAIR: Duration = Duration::from_secs(300);
const SESSION: Duration = Duration::from_secs(30 * 86400);
const REVIEW_TICKET: Duration = Duration::from_secs(120);

pub(super) fn secret() -> Checked<String> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| (503, "RNG_UNAVAILABLE"))?;
    Ok(bytes.iter().map(|x| format!("{x:02x}")).collect())
}
fn matches(expected: &str, actual: &str) -> bool {
    // Constant-time verification using the installed HMAC implementation.
    let Ok(mut mac) = Hmac::<sha2::Sha256>::new_from_slice(expected.as_bytes()) else {
        return false;
    };
    let mut test = mac.clone();
    mac.update(expected.as_bytes());
    let tag = mac.finalize().into_bytes();
    test.update(actual.as_bytes());
    test.verify_slice(&tag).is_ok()
}
fn origin(input: &str) -> Option<String> {
    let raw = input.strip_suffix('/').unwrap_or(input);
    let host = raw.strip_prefix("https://")?;
    if host.is_empty()
        || host.len() > 255
        || host.contains(['@', '/', '\\', '#', '?', '%'])
        || host.ends_with(':')
    {
        return None;
    }
    let uri = raw.parse::<ureq::http::Uri>().ok()?;
    let authority = uri.authority()?;
    if authority.as_str() != host || authority.host().is_empty() {
        return None;
    }
    if let Some(port) = authority.port() {
        if matches!(port.as_u16(), 0 | 8765 | 8768) {
            return None;
        }
    } else if host.contains(':') && !host.ends_with(']') {
        return None;
    }
    Some(format!(
        "https://{}",
        host.trim_end_matches(":443").to_ascii_lowercase()
    ))
}
fn valid(s: &str) -> bool {
    !s.is_empty()
        && !matches!(s, "." | "..")
        && s.len() <= 128
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'_' | b'-' | b'.'))
}

struct Pending {
    secret: String,
    code: Option<String>,
    expires: Instant,
    tries: u8,
}
struct Device {
    receipts: std::collections::VecDeque<(String, bool)>,
    id: String,
    key: String,
    expires: Instant,
    grants: Vec<controls::Grant>,
    bots: Vec<access::BotGrant>,
    push: Option<push::Push>,
}
/// No account, token, device secret or outstanding ticket is persisted.
#[derive(Default)]
pub struct Mobile {
    origin: String,
    label: String,
    pair: Option<Pending>,
    devices: Vec<Device>,
}

fn response(status: u16, mime: &str, data: impl Into<Vec<u8>>) -> Response {
    Response{status,content_type:mime.into(),body:data.into(),
        headers:[
            ("Cache-Control","no-store, private"),
            ("X-Content-Type-Options","nosniff"),
            ("X-Frame-Options","DENY"),
            ("Referrer-Policy","no-referrer"),
            ("Cross-Origin-Resource-Policy","same-origin"),
            ("Permissions-Policy","geolocation=(), camera=(), microphone=()"),
            ("X-DayDream-Mobile",SHELL),
            ("Content-Security-Policy","default-src 'none'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; worker-src 'self'; manifest-src 'self'")
        ].into_iter().map(|(k,v)|(k.into(),v.into())).collect()}
}
fn object(status: u16, data: Value) -> Response {
    response(status, "application/json; charset=utf-8", data.to_string())
}
fn shell(path: &str) -> Checked<Response> {
    let (mime, data) = match path {
        "/" | "/index.html" => (
            "text/html; charset=utf-8",
            include_str!("mobile/index.html").replace("@VERSION@", SHELL),
        ),
        "/mobile.css" => (
            "text/css; charset=utf-8",
            include_str!("mobile/mobile.css").into(),
        ),
        "/mobile.js" => (
            "text/javascript; charset=utf-8",
            include_str!("mobile/mobile.js").into(),
        ),
        "/icon.svg" => (
            "image/svg+xml",
            include_str!("../../../web/daydream.svg").into(),
        ),
        "/manifest.webmanifest" => (
            "application/manifest+json",
            include_str!("mobile/manifest.webmanifest").into(),
        ),
        "/sw.js" => (
            "text/javascript; charset=utf-8",
            include_str!("mobile/sw.js").replace("@VERSION@", SHELL),
        ),
        _ => return Err((404, "NOT_FOUND")),
    };
    Ok(response(200, mime, data))
}
impl Mobile {
    pub(super) fn dispatch(&mut self, req: Request, core: &mut crate::Core) -> Response {
        if matches!(req.target.as_str(), "/hooks/github" | "/hooks/bitbucket") {
            if !self.enabled()
                || req.headers.get("host").map(String::as_str)
                    != self.origin.strip_prefix("https://")
                || req.headers.get("x-forwarded-proto").map(String::as_str) != Some("https")
            {
                return object(403, json!({"ok":false}));
            }
            let status = core.webhook(&req);
            return object(status, json!({"ok":status==202}));
        }
        self.handle(req, |op, args| access::dispatch(core, op, args))
    }
    pub(super) fn tick(&mut self, core: &crate::Core) {
        self.prune(Instant::now());
        for device in &mut self.devices {
            if let Some(push) = device.push.as_mut() {
                let statuses = device.grants.iter().filter_map(|g| {
                    core.runs
                        .get(&g.run)
                        .filter(|r| r.shareable())
                        .map(|r| (g.run.as_str(), r.state()))
                });
                push.tick(statuses);
            }
        }
    }
    pub fn enabled(&self) -> bool {
        !self.origin.is_empty()
    }
    fn prune(&mut self, now: Instant) {
        if self.pair.as_ref().is_some_and(|p| p.expires <= now) {
            self.pair = None
        }
        self.devices.retain(|d| d.expires > now);
    }
    fn claim(&mut self, req: &Request) -> Checked<Response> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Token {
            token: String,
        }
        let claim: Token = serde_json::from_slice(&req.body).map_err(|_| BAD)?;
        let p = self.pair.as_mut().ok_or(DENY)?;
        if p.code.is_some() || !matches(&p.secret, &claim.token) {
            return Err(DENY);
        }
        let key = secret()?;
        let code = format!(
            "{:06}",
            getrandom::u32().map_err(|_| (503, "RNG_UNAVAILABLE"))? % 1_000_000
        );
        let mut reply = object(200, json!({"code":code}));
        // The device cookie is distinct from the URL and valid only after
        // confirming the six digits on the PC.
        reply.headers.push((
            "Set-Cookie".into(),
            format!(
                "{COOKIE}={key}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age={}",
                SESSION.as_secs()
            ),
        ));
        p.secret = key;
        p.code = Some(code);
        Ok(reply)
    }
    fn route(
        &mut self,
        req: Request,
        mut call: impl FnMut(&str, &[&str]) -> Result<String, String>,
    ) -> Checked<Response> {
        self.prune(Instant::now());
        let h = |name: &str| req.headers.get(name).map(String::as_str);
        let same = h("origin") == Some(self.origin.as_str());
        let get = req.method == "GET";
        if !self.enabled()
            || h("host") != self.origin.strip_prefix("https://")
            || h("x-forwarded-proto") != Some("https")
            || (h("origin").is_some() && !same)
            || [
                "authorization",
                "x-canvas",
                "x-daydream-token",
                "x-canvas-recorded",
            ]
            .iter()
            .any(|k| h(k).is_some())
        {
            return Err(DENY);
        }
        if get && req.body.is_empty() && !req.target.starts_with("/api/") {
            return shell(&req.target);
        }
        if h("sec-fetch-site").is_some_and(|s| s != "same-origin") {
            return Err(DENY);
        }
        if h("x-daydream-mobile") != Some(SHELL) {
            return Err((412, "MOBILE_UPDATE_REQUIRED"));
        }
        if req.body.len() > 8192 {
            return Err((413, "TOO_LARGE"));
        }
        if !get && (req.method != "POST" || !same || h("content-type") != Some("application/json"))
        {
            return Err(DENY);
        }
        if !get && req.target == "/api/mobile/claim" {
            return self.claim(&req);
        }
        let mut cookies = h("cookie")
            .ok_or(DENY)?
            .split(';')
            .filter_map(|s| s.trim().split_once('='))
            .filter(|(k, _)| *k == COOKIE);
        let (_, key) = cookies.next().ok_or(DENY)?;
        if cookies.next().is_some() || key.len() != 64 {
            return Err(DENY);
        }
        let reading = get && req.target == "/api/mobile/state" && req.body.is_empty();
        if reading
            && self
                .pair
                .as_ref()
                .is_some_and(|p| p.code.is_some() && matches(&p.secret, key))
        {
            return Ok(object(200, json!({"state":"pending"})));
        }
        let i = self
            .devices
            .iter()
            .position(|d| matches(&d.key, key))
            .ok_or(DENY)?;
        if get && req.target == "/api/mobile/attention" && req.body.is_empty() {
            let device = &self.devices[i];
            let waiting = device.grants.iter().any(|g| {
                call("status", &[&g.run]).is_ok_and(|s| {
                    matches!(
                        s.split('\t').next(),
                        Some("review" | "question" | "failed" | "recovery_required")
                    )
                })
            }) || device.bots.iter().filter(|b| b.scope == "manage").any(|b| {
                b.state(&mut call).is_ok_and(|v| {
                    v["inbox"]["questions"]
                        .as_array()
                        .is_some_and(|a| !a.is_empty())
                })
            });
            return Ok(object(200, json!({"waiting":waiting})));
        }
        if reading {
            let value = self.devices[i].read(h("x-daydream-run"), &mut call)?;
            return Ok(object(200, value));
        }
        if get {
            return Err(DENY);
        }
        let value = self.act(i, &req, &mut call)?;
        Ok(object(200, value))
    }
    pub fn handle(
        &mut self,
        req: Request,
        call: impl FnMut(&str, &[&str]) -> Result<String, String>,
    ) -> Response {
        match self.route(req, call) {
            Ok(reply) => reply,
            Err((code, error)) => object(code, json!({"error":error})),
        }
    }
}
