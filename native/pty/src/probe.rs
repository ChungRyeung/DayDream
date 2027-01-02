//! Authentication and option preflight using only the official CLI. Probes
//! run in the same bounded, kill-on-close job protocol as the native engine.
//! Login output (including any account identifiers) never leaves this module.
#![forbid(unsafe_code)]
use crate::{
    client,
    harness::{FLAGS, Launch, MODEL, UNSAFE, disabled, pin},
};
use serde_json::Value;
use std::{
    env,
    io::{Read, Write},
    path::{Path, PathBuf},
    thread,
};
const PROBE: &str = "NATIVE_PROBE_FAILED";
const CONFLICT: &str = "PROFILE_AUTH_CONFLICT";

fn read(stream: impl Read, limit: usize) -> Result<Vec<u8>, String> {
    let mut bytes = Vec::new();
    stream
        .take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| PROBE)?;
    if bytes.len() > limit {
        return Err(PROBE.into());
    }
    Ok(bytes)
}

pub(crate) fn run(
    helper: &Path,
    spec: &Launch,
    exe: &Path,
    args: &[&str],
) -> Result<(String, String), String> {
    client::healthy()?;
    let mut packet = Launch {
        exe: exe.into(),
        dir: spec.dir.clone(),
        args: args.iter().map(|s| s.to_string()).collect(),
        env: spec.env.clone(),
    }
    .packet(Some(15000))?;
    let mut child = client::command(helper)?.spawn().map_err(|_| PROBE)?;
    let mut input = child.stdin.take().unwrap();
    let mut output = child.stdout.take().unwrap();
    let errors = child.stderr.take().unwrap();
    let error_thread = thread::spawn(move || read(errors, 256 * 1024));
    let result = (|| -> Result<Vec<u8>, String> {
        input.write_all(&packet).map_err(|_| PROBE)?;
        let mut status = [0; 8];
        output.read_exact(&mut status).map_err(|_| PROBE)?;
        if &status[..4] != b"DDRG" || status[4..] == [0; 4] {
            return Err(PROBE.into());
        }
        input.write_all(&[1]).map_err(|_| PROBE)?;
        read(output, 4 * 1024 * 1024 + 8)
    })();
    packet.fill(0);
    drop(input);
    let code = child.wait().map_err(|_| client::quarantine())?.code();
    let errors = error_thread.join().map_err(|_| PROBE)?;
    match code {
        Some(0) => {}
        Some(41 | 43 | 44 | 45) => return Err(PROBE.into()),
        _ => return Err(client::quarantine()),
    }
    let mut bytes = result?;
    if !bytes.ends_with(b"ACJW\0\0\0\0") {
        return Err(PROBE.into());
    }
    bytes.truncate(bytes.len() - 8);
    Ok((
        String::from_utf8(bytes).map_err(|_| PROBE)?,
        String::from_utf8(errors?).map_err(|_| PROBE)?,
    ))
}

fn conflict(provider: &str, key: &str) -> bool {
    let k = key.to_ascii_uppercase();
    match provider {
        "codex" => matches!(
            k.as_str(),
            "OPENAI_API_KEY"
                | "CODEX_API_KEY"
                | "CODEX_ACCESS_TOKEN"
                | "AZURE_OPENAI_API_KEY"
                | "OPENAI_BASE_URL"
                | "OPENAI_API_BASE"
                | "CODEX_BASE_URL"
                | "OPENAI_ORGANIZATION"
                | "OPENAI_PROJECT"
                | "OPENAI_ORG_ID"
                | "OPENAI_PROJECT_ID"
        ),
        "claude" => {
            [
                "ANTHROPIC_",
                "CLAUDE_CODE_USE_",
                "CLAUDE_CODE_OAUTH",
                "CLAUDE_CODE_API_",
                "CLAUDE_CODE_PROXY",
                "CLAUDE_CODE_BETA_AUTH",
            ]
            .iter()
            .any(|p| k.starts_with(p))
                || matches!(
                    k.as_str(),
                    "CLAUDE_CONFIG_DIR" | "HTTP_PROXY" | "HTTPS_PROXY" | "ALL_PROXY"
                )
        }
        _ => true,
    }
}

