//! PC-requested local text generation. Inventory, LM Link / cloud isolation,
//! signed peer checks, context ceilings and a bounded HTTP exchange are shared
//! with the native PTY preflight. No remote fallback, tools, or model pulls.
#![forbid(unsafe_code)]
use serde_json::Value;
use std::sync::atomic::{AtomicBool, Ordering};

pub fn models(provider: &str) -> Result<Vec<String>, String> {
    dd_pty::local::models(provider)
}

pub fn output_tokens(node: &crate::flow::Node) -> u64 {
    node.config
        .get("outputTokens")
        .map_or(4096, |value| value.as_u64().unwrap_or(0))
}

pub fn generate(
    provider: &str,
    model: &str,
    prompt: &str,
    output_tokens: u64,
    stop: &AtomicBool,
) -> Result<(String, u64, u64), String> {
    if stop.load(Ordering::Acquire) {
        return Err("CANCELLED".into());
    }
    if !matches!(provider, "ollama" | "lmstudio") {
        return Err("PROVIDER_UNAVAILABLE".into());
    }
    if !(256..=4096).contains(&output_tokens) {
        return Err("UNSUPPORTED_OUTPUT_LIMIT".into());
    }
    if prompt.trim().is_empty() || prompt.len() > 16384 || prompt.contains('\0') {
        return Err("LOCAL_INPUT_LIMIT".into());
    }
    if dd_pty::looks_secret(prompt) {
        return Err("SECRET_DETECTED".into());
    }
    let verified = dd_pty::local::LocalModel::inspect(provider, model, stop)?;
    let context = verified.context();
    let limit = context
        .saturating_sub(512 + prompt.len() as u64)
        .min(output_tokens);
    if limit < 256 {
        return Err("LOCAL_CONTEXT_LIMIT".into());
    }
    let response = verified.complete(prompt, limit, stop)?;
    if stop.load(Ordering::Acquire) {
        return Err("CANCELLED".into());
    }
    finish(provider, model, &response, limit, context)
}

fn finish(
    provider: &str,
    model: &str,
    result: &Value,
    limit: u64,
    context: u64,
) -> Result<(String, u64, u64), String> {
    const INCOMPLETE: &str = "LOCAL_INCOMPLETE_TURN";
    const BAD: &str = "LOCAL_UNEXPECTED_MESSAGE";
    const USAGE: &str = "LOCAL_USAGE_MISSING";
    if result["model"] != model || !result["error"].is_null() {
        return Err("LOCAL_MODEL_CHANGED".into());
    }
    let (reason, message, input, output) = match provider {
        "ollama" if result["done"] == true => (
            &result["done_reason"],
            &result["message"],
            &result["prompt_eval_count"],
            &result["eval_count"],
        ),
        "lmstudio" => {
            let [choice] = result["choices"].as_array().ok_or(BAD)?.as_slice() else {
                return Err(BAD.into());
            };
            (
                &choice["finish_reason"],
                &choice["message"],
                &result["usage"]["prompt_tokens"],
                &result["usage"]["completion_tokens"],
            )
        }
        _ => return Err(INCOMPLETE.into()),
    };
    if reason == "length" {
        return Err("LOCAL_OUTPUT_LIMIT".into());
    }
    if reason != "stop" {
        return Err(INCOMPLETE.into());
    }
    if message["role"] != "assistant"
        || !message["function_call"].is_null()
        || (!message["refusal"].is_null() && message["refusal"] != "")
        || (!message["tool_calls"].is_null()
            && !message["tool_calls"].as_array().is_some_and(Vec::is_empty))
    {
        return Err(BAD.into());
    }
    let input = input.as_u64().filter(|n| *n > 0).ok_or(USAGE)?;
    let output = output.as_u64().filter(|n| *n > 0).ok_or(USAGE)?;
    if output >= limit {
        return Err("LOCAL_OUTPUT_LIMIT".into());
    }
    if input.saturating_add(output) >= context {
        return Err("LOCAL_CONTEXT_LIMIT".into());
    }
    let text = message["content"].as_str().ok_or(BAD)?;
    if text.trim().is_empty() || text.contains('\0') || text.len() > 1024 * 1024 {
        return Err(BAD.into());
    }
    if dd_pty::looks_secret(text) {
        return Err("SECRET_DETECTED".into());
    }
    Ok((text.into(), input, output))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn no_traffic_on_bad_input_or_cancel() {
        let stop = AtomicBool::new(true);
        assert_eq!(
            generate("ollama", "gemma4", "hello", 4096, &stop).unwrap_err(),
            "CANCELLED"
        );
        stop.store(false, Ordering::Release);
        assert_eq!(
            generate("lmstudio", "test", "api_key=123456789", 4096, &stop).unwrap_err(),
            "SECRET_DETECTED"
        );
        assert_eq!(
            generate("codex", "codex", "hello", 4096, &stop).unwrap_err(),
            "PROVIDER_UNAVAILABLE"
        );
        for invalid in [0, 255, 4097] {
            assert_eq!(
                generate("ollama", "test", "hello", invalid, &stop).unwrap_err(),
                "UNSUPPORTED_OUTPUT_LIMIT"
            );
        }
    }

    #[test]
    fn only_complete_matching_text_and_actual_usage() {
        let message = json!({"role":"assistant","content":"안녕하세요"});
        let mut ollama = json!({"model":"local","message":message,"done":true,"done_reason":"stop","prompt_eval_count":11,"eval_count":7});
        let mut studio = json!({"model":"local","choices":[{"message":message,"finish_reason":"stop"}],"usage":{"prompt_tokens":11,"completion_tokens":7}});
        for (name, reply) in [("ollama", &ollama), ("lmstudio", &studio)] {
            assert_eq!(
                finish(name, "local", reply, 256, 4096),
                Ok(("안녕하세요".into(), 11, 7))
            );
            assert!(finish(name, "other", reply, 256, 4096).is_err());
            assert!(finish(name, "local", reply, 7, 4096).is_err());
            assert!(finish(name, "local", reply, 256, 18).is_err());
        }
        ollama["message"]["tool_calls"] = json!([{}]);
        assert!(finish("ollama", "local", &ollama, 256, 4096).is_err());
        studio["choices"][0]["finish_reason"] = json!("length");
        assert!(finish("lmstudio", "local", &studio, 256, 4096).is_err());
    }
}
