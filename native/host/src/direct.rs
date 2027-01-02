//! One paid Canvas request per explicit PC approval. The caller owns the
//! one-shot consent and attempt journal. No bot, mobile or unattended entry
//! point. Dedicated keys are never derived from CLI sessions or login files.
#![forbid(unsafe_code)]
mod contract;
mod reply;
use contract::Task;
use dd_rules::V;
use serde_json::{Value, json};
use std::{
    env,
    io::{self, Read},
    sync::atomic::{AtomicBool, Ordering},
    time::Duration,
};
use ureq::{
    Agent,
    http::HeaderValue,
    tls::{RootCerts, TlsConfig, TlsProvider},
};

pub(crate) const MAX_OUTPUT: u64 = 4096;
const MAX_BYTES: usize = 1024 * 1024;
const UNKNOWN: &str = "DIRECT_RESULT_UNKNOWN";
const BAD: &str = "DIRECT_UNEXPECTED_OUTPUT";
const BLOCKED: &str = "DIRECT_INPUT_BLOCKED";
const DENIED: &str = "DIRECT_SCOPE_DENIED";
const DISABLED: &str = "DIRECT_API_DISABLED";
const MODEL: &str = "DIRECT_MODEL_REQUIRED";
type Checked<T> = Result<T, String>;

#[derive(Copy, Clone, PartialEq, Eq)]
struct Catalog {
    provider: &'static str,
    prefix: &'static str,
    url: &'static str,
    frontier: &'static [&'static str],
}

// Preserve the existing explicit "frontier" expansion. No network discovery.
const CATALOGS: &[Catalog] = &[
    Catalog {
        provider: "openai-api",
        prefix: "AC_OPENAI_API",
        url: "https://api.openai.com/v1/responses",
        frontier: &[
            "gpt-6.3-astra",
            "gpt-6.2-sol",
            "gpt-6.1-terra",
            "gpt-6-luna",
        ],
    },
    Catalog {
        provider: "anthropic-api",
        prefix: "AC_ANTHROPIC_API",
        url: "https://api.anthropic.com/v1/messages",
        frontier: &["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"],
    },
    Catalog {
        provider: "gemini-api",
        prefix: "AC_GEMINI_API",
        url: "https://generativelanguage.googleapis.com/v1beta/models/",
        frontier: &["gemini-4-carbon", "gemini-4-neon", "gemini-3.8-flash"],
    },
    Catalog {
        provider: "xai-api",
        prefix: "AC_XAI_API",
        url: "https://api.x.ai/v1/responses",
        frontier: &["grok-4.7"],
    },
];

/// A recognized explicit API adapter. Does not imply credentials or entitlement.
pub fn supported(provider: &str) -> bool {
    CATALOGS.iter().any(|c| c.provider == provider)
}