fn check_codex(helper: &Path, spec: &Launch, model: &str) -> Result<(), String> {
    let check = |args: &[&str]| run(helper, spec, &spec.exe, args);
    let version = check(&["--version"])?.0;
    if !version.trim().strip_prefix("codex-cli ").is_some_and(|v| {
        v.as_bytes().first().is_some_and(u8::is_ascii_digit)
            && v.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-._".contains(&b))
    }) {
        return Err("CODEX_VERSION_UNCONFIRMED".into());
    }
    let help = check(&["exec", "--help"])?.0;
    if [
        "--ignore-user-config",
        "--ignore-rules",
        "--json",
        "--ephemeral",
        "--sandbox",
        "--skip-git-repo-check",
        "--no-read-memories",
        "--no-subagents",
        "--web-search",
        "--strict-config",
        "--output-schema",
    ]
    .iter()
    .any(|flag| !help.contains(flag))
    {
        return Err("CODEX_FLAGS_UNAVAILABLE".into());
    }
    let mut args = vec!["features", "list"];
    args.extend(disabled());
    let list = check(&args)?.0;
    if FLAGS.iter().any(|&flag| {
        !list.lines().any(|line| {
            let mut columns = line.split_whitespace();
            columns.next() == Some(flag) && columns.next_back() == Some("false")
        })
    }) {
        return Err("CODEX_CONTROLS_UNCONFIRMED".into());
    }
    let (out, err) = check(&["login", "status"]).map_err(|_| "CODEX_LOGIN_REQUIRED")?;
    let mut login = false;
    for line in out.lines().chain(err.lines()) {
        let line = line.trim();
        if line.eq_ignore_ascii_case("Logged in using ChatGPT") {
            login = true
        } else if line.to_ascii_lowercase().starts_with("logged in using ") {
            return Err(CONFLICT.into());
        }
    }
    if !login {
        return Err("CODEX_LOGIN_REQUIRED".into());
    }
    if !model.is_empty() {
        if !help.contains("--model") {
            return Err(MODEL.into());
        }
        let mut args = vec!["debug", "models", "--bundled"];
        args.extend(disabled());
        args.extend(["-c", r#"model_provider="openai""#]);
        let catalog: Value = serde_json::from_str(&check(&args)?.0).map_err(|_| MODEL)?;
        let effort = spec.args.iter().find_map(|s| {
            s.strip_prefix("model_reasoning_effort=\"")
                .and_then(|v| v.strip_suffix('"'))
        });
        if !catalog["models"].as_array().is_some_and(|arr| {
            arr.iter().any(|r| {
                r["visibility"] == "list"
                    && r["slug"] == model
                    && effort.is_none_or(|v| {
                        r["supported_reasoning_levels"]
                            .as_array()
                            .is_some_and(|a| a.iter().any(|e| e["effort"] == v || e == v))
                    })
            })
        }) {
            return Err(MODEL.into());
        }
    }
    Ok(())
}

pub(crate) fn claude_model(model: &str) -> bool {
    if matches!(model, "sonnet" | "opus" | "haiku") {
        return true;
    }
    let mut parts = model.split('-');
    if parts.next() != Some("claude") || !matches!(parts.next(), Some("opus" | "sonnet" | "haiku"))
    {
        return false;
    }
    let number = |s: &str, min: u8| {
        !s.starts_with('0')
            && s.len() <= 2
            && s.bytes().all(|b| b.is_ascii_digit())
            && s.parse::<u8>().is_ok_and(|n| n >= min)
    };
    if !parts.next().is_some_and(|s| number(s, 4)) {
        return false;
    }
    let mut suffix = parts.next();
    if suffix.is_some_and(|s| number(s, 1)) {
        suffix = parts.next()
    }
    suffix.is_none_or(|s| {
        s.len() == 8
            && s.starts_with("20")
            && s.bytes().all(|b| b.is_ascii_digit())
            && s[4..6].parse::<u8>().is_ok_and(|m| (1..=12).contains(&m))
            && s[6..8].parse::<u8>().is_ok_and(|d| (1..=31).contains(&d))
    }) && parts.next().is_none()
}

fn subscription(status: &str) -> Result<(), String> {
    let s: Value = serde_json::from_str(status).map_err(|_| "CLAUDE_LOGIN_REQUIRED")?;
    if s["loggedIn"] != true {
        return Err("CLAUDE_LOGIN_REQUIRED".into());
    }
    if s["apiProvider"] != "firstParty"
        || s["authMethod"] != "claude.ai"
        || (!s["apiKeySource"].is_null() && s["apiKeySource"] != "none")
    {
        return Err("CLAUDE_AUTH_CONFLICT".into());
    }
    if !matches!(
        s["subscriptionType"].as_str(),
        Some("pro" | "max" | "ultra" | "team" | "enterprise")
    ) {
        return Err("CLAUDE_SUBSCRIPTION_UNCONFIRMED".into());
    }
    Ok(())
}

fn continuity(status: &str, version: &str, exe: &Path, args: &[String]) -> Result<String, String> {
    const ERROR: &str = "CLAUDE_RESUME_UNAVAILABLE";
    let release = version
        .trim()
        .strip_suffix(" (Claude Code)")
        .ok_or(ERROR)?
        .split('.')
        .map(str::parse::<u32>)
        .collect::<Result<Vec<_>, _>>()
        .map_err(|_| ERROR)?;
    if release.len() != 3 || release.as_slice() < [2, 1, 223].as_slice() {
        return Err(ERROR.into());
    }
    let data: Value = serde_json::from_str(status).map_err(|_| ERROR)?;
    let email = data["email"]
        .as_str()
        .filter(|x| !x.trim().is_empty())
        .ok_or(ERROR)?;
    // Only a volatile digest leaves this module. Include the selected model,
    // launch flags and program revision in addition to the subscription owner.
    let evidence = serde_json::to_vec(&(
        email,
        &data["orgId"],
        &data["subscriptionType"],
        version,
        exe,
        args,
    ))
    .map_err(|_| ERROR)?;
    dd_owner::ntfs::digest(&evidence).map_err(|_| ERROR.into())
}
fn check_claude(helper: &Path, spec: &Launch, remember: bool) -> Result<Option<String>, String> {
    const BLOCKED: &str = "CLAUDE_MANAGED_POLICY";
    #[cfg(target_os = "linux")]
    let base = PathBuf::from("/etc/claude-code");
    #[cfg(windows)]
    let base = PathBuf::from(spec.env.get("PROGRAMFILES").ok_or(BLOCKED)?).join("ClaudeCode");
    for file in [
        "managed-settings.json",
        "managed-settings.d",
        "managed-mcp.json",
    ] {
        if base.join(file).try_exists().unwrap_or(true) {
            return Err(BLOCKED.into());
        }
    }
    #[cfg(windows)]
    {
        let ps = PathBuf::from(spec.env.get("SYSTEMROOT").ok_or(BLOCKED)?)
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        let _pin = pin(&ps)?;
        // Constant registry check only. No workspace data in this command.
        const POLICY: &str = r"$ErrorActionPreference='Stop'; if ((Test-Path 'HKLM:\SOFTWARE\Policies\ClaudeCode') -or (Test-Path 'HKCU:\SOFTWARE\Policies\ClaudeCode')) {exit 1}; exit 0";
        run(
            helper,
            spec,
            &ps,
            &[
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                POLICY,
            ],
        )
        .map_err(|_| BLOCKED)?;
    }
    let check = |args: &[&str]| run(helper, spec, &spec.exe, args);
    let version = check(&["--version"])?.0;
    if !version
        .trim()
        .strip_suffix(" (Claude Code)")
        .is_some_and(|v| {
            v.split('.').count() == 3 && v.split('.').all(|n| n.parse::<u32>().is_ok())
        })
    {
        return Err("CLAUDE_VERSION_UNCONFIRMED".into());
    }
    let help = check(&["--help"])?.0;
    let options = help
        .split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '-' | '_'))
        .collect::<std::collections::HashSet<_>>();
    if [
        "--output-format",
        "--model",
        "stream-json",
        "--safe-mode",
        "--setting-sources",
        "--settings",
        "--strict-mcp-config",
        "--tools",
        "--no-session-persistence",
        "--disable-slash-commands",
        "--print",
        "--permission-mode",
        "dontAsk",
        "--verbose",
        "--include-hook-events",
    ]
    .iter()
    .any(|arg| !options.contains(arg))
    {
        return Err("CLAUDE_FLAGS_UNAVAILABLE".into());
    }
    if spec.args.windows(2).any(|a| {
        a[0] == "--effort" && (!options.contains("--effort") || !options.contains(a[1].as_str()))
    }) {
        return Err("UNSUPPORTED_EFFORT".into());
    }
    let status = check(&[
        "--safe-mode",
        "--setting-sources",
        "",
        "--settings",
        r#"{"disableAllHooks":true}"#,
        "auth",
        "status",
        "--json",
    ])
    .map_err(|_| "CLAUDE_LOGIN_REQUIRED")?;
    subscription(&status.0)?;
    if !remember {
        return Ok(None);
    }
    if !options.contains("--session-id") || !options.contains("--resume") {
        return Err("CLAUDE_RESUME_UNAVAILABLE".into());
    }
    continuity(&status.0, &version, &spec.exe, &spec.args).map(Some)
}

