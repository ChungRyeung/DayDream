use super::*;
const STRICT: &str = "ACP_STRICT_PROFILE_REQUIRED";
fn strict(settings: &Value) -> bool {
    settings["toolPermission"] == "strict"
        && (settings.get("agentMode").is_none() || settings["agentMode"] == "default")
        && settings["permissions"]
            .get("allow")
            .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty))
        && settings["permissions"]["deny"]
            .as_array()
            .is_some_and(|list| {
                [
                    "read_file",
                    "write_file",
                    "command",
                    "mcp",
                    "read_url",
                    "execute_url",
                    "download_url",
                ]
                .iter()
                .all(|name| list.contains(&json!(format!("{name}(*)"))))
            })
}
pub(super) fn policy() -> Result<String> {
    let dir = home()?.join(".gemini/antigravity-cli");
    let mut file = regular(&dir.join("settings.json"), 131072).map_err(|_| STRICT)?;
    let mut raw = vec![];
    file.read_to_end(&mut raw).map_err(|_| STRICT)?;
    let prefs: Value = serde_json::from_slice(&raw).map_err(|_| STRICT)?;
    if !strict(&prefs) {
        return Err(STRICT.into());
    }
    for entry in [
        "hooks.json",
        "mcp_config.json",
        "plugins",
        "agents",
        "skills",
    ] {
        let path = dir.join(entry);
        if absent(&path).is_err()
            && !(path.symlink_metadata().is_ok_and(|m| m.is_dir())
                && path.read_dir().is_ok_and(|mut d| d.next().is_none()))
        {
            return Err("ACP_EXTENSIONS_BLOCKED".into());
        }
    }
    Ok(format!("{:x}", Sha256::digest(&raw)))
}
fn gate(ctx: &Context) -> Result<()> {
    if ctx.profile.pin != policy()? || !ctx.cwd.read_dir().is_ok_and(|mut d| d.next().is_none()) {
        return Err(MODE.into());
    }
    Ok(())
}
fn send(pipe: &mut Pipe, message: Value) -> Result<()> {
    pipe.write(format!("{message}\n").as_bytes())
}
fn call(
    pipe: &mut Pipe,
    id: u8,
    method: &str,
    params: Value,
    answer: &mut String,
) -> Result<Value> {
    gate(pipe.ctx)?;
    send(
        pipe,
        json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}),
    )?;
    let mut denied = 0;
    for _ in 0..4096 {
        let m = pipe.line()?;
        if m["jsonrpc"] != "2.0" {
            return Err(BLOCKED.into());
        }
        if let Some(action) = m.get("method") {
            let p = &m["params"];
            if m.get("id").is_some() {
                if action == "session/request_permission"
                    && method == "session/prompt"
                    && p["sessionId"] == params["sessionId"]
                    && (m["id"].is_number() || m["id"].is_string())
                    && denied < 4
                {
                    denied += 1;
                    send(
                        pipe,
                        json!({"jsonrpc":"2.0","id":m["id"],"result":{"outcome":{"outcome":"cancelled"}}}),
                    )?;
                    continue;
                }
                return Err(BLOCKED.into());
            }
            if action != "session/update"
                || method == "session/prompt" && p["sessionId"] != params["sessionId"]
            {
                return Err(BLOCKED.into());
            }
            let u = &p["update"];
            match u["sessionUpdate"].as_str() {
                Some("agent_message_chunk")
                    if method == "session/prompt" && u["content"]["type"] == "text" =>
                {
                    answer.push_str(u["content"]["text"].as_str().ok_or(BLOCKED)?);
                    if answer.len() > 65536 {
                        return Err(FAILED.into());
                    }
                }
                Some("agent_thought_chunk" | "plan") if method == "session/prompt" => {}
                Some("tool_call" | "tool_call_update")
                    if matches!(
                        u["status"].as_str(),
                        Some("pending" | "failed" | "cancelled")
                    ) => {}
                Some("current_mode_update") if u["currentModeId"] == "default" => {}
                Some("available_commands_update" | "session_info_update" | "usage_update") => {}
                Some("config_option_update")
                    if u["configOptions"].as_array().is_some_and(|v| {
                        v.iter()
                            .all(|c| c["category"] != "mode" || c["currentValue"] == "default")
                    }) => {}
                _ => return Err(BLOCKED.into()),
            }
            continue;
        }
        if m["id"] != id || !m["result"].is_object() || m.get("error").is_some() {
            return Err("ACP_REQUEST_FAILED".into());
        }
        return Ok(m["result"].clone());
    }
    Err(BLOCKED.into())
}
pub(super) fn request(ctx: &Context, input: &str) -> jobs::Output {
    gate(ctx)?;
    let flags = [
        "acp",
        "--sandbox",
        "--process-per-session",
        "--disable-telemetry",
    ];
    let help = ctx.once(&["acp", "--help"], "")?;
    if !flags
        .iter()
        .all(|s| help.split_whitespace().any(|v| v == *s))
    {
        return Err("ACP_FLAGS_UNAVAILABLE".into());
    }
    let mut pipe = ctx.open(&flags)?;
    let mut output = String::new();
    let init = call(
        &mut pipe,
        1,
        "initialize",
        json!({"protocolVersion":1,"clientInfo":{"name":"DayDream","version":env!("CARGO_PKG_VERSION")},"clientCapabilities":{}}),
        &mut output,
    )?;
    if init["protocolVersion"] != 1
        || init["agentInfo"]["name"] != "Antigravity ACP Server"
        || !init["agentCapabilities"]["sessionCapabilities"]["close"].is_object()
    {
        return Err(BLOCKED.into());
    }
    let new = call(
        &mut pipe,
        2,
        "session/new",
        json!({"cwd":ctx.cwd,"mcpServers":[]}),
        &mut output,
    )?;
    let session = new["sessionId"]
        .as_str()
        .filter(|s| crate::valid_id(s))
        .ok_or(BLOCKED)?;
    let mode = new["modes"]["currentModeId"].as_str();
    let current = new["configOptions"]
        .as_array()
        .and_then(|v| v.iter().find(|c| c["category"] == "mode"))
        .map(|c| &c["currentValue"]);
    let answer = if mode.or_else(|| current.and_then(Value::as_str)) == Some("default")
        && current.is_none_or(|v| v == "default")
    {
        call(
            &mut pipe,
            3,
            "session/prompt",
            json!({"sessionId":session,"prompt":[{"type":"text","text":format!("{SYSTEM}\n\n{input}")}]}),
            &mut output,
        )
    } else {
        Err("ACP_UNSAFE_MODE".into())
    };
    call(
        &mut pipe,
        4,
        "session/close",
        json!({"sessionId":session}),
        &mut output,
    )?;
    if answer?["stopReason"] != "end_turn"
        || output.trim().is_empty()
        || !pipe.finish()?.trim().is_empty()
    {
        return Err(FAILED.into());
    }
    gate(ctx)?;
    Ok((output, 0, 0))
}
#[test]
fn profile_must_deny_native_tools_before_start() {
    let mut data = json!({"toolPermission":"strict","permissions":{"deny":["command(*)","read_file(*)","write_file(*)","mcp(*)","read_url(*)","execute_url(*)","download_url(*)"]}});
    assert!(strict(&data));
    data["permissions"]["allow"] = json!(["read_file(*)"]);
    assert!(!strict(&data));
    data["permissions"]["allow"] = json!([]);
    data["agentMode"] = json!("yolo");
    assert!(!strict(&data));
}
