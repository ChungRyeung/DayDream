//! Official Gemini CLI only, never direct access to Code Assist services.
use super::*;
const ORG: &str = "DAYDREAM_GEMINI_ORGANIZATION=1 · Code Assist Standard / Enterprise required";
const POLICY: &str = "[[rule]]\ntoolName = \"*\"\ndecision = \"deny\"\npriority = 999\n";
pub(super) fn organization() -> Result<(String, String)> {
    if env::var("DAYDREAM_GEMINI_ORGANIZATION").as_deref() != Ok("1") {
        return Err(ORG.into());
    }
    let project = setting("GOOGLE_CLOUD_PROJECT")?;
    let model = setting("DAYDREAM_GEMINI_MODEL")?;
    if !(6..=30).contains(&project.len())
        || !project.as_bytes()[0].is_ascii_lowercase()
        || project.ends_with('-')
        || !project
            .bytes()
            .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || v == b'-')
        || !model.starts_with("gemini-")
        || !(8..=96).contains(&model.len())
        || !model
            .bytes()
            .all(|v| v.is_ascii_lowercase() || v.is_ascii_digit() || b"-._".contains(&v))
        || dd_pty::looks_secret(&model)
    {
        return Err(ORG.into());
    }
    for key in [
        "GOOGLE_APPLICATION_CREDENTIALS",
        "GOOGLE_API_KEY",
        "GEMINI_API_KEY",
        "GOOGLE_GENAI_USE_VERTEXAI",
        "GEMINI_CLI_SYSTEM_SETTINGS_PATH",
    ] {
        if env::var_os(key).is_some() {
            return Err("GEMINI_AUTH_CONFLICT".into());
        }
    }
    Ok((project, model))
}
fn read_reply(raw: &str, model: &str) -> jobs::Output {
    let mut answer = String::new();
    let mut key = None;
    let mut done = None;
    for line in raw.lines().filter(|s| !s.trim().is_empty()) {
        let e: Value = serde_json::from_str(line).map_err(|_| BLOCKED)?;
        if done.is_some() {
            return Err(BLOCKED.into());
        }
        if key.is_none() {
            if e["type"] != "init" {
                return Err(BLOCKED.into());
            }
            let id = e["session_id"]
                .as_str()
                .filter(|id| {
                    id.len() == 36
                        && id.bytes().enumerate().all(|(i, c)| {
                            if matches!(i, 8 | 13 | 18 | 23) {
                                c == b'-'
                            } else {
                                c.is_ascii_hexdigit()
                            }
                        })
                })
                .ok_or(BLOCKED)?;
            key = Some(id.to_string());
            continue;
        }
        if !e["session_id"].is_null() && e["session_id"].as_str() != key.as_deref() {
            return Err(BLOCKED.into());
        }
        match e["type"].as_str() {
            Some("message") if e["role"] == "user" && answer.is_empty() => {}
            Some("message") if e["role"] == "assistant" => {
                answer.push_str(e["content"].as_str().ok_or(BLOCKED)?)
            }
            Some("result") if e["status"] == "success" => {
                let stats = &e["stats"];
                if stats["tool_calls"] != 0
                    || !stats["models"]
                        .as_object()
                        .is_some_and(|m| m.len() == 1 && m.contains_key(model))
                {
                    return Err(MODE.into());
                }
                done = Some((
                    stats["input_tokens"].as_u64().unwrap_or(0),
                    stats["output_tokens"].as_u64().unwrap_or(0),
                ));
            }
            _ => return Err(BLOCKED.into()),
        }
    }
    let (i, o) = done.ok_or(FAILED)?;
    if answer.trim().is_empty() || i > 10_000_000 || o > 1_000_000 {
        return Err(FAILED.into());
    }
    Ok((answer, i, o))
}
pub(super) fn request(ctx: &Context, input: &str) -> jobs::Output {
    let home = home()?;
    for path in std::iter::once(home.as_path()).chain(ctx.cwd.ancestors()) {
        for file in [".env", ".gemini/.env"] {
            absent(&path.join(file))?;
        }
    }
    #[cfg(windows)]
    let managed = PathBuf::from(setting("ProgramData")?).join("gemini-cli");
    #[cfg(target_os = "linux")]
    let managed = PathBuf::from("/etc/gemini-cli");
    for file in ["policies", "settings.json", "system-defaults.json"] {
        absent(&managed.join(file))?;
    }
    let root = ctx.cwd.join(".gemini");
    fs::create_dir(&root).map_err(|_| BLOCKED)?;
    let settings = root.join("settings.json");
    let policy = root.join("deny.toml");
    let raw=json!({
        "security":{"auth":{"enforcedType":"oauth-personal","useExternal":false},"disableYoloMode":true},
        "admin":{"mcp":{"enabled":false},"extensions":{"enabled":false},"skills":{"enabled":false}},
        "tools":{"core":[]},"hooksConfig":{"enabled":false},"skills":{"enabled":false},
        "experimental":{"enableAgents":false,"autoMemory":false},"telemetry":{"enabled":false},
        "context":{"fileName":format!("disabled-{}.md",nonce()?)},"advanced":{"ignoreLocalEnv":true},
        "general":{"sessionRetention":{"enabled":false},"enableAutoUpdate":false}
    }).to_string();
    for (file, text) in [(&settings, raw.as_str()), (&policy, POLICY)] {
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(file)
            .and_then(|mut f| f.write_all(text.as_bytes()))
            .map_err(|_| BLOCKED)?;
    }
    let check = || -> Result<()> {
        if !ctx.cwd.read_dir().is_ok_and(|d| d.count() == 1)
            || !root.read_dir().is_ok_and(|d| d.count() == 2)
            || fs::read_to_string(&settings).map_err(|_| BLOCKED)? != raw
            || fs::read_to_string(&policy).map_err(|_| BLOCKED)? != POLICY
        {
            return Err(BLOCKED.into());
        }
        Ok(())
    };
    check()?;
    if ctx.once(&["--version"], "")?.trim() != "0.74.1" {
        return Err("GEMINI_CLI_VERSION_UNCONFIRMED".into());
    }
    let help = ctx.once(&["--help"], "")?;
    for flag in [
        "--admin-policy",
        "--extensions",
        "--allowed-mcp-server-names",
        "--model",
        "--list-models",
        "--approval-mode",
        "--prompt",
        "--output-format",
    ] {
        if !help.contains(flag) {
            return Err("GEMINI_CONTROLS_UNCONFIRMED".into());
        }
    }
    let flags = [
        "--admin-policy",
        policy.to_str().ok_or(BLOCKED)?,
        "--extensions",
        "none",
        "--allowed-mcp-server-names",
        "none",
    ];
    check()?;
    let list = ctx.once(
        &[
            flags.as_slice(),
            &["--list-models", "--output-format", "json"],
        ]
        .concat(),
        "",
    )?;
    let models: Vec<Value> = serde_json::from_str(&list).map_err(|_| BLOCKED)?;
    let model = &ctx.profile.model;
    if !models.iter().any(|v| v["modelId"] == *model) {
        return Err("GEMINI_MODEL_UNCONFIRMED".into());
    }
    check()?;
    let output = ctx.once(
        &[
            flags.as_slice(),
            &[
                "--approval-mode",
                "default",
                "--model",
                model,
                "--output-format",
                "stream-json",
                "--prompt",
                SYSTEM,
            ],
        ]
        .concat(),
        input,
    )?;
    check()?;
    read_reply(&output, model)
}
#[test]
fn no_foreign_sessions_models_or_actions() {
    let response = r#"{"type":"init","session_id":"12345678-1234-1234-1234-123456789abc"}
{"type":"message","role":"assistant","content":"ok"}
{"type":"result","status":"success","stats":{"models":{"gemini-test":{}},"tool_calls":0}}"#;
    assert_eq!(read_reply(response, "gemini-test").unwrap().0, "ok");
    assert!(read_reply(response, "gemini-other").is_err());
    assert!(read_reply(&response.replace("message", "tool_call"), "gemini-test").is_err());
    assert!(read_reply(&response.replace("calls\":0", "calls\":1"), "gemini-test").is_err());
}