#[derive(PartialEq, Eq)]
struct Profile {
    catalog: Catalog,
    models: Vec<String>,
    key: Vec<u8>,
}
impl Drop for Profile {
    fn drop(&mut self) {
        self.key.fill(0)
    }
}
fn valid_key(key: &str) -> bool {
    if !(20..=512).contains(&key.len()) || !key.bytes().all(|c| c.is_ascii_graphic()) {
        return false;
    }
    let lower = key.to_ascii_lowercase();
    !["sk-ant-oat", "sk-ant-sid", "sk-ant-admin", "sess-", "ya29."]
        .iter()
        .any(|prefix| lower.starts_with(prefix))
        && !(lower.starts_with("eyj") && lower.contains('.'))
}
impl Profile {
    fn from(provider: &str, get: impl Fn(&str) -> Option<String>) -> Checked<Self> {
        let catalog = *CATALOGS
            .iter()
            .find(|c| c.provider == provider)
            .ok_or(DENIED)?;
        if get("AC_DIRECT_API").as_deref() != Some("1")
            || !matches!(
                get("AC_EDITION").as_deref(),
                None | Some("full" | "desktop")
            )
        {
            return Err(DISABLED.into());
        }
        if get("DAYDREAM_CANVAS_API").as_deref() != Some("1") {
            return Err(DENIED.into());
        }
        if provider == "gemini-api" && get("DAYDREAM_GEMINI_PROFESSIONAL").as_deref() != Some("1") {
            return Err("GEMINI_PROFESSIONAL_USE_REQUIRED".into());
        }
        let field = |suffix: &str| get(&format!("{}_{suffix}", catalog.prefix));
        // A selected-key-reference profile must never silently fall back to
        // a second key from the daemon environment.
        if field("KEYREFS").is_some() {
            return Err("DIRECT_KEY_REFERENCE_REQUIRED".into());
        }
        let key = field("KEY")
            .filter(|s| valid_key(s))
            .ok_or("DIRECT_KEY_REQUIRED")?;
        let mut profile = Self {
            catalog,
            models: Vec::new(),
            key: key.into_bytes(),
        };
        let list = field("MODELS").or_else(|| field("MODEL")).ok_or(MODEL)?;
        for id in list.split(',').map(str::trim) {
            let group = if id == "frontier" {
                catalog.frontier
            } else {
                std::slice::from_ref(&id)
            };
            for &m in group {
                if m.len() > 96
                    || !m.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
                    || !m
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    || !profile.safe(m)
                {
                    return Err(MODEL.into());
                }
                if !profile.models.iter().any(|s| s == m) {
                    profile.models.push(m.into())
                }
                if profile.models.len() > 32 {
                    return Err(MODEL.into());
                }
            }
        }
        Ok(profile)
    }
    fn resolve(provider: &str) -> Checked<Self> {
        Self::from(provider, |name| {
            env::var_os(name).map(|s| s.into_string().unwrap_or_default())
        })
    }
    fn key(&self) -> &str {
        // Validated ASCII in from(). A Profile is never deserialized.
        std::str::from_utf8(&self.key).expect("validated dedicated key")
    }
    fn safe(&self, text: &str) -> bool {
        let key = self.key();
        let escaped = json!(key).to_string();
        !text.contains(key)
            && !text.contains(&escaped[1..escaped.len() - 1])
            && !dd_pty::looks_secret(text)
    }
}

pub fn models(provider: &str) -> Checked<Vec<String>> {
    Ok(Profile::resolve(provider)?.models.clone())
}

struct Request {
    task: Task,
    url: String,
    body: Vec<u8>,
}
impl Request {
    #[cfg(test)]
    fn build(profile: &Profile, model: &str, prompt: &str) -> Checked<Self> {
        Self::limited(profile, model, prompt, None)
    }
    fn limited(profile: &Profile, model: &str, prompt: &str, cap: Option<u64>) -> Checked<Self> {
        Self::for_task(profile, model, prompt, cap, Task::parse(prompt, profile)?)
    }
    fn for_task(
        profile: &Profile,
        model: &str,
        prompt: &str,
        cap: Option<u64>,
        task: Task,
    ) -> Checked<Self> {
        let output = cap.unwrap_or(MAX_OUTPUT);
        if !(256..=MAX_OUTPUT).contains(&output) {
            return Err("DIRECT_PRICE_REQUIRED".into());
        }
        if !profile.models.iter().any(|m| m == model) {
            return Err(MODEL.into());
        }
        if prompt.len() > 256 * 1024 || prompt.contains('\0') || !profile.safe(prompt) {
            return Err(BLOCKED.into());
        }
        let (instructions, schema, format) = task.contract()?;
        let cat = profile.catalog;
        let mut url = cat.url.to_string();
        let mut body = match cat.provider {
            "anthropic-api" => json!({
                "model":model,"max_tokens":output,"system":instructions,
                "messages":[{"role":"user","content":prompt}],
                "output_config":{"format":{"type":"json_schema","schema":schema}}
            }),
            "gemini-api" => {
                url.push_str(model);
                url.push_str(":generateContent");
                json!({"systemInstruction":{"parts":[{"text":instructions}]},
                    "contents":[{"role":"user","parts":[{"text":prompt}]}],
                    "generationConfig":{"maxOutputTokens":output,"responseMimeType":"application/json","responseJsonSchema":schema}})
            }
            _ => json!({"model":model,"store":false,"max_output_tokens":output,
                "text":{"format":{"type":"json_schema","name":format,"strict":true,"schema":schema}}}),
        };
        if cat.provider == "xai-api" {
            body["input"] =
                json!([{"role":"system","content":instructions},{"role":"user","content":prompt}]);
        } else if cat.provider == "openai-api" {
            body["instructions"] = json!(instructions);
            body["input"] = json!(prompt);
        }
        let data = serde_json::to_string(&body).map_err(|_| BLOCKED)?;
        if data.len() > MAX_BYTES || !profile.safe(&data) || url.contains(profile.key()) {
            return Err(BLOCKED.into());
        }
        Ok(Self {
            task,
            url,
            body: data.into_bytes(),
        })
    }
    fn preview(&self) -> String {
        format!("POST {}\n{}", self.url, String::from_utf8_lossy(&self.body))
    }
}

