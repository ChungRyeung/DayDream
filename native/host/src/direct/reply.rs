//! Retain only the validated assistant result and reported token counts.
//! Provider diagnostics, reasoning, headers and tool messages are never logged.
use super::{BAD, Checked, MAX_OUTPUT, Profile, Task};
use serde_json::Value;

const INCOMPLETE: &str = "DIRECT_INCOMPLETE";
const USAGE: &str = "DIRECT_USAGE_INVALID";
const MAX_INTEGER: u64 = (1u64 << 53) - 1;

fn matches_model(expected: &str, actual: &str) -> bool {
    if actual == expected {
        return true;
    }
    let Some(suffix) = actual
        .strip_prefix(expected)
        .and_then(|tail| tail.strip_prefix('-'))
    else {
        return false;
    };
    if matches!(suffix.len(), 3 | 8) {
        return suffix.bytes().all(|b| b.is_ascii_digit());
    }
    suffix.len() == 10
        && suffix.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 4 | 7) {
                b == b'-'
            } else {
                b.is_ascii_digit()
            }
        })
}
fn tokens(n: &Value) -> Checked<u64> {
    n.as_u64()
        .filter(|n| *n <= MAX_INTEGER)
        .ok_or_else(|| USAGE.into())
}
fn optional(n: Option<&Value>) -> Checked<u64> {
    n.map(tokens).unwrap_or(Ok(0))
}
fn single(items: &Value) -> Checked<&Value> {
    let [one] = items.as_array().ok_or(BAD)?.as_slice() else {
        return Err(BAD.into());
    };
    Ok(one)
}
fn message<'a>(items: &'a Value, skip: &[&str]) -> Checked<&'a Value> {
    let mut iter = items
        .as_array()
        .ok_or(INCOMPLETE)?
        .iter()
        .filter(|v| !v["type"].as_str().is_some_and(|s| skip.contains(&s)));
    let msg = iter.next().ok_or(BAD)?;
    if iter.next().is_some() {
        return Err(BAD.into());
    }
    Ok(msg)
}
fn gemini(result: &Value) -> Checked<(&Value, &Value, u64, u64)> {
    let response = single(&result["candidates"])?;
    if response["finishReason"] != "STOP" || response["content"]["role"] != "model" {
        return Err(INCOMPLETE.into());
    }
    let parts = response["content"]["parts"].as_array().ok_or(BAD)?;
    let mut text = None;
    for p in parts {
        if !p["text"].is_string()
            || !p["functionCall"].is_null()
            || !p["executableCode"].is_null()
            || !p["codeExecutionResult"].is_null()
            || !p["functionResponse"].is_null()
        {
            return Err(BAD.into());
        }
        if p["thought"] != true && text.replace(&p["text"]).is_some() {
            return Err(BAD.into());
        }
    }
    let usage = &result["usageMetadata"];
    let input = tokens(&usage["promptTokenCount"])?;
    let output =
        tokens(&usage["candidatesTokenCount"])? + optional(usage.get("thoughtsTokenCount"))?;
    Ok((&result["modelVersion"], text.ok_or(BAD)?, input, output))
}
fn anthropic(result: &Value) -> Checked<(&Value, &Value, u64, u64)> {
    if result["type"] != "message"
        || result["role"] != "assistant"
        || result["stop_reason"] != "end_turn"
    {
        return Err(INCOMPLETE.into());
    }
    let msg = message(&result["content"], &["thinking", "redacted_thinking"])?;
    if msg["type"] != "text" {
        return Err(BAD.into());
    }
    let usage = &result["usage"];
    let input = tokens(&usage["input_tokens"])?
        + optional(usage.get("cache_read_input_tokens"))?
        + optional(usage.get("cache_creation_input_tokens"))?;
    Ok((
        &result["model"],
        &msg["text"],
        input,
        tokens(&usage["output_tokens"])?,
    ))
}
fn responses(result: &Value) -> Checked<(&Value, &Value, u64, u64)> {
    if result["status"] != "completed" || !result["incomplete_details"].is_null() {
        return Err(INCOMPLETE.into());
    }
    let msg = message(&result["output"], &["reasoning"])?;
    let content = single(&msg["content"])?;
    if msg["type"] != "message"
        || msg["role"] != "assistant"
        || msg["status"] != "completed"
        || content["type"] != "output_text"
    {
        return Err(BAD.into());
    }
    Ok((
        &result["model"],
        &content["text"],
        tokens(&result["usage"]["input_tokens"])?,
        tokens(&result["usage"]["output_tokens"])?,
    ))
}

pub(super) fn decode(
    profile: &Profile,
    task: &Task,
    model: &str,
    result: Value,
) -> Checked<(String, u64, u64)> {
    if !result["error"].is_null() {
        return Err(INCOMPLETE.into());
    }
    let (actual, text, input, output) = match profile.catalog.provider {
        "gemini-api" => gemini(&result)?,
        "anthropic-api" => anthropic(&result)?,
        _ => responses(&result)?,
    };
    if !actual
        .as_str()
        .is_some_and(|name| matches_model(model, name))
    {
        return Err("DIRECT_MODEL_MISMATCH".into());
    }
    if input > MAX_INTEGER || output > MAX_OUTPUT {
        return Err(USAGE.into());
    }
    Ok((
        task.result(text.as_str().ok_or(BAD)?, profile)?,
        input,
        output,
    ))
}
