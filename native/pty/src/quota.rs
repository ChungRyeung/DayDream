//! Explicit local quota lookups only. No prompts, threads, tools, remote callers,
//! token files or private HTTP clients. All provider bytes stay inside this boundary.
#![forbid(unsafe_code)]
use crate::{
    Terminal, client,
    harness::{FLAGS, Launch, disabled, empty, environment, find, pin},
    probe,
};
use serde_json::{Value, json};
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    path::Path,
    thread,
};
const FAILED: &str = "PLAN_READ_UNAVAILABLE";
const LOCKED: &str = "PLAN_CONFIG_UNSAFE";
type Result<T> = std::result::Result<T, String>;

pub fn claude(helper: &Path, dir: &Path) -> Result<Terminal> {
    client::healthy()?;
    empty(dir)?;
    let exe = find("claude").ok_or(FAILED)?;
    let _pin = pin(&exe)?;
    let mut env = environment("claude")?;
    env.remove("CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC");
    for k in ["DISABLE_ERROR_REPORTING", "DISABLE_FEEDBACK_COMMAND"] {
        env.insert(k.into(), "1".into());
    }
    let args = [
        "--safe-mode",
        "--setting-sources",
        "",
        "--settings",
        r#"{"disableAllHooks":true}"#,
        "--tools",
        "",
        "--strict-mcp-config",
    ]
    .map(String::from)
    .to_vec();
    let spec = Launch {
        exe,
        dir: dir.into(),
        args,
        env,
    };
    probe::authorize(helper, "claude", "", &spec)?;
    Terminal::open(helper, &spec, || {
        empty(dir)?;
        client::healthy()
    })
}
pub fn check_empty(dir: &Path) -> Result<()> {
    empty(dir)
}
fn validate(c: &Value) -> Result<Vec<String>> {
    if c["forced_login_method"] != "chatgpt"
        || c["chatgpt_base_url"] != "https://chatgpt.com/backend-api/"
        || c["model_provider"] != "openai"
        || !c["proxy"].is_null()
        || !c["openai_base_url"].is_null()
        || c["web_search"] != "disabled"
        || c["project_doc_max_bytes"] != 0
        || c["approval_policy"] != "never"
        || c["sandbox_mode"] != "read-only"
        || FLAGS.iter().any(|f| c["features"][*f] != false)
    {
        return Err(LOCKED.into());
    }
    let servers = c["mcp_servers"].as_object().ok_or(LOCKED)?;
    if servers.len() > 64
        || servers.keys().any(|s| {
            s.is_empty()
                || s.len() > 80
                || crate::looks_secret(s)
                || !s
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        })
    {
        return Err(LOCKED.into());
    }
    Ok(servers
        .iter()
        .filter(|(_, s)| s["enabled"] != false)
        .map(|(s, _)| s.clone())
        .collect())
}
fn windows(v: &Value) -> Vec<Value> {
    let q = &v["rateLimitsByLimitId"]["codex"];
    let q = if q.is_null() { &v["rateLimits"] } else { q };
    if !q["limitId"].is_null() && q["limitId"] != "codex" {
        return vec![];
    }
    [&q["primary"], &q["secondary"]]
        .into_iter()
        .filter_map(|p| {
            let w = p["windowDurationMins"]
                .as_u64()
                .filter(|w| (1..=366 * 1440).contains(w))?;
            let u = p["usedPercent"]
                .as_f64()
                .filter(|u| (0.0..=100.).contains(u))?;
            let r = p["resetsAt"].as_u64().and_then(|r| r.checked_mul(1000));
            Some(json!({"window":w,"percent":u,"reset":r}))
        })
        .collect()
}
// A CLI may merge configured MCP names into an empty table. Restart under the
// exact disabled key set and check the resulting config before account/read.
enum Reply {
    Disable(Vec<String>),
    Data(Value),
}
fn protocol(mut input: impl Write, mut output: impl BufRead, dir: &Path) -> Result<Reply> {
    let mut call = |id: u64, method: &str, params: Value| -> Result<Value> {
        let mut req = json!({"method":method,"params":params});
        if id != 0 {
            req["id"] = id.into();
        }
        let mut buf = req.to_string().into_bytes();
        buf.push(b'\n');
        input
            .write_all(&(buf.len() as u32).to_le_bytes())
            .and_then(|_| input.write_all(&buf))
            .map_err(|_| FAILED)?;
        if id == 0 {
            return Ok(Value::Null);
        }
        for _ in 0..100 {
            let mut line = String::new();
            if output.read_line(&mut line).map_err(|_| FAILED)? == 0 {
                return Err(FAILED.into());
            }
            let v: Value = serde_json::from_str(&line).map_err(|_| FAILED)?;
            if let Some(event) = v["method"].as_str() {
                if !v["id"].is_null()
                    || event.starts_with("hook/")
                    || event.starts_with("mcpServer/")
                    || (id >= 3 && event == "account/updated")
                {
                    return Err(LOCKED.into());
                }
                continue;
            }
            if v["id"] != id || (!v["error"].is_null() && id < 4) {
                return Err(FAILED.into());
            }
            return Ok(v["result"].clone());
        }
        Err(FAILED.into())
    };
    call(
        1,
        "initialize",
        json!({"clientInfo":{"name":"daydream","title":"DayDream","version":env!("CARGO_PKG_VERSION")}}),
    )?;
    call(0, "initialized", json!({}))?;
    let config = call(
        2,
        "config/read",
        json!({"cwd":dir.to_str().ok_or(LOCKED)?,"includeLayers":false,"excludeOrigins":true}),
    )?;
    let enabled = validate(&config["config"])?;
    if !enabled.is_empty() {
        return Ok(Reply::Disable(enabled));
    }
    empty(dir)?;
    let account = call(3, "account/read", json!({"refreshToken":false}))?;
    if account["requiresOpenaiAuth"] != true || account["account"]["type"] != "chatgpt" {
        return Err("CODEX_LOGIN_REQUIRED".into());
    }
    let limits = windows(&call(4, "account/rateLimits/read", json!({}))?);
    let count = call(5, "account/usage/read", json!({}))?["summary"]["lifetimeTokens"].as_u64();
    if limits.is_empty() && count.is_none() {
        return Err(FAILED.into());
    }
    Ok(Reply::Data(json!({"limits":limits,"lifetime":count})))
}
fn duplex(job: &Path, spec: &Launch) -> Result<Reply> {
    client::healthy()?;
    empty(&spec.dir)?;
    let mut packet = spec.packet(Some(15000))?;
    packet[..4].copy_from_slice(b"DDX6");
    let mut child = client::command(job)?.spawn().map_err(|_| FAILED)?;
    let mut input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap();
    let errors = child.stderr.take().unwrap();
    let thread = thread::spawn(move || io::copy(&mut errors.take(2_097_153), &mut io::sink()));
    let result = (|| {
        input.write_all(&packet).map_err(|_| FAILED)?;
        let mut status = [0; 8];
        output.read_exact(&mut status).map_err(|_| FAILED)?;
        if &status[..4] != b"DDRG" || status[4..] == [0; 4] {
            return Err(FAILED.into());
        }
        input.write_all(&[1]).map_err(|_| FAILED)?;
        protocol(
            &mut input,
            BufReader::new(output.take(2_097_152)),
            &spec.dir,
        )
    })();
    packet.fill(0);
    let _ = input.write_all(&[0; 4]);
    drop(input);
    let code = child.wait().map_err(|_| client::quarantine())?.code();
    let drained = thread.join();
    if !matches!(code, Some(0 | 41 | 43 | 44 | 45 | 46)) {
        return Err(client::quarantine());
    }
    if !matches!(drained, Ok(Ok(0..=2_097_152))) {
        return Err(FAILED.into());
    }
    result
}
pub fn codex(helper: &Path, dir: &Path) -> Result<Value> {
    client::healthy()?;
    empty(dir)?;
    #[cfg(target_os = "linux")]
    let job = helper.with_file_name("daydream-job");
    #[cfg(windows)]
    let job = helper.with_file_name(
        if helper
            .file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("daydream-pty.exe"))
        {
            "daydream-job.exe"
        } else {
            "DayDream-Job-windows-x64.exe"
        },
    );
    let _job = pin(&job)?;
    let exe = find("codex").ok_or(FAILED)?;
    let _pin = pin(&exe)?;
    let mut args = vec![
        "app-server",
        "--listen",
        "stdio://",
        "--forced-login-method",
        "chatgpt",
        "--strict-config",
    ];
    args.extend(disabled());
    for pair in [
        r#"approval_policy="never""#,
        r#"sandbox_mode="read-only""#,
        r#"web_search="disabled""#,
        r#"model_provider="openai""#,
        "project_doc_max_bytes=0",
        "mcp_servers={}",
        r#"chatgpt_base_url="https://chatgpt.com/backend-api/""#,
    ] {
        args.extend(["-c", pair]);
    }
    let mut spec = Launch {
        exe,
        dir: dir.into(),
        args: args.into_iter().map(String::from).collect(),
        env: environment("codex")?,
    };
    probe::authorize(helper, "codex", "", &spec)?;
    match duplex(&job, &spec)? {
        Reply::Data(v) => Ok(v),
        Reply::Disable(names) => {
            for key in names {
                spec.args
                    .extend(["-c".to_owned(), format!("mcp_servers.{key}.enabled=false")]);
            }
            match duplex(&job, &spec)? {
                Reply::Data(v) => Ok(v),
                _ => Err(LOCKED.into()),
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_numeric_codex_limits() {
        let mut r = json!({"rateLimits":{"limitId":"codex","primary":{"windowDurationMins":300,"usedPercent":45.5,"resetsAt":12345,"identity":"secret"},"secondary":{"windowDurationMins":10080,"usedPercent":-1}}});
        assert_eq!(
            windows(&r),
            vec![json!({"window":300,"percent":45.5,"reset":12345000})]
        );
        r["rateLimits"]["limitId"] = "other".into();
        assert!(windows(&r).is_empty());
    }
    #[test]
    fn rejects_unexpected_requests() {
        assert!(
            protocol(
                Vec::new(),
                &b"{\"id\":2,\"method\":\"test\"}\n"[..],
                Path::new("test")
            )
            .is_err()
        );
    }
}