/// Exact endpoint and JSON for the PC disclosure dialog. No auth headers.
pub fn preview(provider: &str, model: &str, prompt: &str, cap: Option<u64>) -> Checked<String> {
    let profile = Profile::resolve(provider)?;
    Ok(Request::limited(&profile, model, prompt, cap)?.preview())
}
pub(crate) const ADVICE: &str = "Answer the owner's one question concisely in the owner's language. Give suggestions only, no tools, project access, commands, changes or approvals. Return JSON with one string field named summary.";

/// A prepared request stays in memory only. The second profile check at
/// dispatch binds approval to the same dedicated key and model policy.
pub(crate) struct Advice {
    req: Request,
    profile: Profile,
    model: String,
    exact: bool,
}
impl Advice {
    pub(crate) fn prepare(
        provider: &str,
        model: &str,
        prompt: &str,
        cap: Option<u64>,
    ) -> Checked<Self> {
        let profile = Profile::resolve(provider)?;
        let req = Request::for_task(&profile, model, prompt, cap, Task::advice())?;
        Ok(Self {
            req,
            profile,
            model: model.into(),
            exact: cap.is_some(),
        })
    }
    pub(crate) fn preview(&self) -> String {
        self.req.preview()
    }
    pub(crate) fn same(&self, other: &Self) -> bool {
        self.profile == other.profile
            && self.req.body == other.req.body
            && self.req.url == other.req.url
    }
    pub(crate) fn send(self, stop: &AtomicBool) -> Checked<(String, u64, u64)> {
        active(stop)?;
        let provider = self.profile.catalog.provider;
        provider_gate(provider)?;
        if self.profile != Profile::resolve(provider)? {
            return Err("PROFILE_CHANGED".into());
        }
        let response = send(&self.profile, &self.req, stop)?;
        active(stop)?;
        if self.exact
            && response[if provider == "gemini-api" {
                "modelVersion"
            } else {
                "model"
            }] != self.model
        {
            return Err("DIRECT_MODEL_MISMATCH".into());
        }
        reply::decode(&self.profile, &self.req.task, &self.model, response)
    }
}

pub(crate) fn agent() -> Agent {
    let tls = TlsConfig::builder()
        .provider(if cfg!(target_os = "linux") {
            TlsProvider::Rustls
        } else {
            TlsProvider::NativeTls
        })
        .root_certs(if cfg!(target_os = "linux") {
            RootCerts::WebPki
        } else {
            RootCerts::PlatformVerifier
        })
        .build();
    let config = Agent::config_builder()
        .https_only(true)
        .tls_config(tls)
        .proxy(None)
        .max_redirects(0)
        .max_redirects_will_error(true)
        .http_status_as_error(false)
        .max_idle_connections(0)
        .max_idle_connections_per_host(0)
        .max_response_header_size(32768)
        .timeout_global(Some(Duration::from_secs(120)))
        .timeout_resolve(Some(Duration::from_secs(10)))
        .timeout_connect(Some(Duration::from_secs(15)))
        .timeout_send_body(Some(Duration::from_secs(20)))
        .build();
    Agent::new_with_config(config)
}

struct Body<'a> {
    data: &'a [u8],
    stop: &'a AtomicBool,
}
impl Read for Body<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        if self.stop.load(Ordering::Acquire) {
            return Err(io::ErrorKind::ConnectionAborted.into());
        }
        self.data.read(buf)
    }
}

