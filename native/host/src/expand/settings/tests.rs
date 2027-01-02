use super::*;

fn graph() -> Flow {
    serde_json::from_value(json!({"schema":1,"name":"web","nodes":[
        {"id":"task","kind":"Agent","config":{"provider":"ollama","role":"code","model":"local","modelMode":"inherit",
            "memoryIds":["two"],"hooks":["direct"],"skills":["write"],"context":"Task","outputTokens":1024,"groupId":"","groupAttempts":0}},
        {"id":"z","kind":"Settings","config":{"settingsLayer":"project","skills":["lint"],"memoryIds":["one"],"modelDefault":"ollama=base","hooks":["mandatory"],"context":"Project"}},
        {"id":"a","kind":"Settings","config":{"settingsLayer":"recipe","skills":["read"],"memoryIds":["one"],"modelDefault":"ollama=stage","hooks":["optional"],"optionalHooks":true,"context":"Recipe"}},
        {"id":"b","kind":"Settings","config":{"skills":["lint"],"modelDefault":"ollama=local","context":"Link"}}
    ],"edges":[{"from":"b.settings","to":"task.settings"},{"from":"a.settings","to":"task.settings"},{"from":"z.settings","to":"task.settings"}]})).unwrap()
}

#[test]
fn web_inheritance_and_mandatory_hooks() {
    let mut g = graph();
    for s in &g.nodes[1..] {
        validate_setting(s).unwrap();
    }
    validate_agent(&g, 0).unwrap();
    assert_eq!(crate::inference::output_tokens(&g.nodes[0]), 1024);
    assert_eq!(
        effective_settings(&g, 0).unwrap(),
        json!({
        "skills":["lint","read","write"],"contexts":[],"memoryIds":["one","two"],
        "context":"Project\nRecipe\nLink\nTask","hooks":["mandatory","optional","direct"]})
    );
    g.nodes[0].config["inheritance"] = json!("empty");
    g.nodes[0].config["skillsMode"] = json!("replace");
    g.nodes[0].config["memoryIdsMode"] = json!("inherit");
    g.nodes[0].config["contextMode"] = json!("default");
    assert_eq!(
        effective_settings(&g, 0).unwrap(),
        json!({
        "skills":["write"],"contexts":[],"memoryIds":["one","two"],
        "context":"","hooks":["mandatory","direct"]})
    );
    g.nodes[0].config["hooksMode"] = json!("empty");
    assert_eq!(
        effective_settings(&g, 0).unwrap()["hooks"],
        json!(["mandatory"])
    );
    g.nodes[0].config["model"] = json!("stale");
    assert_eq!(validate_agent(&g, 0).unwrap_err(), "SETTING_MODEL_CHANGED");
}

#[test]
fn web_role_limits_fail_closed() {
    for (key, value) in [
        ("groupAttempts", json!(4)),
        ("required", json!(false)),
        ("research", json!(true)),
        ("localSteps", json!(1)),
        ("localCheck", json!(false)),
        ("localDetail", json!(true)),
        ("outputTokens", json!(256.5)),
        ("effort", json!("high")),
        ("contextMode", json!("off")),
    ] {
        let mut g = graph();
        g.nodes[0].config[key] = value;
        assert!(validate_agent(&g, 0).is_err(), "{key}");
    }
    let mut g = graph();
    g.nodes[0].config = json!({"provider":"codex","model":"code","role":"code","effort":"high"});
    validate_agent(&g, 0).unwrap();
    g.nodes[0].config["effort"] = json!("max");
    assert_eq!(validate_agent(&g, 0).unwrap_err(), "UNSUPPORTED_EFFORT");
}

#[test]
fn pinned_settings_match_exact_config_without_automatic_wire_metadata() {
    let mut g = graph();
    let id = "12345678-1234-1234-1234-123456789abc";
    let digest = format!(
        "{:x}",
        Sha256::digest(br#"{"context":"Hello","settingsLayer":"project"}"#)
    );
    let row = json!({"id":id,"version":7,"digest":digest,"config":{"context":"Hello","settingsLayer":"project"}});
    let records = vec![(format!("{id}/7"), row.to_string())];
    let n = &mut g.nodes[1];
    n.config = json!({"context":"Hello","settingsLayer":"project","settingPin":{"id":id,"version":7,"digest":digest},"autoDefault":"project","autoTargets":["task"]});
    validate_setting(n).unwrap();
    verify_pin(&n.config, &records).unwrap();
    assert!(verify_pin(&n.config, &[]).is_err());
    n.config["context"] = json!("tampered");
    assert_eq!(verify_pin(&n.config, &records).unwrap_err(), VERSION);
}