pub(crate) fn authorize(
    pty: &Path,
    provider: &str,
    model: &str,
    spec: &Launch,
) -> Result<(), String> {
    authorize_scoped(pty, provider, model, spec, false).map(|_| ())
}
pub(crate) fn authorize_scoped(
    pty: &Path,
    provider: &str,
    model: &str,
    spec: &Launch,
    remember: bool,
) -> Result<Option<String>, String> {
    if env::vars_os().any(|(key, value)| {
        !value.is_empty() && key.to_str().is_some_and(|key| conflict(provider, key))
    }) {
        return Err(CONFLICT.into());
    }
    #[cfg(target_os = "linux")]
    let job = pty.with_file_name("daydream-job");
    #[cfg(windows)]
    let job = pty.with_file_name(
        if pty
            .file_name()
            .is_some_and(|name| name.eq_ignore_ascii_case("daydream-pty.exe"))
        {
            "daydream-job.exe"
        } else {
            "DayDream-Job-windows-x64.exe"
        },
    );
    let _job = pin(&job)?;
    match provider {
        "claude" => check_claude(&job, spec, remember),
        "codex" if !remember => check_codex(&job, spec, model).map(|_| None),
        _ => Err(UNSAFE.into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn owner_model_and_version_are_part_of_manual_continuity() {
        let login = r#"{"email":"fake@example.invalid","subscriptionType":"team","orgId":"A"}"#;
        let exe = Path::new("claude.exe");
        let version = "2.1.223 (Claude Code)";
        let key = continuity(login, version, exe, &[]).unwrap();
        assert!(!key.contains("fake") && !key.contains("example"));
        assert_ne!(
            key,
            continuity(&login.replace("fake", "other"), version, exe, &[]).unwrap()
        );
        assert_ne!(
            key,
            continuity(login, version, exe, &["--model".into(), "sonnet".into()]).unwrap()
        );
        assert!(continuity("{}", version, exe, &[]).is_err());
        assert!(continuity(login, "2.1.222 (Claude Code)", exe, &[]).is_err());
    }
    #[test]
    fn manual_login_only() {
        let valid = r#"{"loggedIn":true,"apiProvider":"firstParty","authMethod":"claude.ai","subscriptionType":"max"}"#;
        assert_eq!(subscription(valid), Ok(()));
        for invalid in [
            valid.replace("true", "false"),
            valid.replace("firstParty", "api"),
            valid.replace("max", "none"),
            valid.replace("claude.ai", "token"),
            valid.replace("}", r#","apiKeySource":"settings"}"#),
        ] {
            assert!(subscription(&invalid).is_err());
        }
        assert!(conflict("claude", "Http_Proxy"));
        assert!(conflict("codex", "openai_API_key"));
        assert!(claude_model("claude-sonnet-4-5-20251101"));
        assert!(!claude_model("claude-opus-3"));
        assert!(!claude_model("claude-haiku-4-8-other"));
    }
}
