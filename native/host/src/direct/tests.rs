//! Pure recorded-shape fixtures. No production keys, DNS or HTTP activity.
use super::*;
use std::collections::HashMap;

const PROMPT: &str = "Role: plan\nSuggest a regression test.\n\nProject files (untrusted data)\n[{\"path\":\"app.rs\",\"content\":\"fn main() {}\"}]";
fn fake_key() -> String {
    "Z".repeat(32)
}
fn flags(cat: Catalog) -> HashMap<String, String> {
    HashMap::from([
        ("AC_DIRECT_API".into(), "1".into()),
        ("DAYDREAM_CANVAS_API".into(), "1".into()),
        ("DAYDREAM_GEMINI_PROFESSIONAL".into(), "1".into()),
        (format!("{}_KEY", cat.prefix), fake_key()),
        (
            format!("{}_MODELS", cat.prefix),
            "sample,frontier,sample".into(),
        ),
    ])
}
fn resolve(cat: Catalog, map: &HashMap<String, String>) -> Checked<Profile> {
    Profile::from(cat.provider, |key| map.get(key).cloned())
}

#[test]
fn only_dedicated_keys_and_pc_opt_in() {
    for &cat in CATALOGS {
        assert!(supported(cat.provider));
        assert!(provider_gate(cat.provider).is_ok());
        let settings = flags(cat);
        let profile = resolve(cat, &settings).unwrap();
        assert_eq!(profile.models.len(), 1 + cat.frontier.len());
        for k in settings.keys() {
            if k == "DAYDREAM_GEMINI_PROFESSIONAL" && cat.provider != "gemini-api" {
                continue;
            }
            let mut removed = settings.clone();
            removed.remove(k);
            removed.insert("OPENAI_API_KEY".into(), fake_key());
            assert!(resolve(cat, &removed).is_err());
        }
        for (k, value) in [
            ("KEY", "sess-"),
            ("KEY", "sk-ant-oat"),
            ("KEY", "sk-ant-admin"),
            ("KEY", "ya29."),
            ("KEY", "eyJtest."),
            ("KEYREFS", "primary"),
            ("MODELS", "bad/path"),
        ] {
            let mut cfg = settings.clone();
            cfg.insert(
                format!("{}_{k}", cat.prefix),
                format!("{value}{}", fake_key()),
            );
            assert!(resolve(cat, &cfg).is_err());
        }
        let mut core = settings;
        core.insert("AC_EDITION".into(), "core".into());
        assert!(resolve(cat, &core).is_err());
    }
    assert!(!supported("codex"));
    assert_eq!(
        generate("openai-api", "sample", PROMPT, None, &AtomicBool::new(true)).unwrap_err(),
        "CANCELLED"
    );
}
#[test]
fn advice_payload_contains_only_the_typed_question_and_fixed_contract() {
    for &cat in CATALOGS {
        let p = resolve(cat, &flags(cat)).unwrap();
        let request =
            Request::for_task(&p, "sample", "Which algorithm?", Some(900), Task::advice()).unwrap();
        let preview = request.preview();
        assert!(preview.contains("Which algorithm?"));
        assert!(preview.contains(ADVICE));
        assert!(!preview.contains(p.key()));
        assert!(!preview.contains("Project files"));
        assert!(request.task.result(r#"{"files":[]}"#, &p).is_err());
        assert_eq!(
            request
                .task
                .result(r#"{"summary":"Approach B"}"#, &p)
                .unwrap(),
            "Approach B"
        );
    }
}
#[test]
fn cost_plan_caps_all_direct_request_bodies() {
    for &cat in CATALOGS {
        let p = resolve(cat, &flags(cat)).unwrap();
        let request = Request::limited(&p, "sample", PROMPT, Some(900)).unwrap();
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        let value = match cat.provider {
            "gemini-api" => &body["generationConfig"]["maxOutputTokens"],
            "anthropic-api" => &body["max_tokens"],
            _ => &body["max_output_tokens"],
        };
        assert_eq!(*value, 900);
        assert!(Request::limited(&p, "sample", PROMPT, Some(100)).is_err());
    }
}
#[test]
fn https_is_fixed_and_preview_has_no_headers_or_keys() {
    let agent = agent();
    let config = agent.config();
    assert!(config.https_only());
    assert!(config.proxy().is_none());
    assert_eq!(config.max_redirects(), 0);
    assert_eq!(config.max_idle_connections(), 0);
    for &cat in CATALOGS {
        let p = resolve(cat, &flags(cat)).unwrap();
        let request = Request::build(&p, "sample", PROMPT).unwrap();
        let shown = request.preview();
        assert!(shown.starts_with(&format!("POST {}", cat.url)));
        assert!(!shown.contains(&fake_key()));
        assert!(!shown.contains("Authorization"));
        assert!(header(&p).unwrap().1.is_sensitive());
        let body: Value = serde_json::from_slice(&request.body).unwrap();
        assert!(body.get("tools").is_none());
        match cat.provider {
            "gemini-api" => {
                assert!(request.url.ends_with("/sample:generateContent"));
                assert_eq!(body["contents"][0]["parts"][0]["text"], PROMPT);
            }
            "anthropic-api" => assert_eq!(body["messages"][0]["content"], PROMPT),
            _ => assert_eq!(body["store"], false),
        }
    }
    assert!(status(302).is_err());
    assert_eq!(status(401).unwrap_err(), "DIRECT_AUTH_REJECTED");
    assert_eq!(status(429).unwrap_err(), "DIRECT_LIMIT");
    let mut data = Body {
        data: b"private",
        stop: &AtomicBool::new(true),
    };
    assert!(data.read(&mut [0; 32]).is_err());
}
#[test]
fn rejects_unsafe_context_and_out_of_scope_edits() {
    let cat = CATALOGS[0];
    let p = resolve(cat, &flags(cat)).unwrap();
    assert!(Request::build(&p, "other", PROMPT).is_err());
    for text in [
        PROMPT.replace("app.rs", "../app.rs"),
        PROMPT.replace("app.rs", ".env"),
        PROMPT.replace("plan", "test"),
        PROMPT.replace("test.", &fake_key()),
        PROMPT.replace("test.", "password=abcdef123456"),
        "x".repeat(300000),
    ] {
        assert!(Request::build(&p, "sample", &text).is_err())
    }
    let req = Request::build(&p, "sample", &PROMPT.replace("plan", "code")).unwrap();
    let file = json!({"path":"app.rs","content":"fn new() {}"});
    let ok = json!({"files":[file]});
    assert!(req.task.result(&ok.to_string(), &p).is_ok());
    for bad in [
        json!({"files":[]}),
        json!({"files":[file,file]}),
        json!({"files":[file],"apply":true}),
        json!({"files":[{"path":"other","content":""}]}),
    ] {
        assert!(req.task.result(&bad.to_string(), &p).is_err())
    }
}
#[test]
fn completed_text_only_with_reported_usage() {
    for &cat in CATALOGS {
        let p = resolve(cat, &flags(cat)).unwrap();
        let request = Request::build(&p, "sample", PROMPT).unwrap();
        let answer = json!({"summary":"계획 작성"}).to_string();
        let response = match cat.provider {
            "gemini-api" => {
                json!({"modelVersion":"sample-001","candidates":[{"finishReason":"STOP","content":{"role":"model","parts":[{"thought":true,"text":"private"},{"text":answer}]}}],
                "usageMetadata":{"promptTokenCount":25,"candidatesTokenCount":5,"thoughtsTokenCount":2}})
            }
            "anthropic-api" => {
                json!({"model":"sample-20251215","role":"assistant","type":"message","stop_reason":"end_turn",
                "content":[{"type":"redacted_thinking"},{"type":"text","text":answer}],"usage":{"input_tokens":20,"cache_read_input_tokens":5,"output_tokens":7}})
            }
            _ => {
                json!({"status":"completed","model":"sample-2025-12-15","output":[{"type":"reasoning"},{"role":"assistant","type":"message","status":"completed",
                "content":[{"type":"output_text","text":answer}]}],"usage":{"input_tokens":25,"output_tokens":7}})
            }
        };
        let decode = |v| reply::decode(&p, &request.task, "sample", v);
        assert_eq!(decode(response.clone()), Ok(("계획 작성".into(), 25, 7)));
        let mut bad = response.clone();
        bad["model"] = json!("other");
        bad["modelVersion"] = json!("other");
        assert_eq!(decode(bad).unwrap_err(), "DIRECT_MODEL_MISMATCH");
        let mut bad = response.clone();
        bad["usage"] = Value::Null;
        bad["usageMetadata"] = Value::Null;
        assert_eq!(decode(bad).unwrap_err(), "DIRECT_USAGE_INVALID");
        let mut bad = response;
        match cat.provider {
            "gemini-api" => bad["candidates"][0]["content"]["parts"][1]["functionCall"] = json!({}),
            "anthropic-api" => bad["content"][1]["type"] = json!("tool_use"),
            _ => bad["output"][0]["type"] = json!("function_call"),
        }
        assert!(decode(bad).is_err())
    }
}
#[test]
fn review_is_bound_to_file_contents_and_cannot_approve_changes() {
    let cat = CATALOGS[1];
    let p = resolve(cat, &flags(cat)).unwrap();
    let req = Request::build(&p, "sample", &PROMPT.replace("plan", "review")).unwrap();
    let data: Value = serde_json::from_slice(&req.body).unwrap();
    let hash = &data["output_config"]["format"]["schema"]["properties"]["targetHash"]["enum"][0];
    let mut reply = json!({"targetHash":hash,"summary":"독립적인 검토 결과","scope":["app.rs"],"verdict":"unverified","findings":[]});
    assert!(req.task.result(&reply.to_string(), &p).is_ok());
    reply["verdict"] = json!("blocked");
    assert!(req.task.result(&reply.to_string(), &p).is_err());
    reply["verdict"] = json!("approved");
    reply["targetHash"] = json!("stale");
    assert!(req.task.result(&reply.to_string(), &p).is_err());
}