fn status(code: u16) -> Checked<()> {
    match code {
        200..=299 => Ok(()),
        401 | 403 => Err("DIRECT_AUTH_REJECTED".into()),
        429 => Err("DIRECT_LIMIT".into()),
        _ => Err("DIRECT_HTTP_FAILED".into()),
    }
}
fn header(profile: &Profile) -> Checked<(&'static str, HeaderValue)> {
    let (name, value) = match profile.catalog.provider {
        "gemini-api" => ("x-goog-api-key", HeaderValue::from_bytes(&profile.key)),
        "anthropic-api" => ("x-api-key", HeaderValue::from_bytes(&profile.key)),
        _ => (
            "authorization",
            HeaderValue::from_str(&format!("Bearer {}", profile.key())),
        ),
    };
    let mut value = value.map_err(|_| "DIRECT_KEY_REQUIRED")?;
    value.set_sensitive(true);
    Ok((name, value))
}
fn active(stop: &AtomicBool) -> Checked<()> {
    if stop.load(Ordering::Acquire) {
        return Err("CANCELLED".into());
    }
    Ok(())
}
fn send(profile: &Profile, req: &Request, stop: &AtomicBool) -> Checked<Value> {
    let (name, key) = header(profile)?;
    let mut post = agent()
        .post(&req.url)
        .header("content-type", "application/json")
        .header("accept", "application/json")
        .header("accept-encoding", "identity")
        .header("connection", "close")
        .header("content-length", req.body.len().to_string())
        .header(name, key);
    if profile.catalog.provider == "anthropic-api" {
        post = post.header("anthropic-version", "2023-06-01");
    }
    active(stop)?;
    let mut data = Body {
        data: &req.body,
        stop,
    };
    let response = post.send(ureq::SendBody::from_reader(&mut data));
    active(stop)?;
    let mut response = response.map_err(|_| UNKNOWN)?;
    status(response.status().as_u16())?;
    let headers = response.headers();
    if headers.contains_key("content-encoding")
        || headers.contains_key("location")
        || !headers
            .get("content-type")
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.split(';').next())
            .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json"))
    {
        return Err(BAD.into());
    }
    if headers
        .get("content-length")
        .and_then(|s| s.to_str().ok())
        .and_then(|s| s.parse::<u64>().ok())
        .is_some_and(|n| n > MAX_BYTES as u64)
    {
        return Err("DIRECT_RESPONSE_LIMIT".into());
    }
    let mut reader = response.body_mut().as_reader();
    let mut body = Vec::new();
    let mut buf = [0u8; 16384];
    loop {
        active(stop)?;
        let n = reader.read(&mut buf).map_err(|_| UNKNOWN)?;
        if n == 0 {
            break;
        }
        if body.len() + n > MAX_BYTES {
            return Err("DIRECT_RESPONSE_LIMIT".into());
        }
        body.extend(&buf[..n]);
    }
    active(stop)?;
    serde_json::from_slice(&body).map_err(|_| UNKNOWN.into())
}

fn provider_gate(provider: &str) -> Checked<()> {
    let v = V::object([
        ("run", 0_i64.into()),
        ("provider", provider.into()),
        ("auth", "dedicated_key_unverified".into()),
        ("localOnly", false.into()),
        ("available", true.into()),
        ("verified", false.into()),
        ("direct", false.into()),
        ("authorized", true.into()),
        ("unattended", false.into()),
    ]);
    dd_engine::Controller::default()
        .apply("provider", &v)
        .map(|_| ())
        .map_err(String::from)
}

/// Invoked only after the dispatcher consumes the matching PC consent. Never
/// retry here, including unknown results and interrupted response reads.
pub fn generate(
    provider: &str,
    model: &str,
    prompt: &str,
    cap: Option<u64>,
    stop: &AtomicBool,
) -> Checked<(String, u64, u64)> {
    active(stop)?;
    let profile = Profile::resolve(provider)?;
    let request = Request::limited(&profile, model, prompt, cap)?;
    provider_gate(provider)?;
    if profile != Profile::resolve(provider)? {
        return Err("PROFILE_CHANGED".into());
    }
    let response = send(&profile, &request, stop)?;
    active(stop)?;
    if cap.is_some() {
        let field = if provider == "gemini-api" {
            "modelVersion"
        } else {
            "model"
        };
        if response[field] != model {
            return Err("DIRECT_MODEL_MISMATCH".into());
        }
    }
    reply::decode(&profile, &request.task, model, response)
}
#[cfg(test)]
mod tests;
