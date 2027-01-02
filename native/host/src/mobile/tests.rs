use super::*;
const BASE: &str = "https://phone.example.test";
const READ: &str = "/api/mobile/state";
const RUN: &str = "run-a";
const REQ: &str = "bc2f53c0d9ab45bd";
fn req(cookie: &str, path: &str, data: Value) -> Request {
    let headers = [
        ("host", "phone.example.test"),
        ("x-forwarded-proto", "https"),
        ("content-type", "application/json"),
        ("origin", BASE),
        ("cookie", cookie),
        ("x-daydream-mobile", SHELL),
        ("sec-fetch-site", "same-origin"),
    ]
    .into_iter()
    .map(|(k, v)| (k.to_string(), v.to_string()))
    .collect();
    let (method, body) = if data.is_null() {
        ("GET", vec![])
    } else {
        ("POST", data.to_string().into_bytes())
    };
    Request {
        method: method.into(),
        target: path.into(),
        headers,
        body,
    }
}
#[test]
fn automatic_pc_checks_block_phone_apply_even_with_full_grant() {
    let (mut service, cookie) = paired("full");
    let mut data = context(&mut service, &cookie);
    let restricted = |op: &str, args: &[&str]| {
        if op == "status" {
            return Ok(status("review").replace("proceed?\n", "proceed?\t0\tpc-approval\n"));
        }
        engine(op, args)
    };
    let view = read(&service.handle(req(&cookie, "/api/mobile/diff", data.clone()), restricted));
    assert_eq!(view["canApply"], false);
    assert_eq!(view["pcApproval"], true);
    data["request"] = json!(REQ);
    data["ticket"] = view["ticket"].clone();
    data["digest"] = view["digest"].clone();
    assert_eq!(
        service
            .handle(req(&cookie, "/api/mobile/apply", data), restricted)
            .status,
        403
    )
}

#[test]
fn control_requires_pc_eligibility_and_an_unused_epoch() {
    let (mut mobile, cookie) = paired("full");
    let mut input = context(&mut mobile, &cookie);
    input["request"] = json!(REQ);
    let post = |body: Value| req(&cookie, "/api/mobile/start", body);
    assert_eq!(mobile.handle(post(input.clone()), no_call).status, 403);
    mobile.devices[0].grants[0].controllable = true;
    let mut writes = 0;
    let mut run = |op: &str, args: &[&str]| {
        assert_eq!(args, [RUN]);
        match op {
            "status" => Ok(status("ready")),
            "start-local" => {
                writes += 1;
                Ok("OK".into())
            }
            _ => panic!("unexpected command"),
        }
    };
    input["request"] = json!("0123456789abcdef");
    assert_eq!(mobile.handle(post(input.clone()), &mut run).status, 200);
    assert_eq!(mobile.handle(post(input), no_call).status, 409);
    assert_eq!(writes, 1)
}
#[test]
fn restaging_never_inherits_apply_rights() {
    let (mut mobile, cookie) = paired("full");
    mobile.devices[0].grants[0].controllable = true;
    let mut data = context(&mut mobile, &cookie);
    data["request"] = json!(REQ);
    let result = mobile.handle(
        req(&cookie, "/api/mobile/restage", data.clone()),
        |op, _| match op {
            "status" => Ok(status("cancelled")),
            "restage" => Ok("next-run".into()),
            _ => panic!("unexpected"),
        },
    );
    assert_eq!(result.status, 200);
    let next = read(&mobile.handle(req(&cookie, READ, Value::Null), |op, args| {
        assert_eq!(op, "status");
        assert_eq!(args, ["next-run"]);
        Ok(status("ready"))
    }));
    assert_eq!(next["scope"], "control");
    assert_eq!(next["canStart"], true);
    data["run"] = next["run"].clone();
    data["epoch"] = next["epoch"].clone();
    assert_eq!(
        mobile
            .handle(req(&cookie, "/api/mobile/apply", data), no_call)
            .status,
        403
    )
}
#[test]
fn bot_grant_is_independent_scoped_and_single_use() {
    let (mut service, cookie) = paired("view");
    service.pc("unshare", &[]).unwrap();
    service
        .manage(
            None,
            access::BotGrant::new("demo", "bind".into(), "run").unwrap(),
        )
        .unwrap();
    let mut calls = 0;
    let mut bot = |op: &str, args: &[&str]| {
        assert_eq!(op, "bot-access");
        assert_eq!(&args[..2], ["demo", "bind"]);
        match args[2] {
            "state" => Ok(json!({"name":"demo","state":"ready"}).to_string()),
            "run" => {
                calls += 1;
                Ok("private-run".into())
            }
            _ => panic!("unexpected"),
        }
    };
    let state = read(&service.handle(req(&cookie, READ, Value::Null), &mut bot));
    assert_eq!(state["state"], "paired");
    assert_eq!(state["bot"]["scope"], "run");
    let post = |op: &str| {
        req(
            &cookie,
            "/api/mobile/bot",
            json!({"op":op,"epoch":state["bot"]["epoch"]}),
        )
    };
    assert_eq!(service.handle(post("resume"), no_call).status, 403);
    assert_eq!(service.handle(post("memory"), no_call).status, 403);
    let result = service.handle(post("run"), &mut bot);
    assert_eq!(read(&result), json!({"done":true}));
    assert_eq!(service.handle(post("run"), no_call).status, 409);
    assert_eq!(calls, 1);
    let state = read(&service.handle(req(&cookie, READ, Value::Null), |_, _| {
        Err("BOT_CHANGED".into())
    }));
    assert!(state.get("bot").is_none());
}
fn no_call(_: &str, _: &[&str]) -> Result<String, String> {
    panic!("unexpected access to engine")
}
fn read(r: &Response) -> Value {
    serde_json::from_slice(&r.body).unwrap()
}
fn claim() -> (Mobile, String, String) {
    let mut service = Mobile::default();
    service.pc("enable", &[BASE]).unwrap();
    let output = service.pc("pair", &[]).unwrap();
    let token = output
        .lines()
        .next()
        .unwrap()
        .split_once("#pair=")
        .unwrap()
        .1;
    let claim = || req("", "/api/mobile/claim", json!({"token":token}));
    let r = service.handle(claim(), no_call);
    assert_eq!(r.status, 200);
    assert_eq!(service.handle(claim(), no_call).status, 403);
    let cookie = &r.headers.iter().find(|(k, _)| k == "Set-Cookie").unwrap().1;
    assert!(cookie.contains("Secure; HttpOnly; SameSite=Strict"));
    assert!(!cookie.contains(token));
    (
        service,
        cookie.split(';').next().unwrap().into(),
        read(&r)["code"].as_str().unwrap().into(),
    )
}
fn paired(scope: &str) -> (Mobile, String) {
    let (mut service, cookie, code) = claim();
    assert_eq!(code.len(), 6);
    assert_eq!(
        read(&service.handle(req(&cookie, READ, Value::Null), no_call))["state"],
        "pending"
    );
    assert!(service.pc("share", &[RUN, scope]).is_err());
    service.pc("confirm", &[&code]).unwrap();
    assert_eq!(
        read(&service.handle(req(&cookie, READ, Value::Null), no_call))["state"],
        "paired"
    );
    service.pc("share", &[RUN, scope]).unwrap();
    (service, cookie)
}
fn status(phase: &str) -> String {
    format!(
        "{phase}\t{}\tproceed?\ncode-a\t{phase}\tollama\tDeveloper\tcode\t0\t0\t\tattempt-a\tgemma\t80\t24\tjob",
        "a".repeat(64)
    )
}
fn engine(op: &str, args: &[&str]) -> Result<String, String> {
    assert_eq!(args[0], RUN);
    match op {
        "status" => Ok(status("review")),
        "diff" => Ok(format!("{}\n+hello", "a".repeat(64))),
        _ => panic!("forbidden call"),
    }
}
#[test]
fn workflow_requires_pinned_version_single_use_and_no_apply_on_child() {
    let (mut svc, cookie) = paired("workflow");
    let version = "f".repeat(64);
    let mut data = context(&mut svc, &cookie);
    data["request"] = json!(REQ);
    data["digest"] = json!(version);
    let post = |body: Value| req(&cookie, "/api/mobile/new", body);
    assert_eq!(svc.handle(post(data.clone()), no_call).status, 403);
    let g = &mut svc.devices[0].grants[0];
    g.controllable = true;
    g.version = version.clone();
    let mut stale = data.clone();
    stale["digest"] = json!("0".repeat(64));
    stale["request"] = json!("ffffffffffffffff");
    assert_eq!(svc.handle(post(stale), engine).status, 409);
    let reply = svc.handle(post(data.clone()), |op, args| {
        if op == "status" {
            return engine(op, args);
        }
        assert_eq!(op, "mobile-new");
        assert_eq!(args, [RUN, version.as_str()]);
        Ok("child".into())
    });
    assert_eq!(read(&reply)["child"], "child");
    assert_eq!(svc.handle(post(data), no_call).status, 409);
    assert_eq!(svc.devices[0].grants.len(), 2);
    let mut get = req(&cookie, READ, Value::Null);
    get.headers.insert("x-daydream-run".into(), "child".into());
    let child = read(&svc.handle(get, |op, args| {
        assert_eq!((op, args), ("status", ["child"].as_slice()));
        Ok(status("ready").replace("proceed?\n", "proceed?\ttokens=5,7\n"))
    }));
    assert_eq!(child["scope"], "control");
    assert_eq!(child["tokens"], json!([5, 7]));
    assert_eq!(child["canStart"], true);
    assert_eq!(child["canCreate"], false);
    assert!(
        child["receipts"]
            .as_array()
            .unwrap()
            .contains(&json!([REQ, true]))
    );
    for action in ["apply", "undo", "reject", "new", "branch"] {
        assert_eq!(
            svc.handle(
                req(
                    &cookie,
                    &format!("/api/mobile/{action}"),
                    json!({"run":"child","epoch":child["epoch"],"request":REQ})
                ),
                no_call
            )
            .status,
            403
        );
    }
}
#[test]
fn role_plan_and_branch_are_bound_to_same_approved_version() {
    let (mut svc, cookie) = paired("workflow");
    let g = &mut svc.devices[0].grants[0];
    g.controllable = true;
    let version = "b".repeat(64);
    g.version = version.clone();
    let seal = "c".repeat(64);
    let mut data = context(&mut svc, &cookie);
    data["node"] = json!("code-a");
    data["digest"] = json!(version);
    let response = svc.handle(
        req(&cookie, "/api/mobile/branch-plan", data.clone()),
        |op, args| {
            assert_eq!(op, "mobile-plan");
            assert_eq!(args, [RUN, version.as_str(), "code-a"]);
            Ok(json!({"seal":seal,"rerun":["code-a"],"reuse":[]}).to_string())
        },
    );
    assert_eq!(read(&response)["rerun"], json!(["code-a"]));
    data["request"] = json!(REQ);
    data["ticket"] = read(&response)["seal"].clone();
    let result = svc.handle(req(&cookie, "/api/mobile/branch", data), |op, args| {
        if op == "status" {
            return engine(op, args);
        }
        assert_eq!(op, "mobile-branch");
        assert_eq!(args, [RUN, version.as_str(), "code-a", seal.as_str()]);
        Ok("branch".into())
    });
    assert_eq!(read(&result)["child"], "branch");
}
#[test]
fn reject_and_withdraw_need_specific_grant_and_snapshot() {
    for scope in ["view", "review", "approve", "full", "control", "workflow"] {
        let (mut m, cookie) = paired(scope);
        let data = context(&mut m, &cookie);
        for op in ["reject", "withdraw", "annotate"] {
            assert_eq!(
                m.handle(
                    req(&cookie, &format!("/api/mobile/{op}"), data.clone()),
                    no_call
                )
                .status,
                403
            );
        }
    }
    let (mut m, cookie) = paired("decide");
    let mut data = context(&mut m, &cookie);
    let view = read(&m.handle(req(&cookie, "/api/mobile/diff", data.clone()), engine));
    assert_eq!(view["canDecide"], true);
    assert_eq!(view["canApply"], false);
    assert_eq!(
        m.handle(req(&cookie, "/api/mobile/apply", data.clone()), no_call)
            .status,
        403
    );
    data["request"] = json!(REQ);
    data["ticket"] = view["ticket"].clone();
    data["digest"] = view["digest"].clone();
    let next = "b".repeat(64);
    let result = m.handle(
        req(&cookie, "/api/mobile/reject", data.clone()),
        |op, args| {
            if op == "status" {
                return engine(op, args);
            }
            assert_eq!(op, "reject");
            assert_eq!(args, [RUN, "a".repeat(64).as_str()]);
            Ok(json!({"digest":next}).to_string())
        },
    );
    assert_eq!(result.status, 200);
    data["request"] = json!("fedcba9876543210");
    let post = |body| req(&cookie, "/api/mobile/withdraw", body);
    assert_eq!(
        m.handle(post(data.clone()), |op, _| {
            assert_eq!(op, "status");
            Ok(status("reject_pending"))
        })
        .status,
        409
    );
    data["request"] = json!("0123456789abcde0");
    assert_eq!(
        m.handle(post(data), |op, args| {
            if op == "status" {
                return Ok(status("reject_pending").replace(&"a".repeat(64), &next));
            }
            assert_eq!(op, "withdraw");
            assert_eq!(args, [RUN, next.as_str()]);
            Ok("OK".into())
        })
        .status,
        200
    )
}
#[test]
fn shared_bot_question_and_retraction_are_bound_to_device_and_receipt() {
    let (mut m, cookie) = paired("view");
    m.pc("unshare", &[]).unwrap();
    m.manage(
        None,
        access::BotGrant::new("reader", "v".into(), "manage").unwrap(),
    )
    .unwrap();
    let item = "a".repeat(32);
    let bot = |op: &str, args: &[&str]| {
        assert_eq!(op, "bot-access");
        assert_eq!(&args[..2], ["reader", "v"]);
        match args[2] {
            "state" => Ok(
                json!({"name":"reader","inbox":{"questions":[{"id":item}],"rules":[]}}).to_string(),
            ),
            "inbox-answer" => {
                assert_eq!(&args[3..], [item.as_str(), "yes"]);
                Ok("internal-only".into())
            }
            "inbox-retract" => {
                assert_eq!(&args[3..], [item.as_str(), "internal-only"]);
                Ok("OK".into())
            }
            _ => panic!("unexpected"),
        }
    };
    let state = read(&m.handle(req(&cookie, READ, Value::Null), bot));
    let ask = json!({"op":"inbox-answer","epoch":state["bot"]["epoch"],"item":item,"answer":"yes","request":REQ});
    let post = |body| req(&cookie, "/api/mobile/bot", body);
    assert_eq!(m.handle(post(ask.clone()), bot).status, 200);
    assert_eq!(m.handle(post(ask), no_call).status, 409);
    let state = read(&m.handle(req(&cookie, READ, Value::Null), bot));
    assert!(!state.to_string().contains("internal-only"));
    assert_eq!(state["receipts"], json!([[REQ, true]]));
    assert_eq!(state["bot"]["inbox"]["retractable"], json!([item]));
    let withdraw = json!({"op":"inbox-retract","epoch":state["bot"]["epoch"],"item":item,"request":"abababababababab"});
    assert_eq!(m.handle(post(withdraw), bot).status, 200);
    let state = read(&m.handle(req(&cookie, READ, Value::Null), bot));
    assert_eq!(state["bot"]["inbox"]["retractable"], json!([]));
}
#[test]
fn periodic_attention_only_returns_a_boolean() {
    let (mut m, cookie) = paired("view");
    let path = "/api/mobile/attention";
    assert_eq!(m.handle(req("", path, Value::Null), no_call).status, 403);
    assert_eq!(
        read(&m.handle(req(&cookie, path, Value::Null), engine)),
        json!({"waiting":true})
    );
    m.pc("unshare", &[]).unwrap();
    assert_eq!(
        read(&m.handle(req(&cookie, path, Value::Null), no_call)),
        json!({"waiting":false})
    );
}
fn context(service: &mut Mobile, cookie: &str) -> Value {
    let r = service.handle(req(cookie, READ, Value::Null), engine);
    assert_eq!(r.status, 200);
    let data = read(&r);
    assert_eq!(data["run"], RUN);
    assert_eq!(data["nodes"][0]["id"], "code-a");
    assert!(!r.body.windows(8).any(|bytes| bytes == b"proceed?"));
    json!({"run":RUN,"epoch":data["epoch"]})
}
#[test]
fn trust_and_origin() {
    for bad in [
        "http://foo",
        "https://user@example.test",
        "https://example.test/private",
        "https://example.test:0",
        "https://example.test:8765",
        "https://example.test:abc",
        "https://example.test?token",
    ] {
        assert!(origin(bad).is_none());
    }
    let (mut service, cookie) = paired("view");
    for (k, v) in [
        ("origin", "https://fake.test"),
        ("host", "fake.test"),
        ("x-forwarded-proto", "http"),
        ("sec-fetch-site", "cross-site"),
        ("x-daydream-mobile", "stale"),
        ("cookie", "bad"),
    ] {
        let mut request = req(&cookie, READ, Value::Null);
        request.headers.insert(k.into(), v.into());
        assert!(service.handle(request, no_call).status >= 400);
    }
    for path in [
        "/",
        "/mobile.js",
        "/mobile.css",
        "/manifest.webmanifest",
        "/icon.svg",
        "/sw.js",
    ] {
        let r = service.handle(req("", path, Value::Null), no_call);
        assert_eq!(r.status, 200);
        assert!(!String::from_utf8_lossy(&r.body).contains("@VERSION@"));
    }
    let body = context(&mut service, &cookie);
    for path in [
        "/api/mobile/diff",
        "/api/mobile/apply",
        "/api/mobile/undo",
        "/api/mobile/answer",
        "/api/mobile/cli",
        "/api/admin/execute",
    ] {
        assert_eq!(
            service
                .handle(req(&cookie, path, body.clone()), no_call)
                .status,
            403
        )
    }
    service.pc("unshare", &[]).unwrap();
    assert_eq!(
        read(&service.handle(req(&cookie, READ, Value::Null), no_call))["state"],
        "paired"
    );
    service.pc("share", &[RUN, "full"]).unwrap();
    assert_eq!(
        service
            .handle(req(&cookie, "/api/mobile/diff", body), no_call)
            .status,
        409
    );
    service.pc("revoke", &[]).unwrap();
    assert_eq!(
        service
            .handle(req(&cookie, READ, Value::Null), no_call)
            .status,
        403
    );
    service.pc("disable", &[]).unwrap();
    assert!(!service.enabled());
}
#[test]
fn approval_and_undo_bind_current_state() {
    for (scope, phase, command) in [("approve", "review", "apply"), ("undo", "applied", "undo")] {
        let (mut service, cookie) = paired(scope);
        let mut data = context(&mut service, &cookie);
        let mut writes = 0;
        let mut run = |op: &str, args: &[&str]| {
            if op == "status" {
                return Ok(status(phase));
            }
            if op == "diff" {
                return engine(op, args);
            }
            assert_eq!(op, command);
            assert_eq!(args, [RUN, "a".repeat(64).as_str()]);
            writes += 1;
            Ok("private path".into())
        };
        let view = service.handle(req(&cookie, "/api/mobile/diff", data.clone()), &mut run);
        assert_eq!(view.status, 200);
        data["ticket"] = read(&view)["ticket"].clone();
        data["digest"] = read(&view)["digest"].clone();
        data["request"] = json!(REQ);
        let path = format!("/api/mobile/{command}");
        let r = service.handle(req(&cookie, &path, data.clone()), &mut run);
        assert_eq!(r.status, 200);
        assert_eq!(read(&r), json!({"done":true,"request":REQ}));
        assert_eq!(
            service
                .handle(req(&cookie, &path, data.clone()), no_call)
                .status,
            200
        );
        data["request"] = json!("2b45546049ce6c28");
        assert_eq!(
            service.handle(req(&cookie, &path, data), &mut run).status,
            409
        );
        assert_eq!(writes, 1);
    }
}
#[test]
fn stale_review_and_expiration() {
    let (mut service, cookie) = paired("full");
    let mut data = context(&mut service, &cookie);
    let view = service.handle(req(&cookie, "/api/mobile/diff", data.clone()), engine);
    data["ticket"] = read(&view)["ticket"].clone();
    data["request"] = json!(REQ);
    data["digest"] = json!("b".repeat(64));
    assert_eq!(
        service
            .handle(req(&cookie, "/api/mobile/apply", data), engine)
            .status,
        409
    );
    service.devices[0].expires = Instant::now();
    assert_eq!(
        service
            .handle(req(&cookie, READ, Value::Null), no_call)
            .status,
        403
    );
    let (mut service, _, code) = claim();
    service.pair.as_mut().unwrap().expires = Instant::now();
    assert!(service.pc("confirm", &[&code]).is_err());
}
#[test]
fn question_binds_local_attempt() {
    let (mut service, cookie) = paired("answer");
    let mut data = context(&mut service, &cookie);
    let question = |op: &str, _: &[&str]| {
        assert_eq!(op, "status");
        Ok(status("question"))
    };
    let r = service.handle(req(&cookie, READ, Value::Null), question);
    assert_eq!(read(&r)["question"]["text"], "proceed?");
    data["node"] = json!("code-a");
    data["attempt"] = json!("attempt-a");
    data["text"] = json!("yes");
    data["request"] = json!(REQ);
    let post = |v: Value| req(&cookie, "/api/mobile/answer", v);
    let r = service.handle(post(data.clone()), |op, args| {
        if op == "status" {
            return question(op, args);
        }
        assert_eq!(op, "answer");
        assert_eq!(args, [RUN, "code-a", "yes", "attempt-a"]);
        Ok("ok".into())
    });
    assert_eq!(r.status, 200);
    data["request"] = json!("a32e7dbcdeec2909");
    let denied = service.handle(post(data.clone()), |_, _| {
        Ok(status("question").replace("ollama", "cloud"))
    });
    assert_eq!(denied.status, 403);
    data["attempt"] = json!("stale");
    data["request"] = json!("993771c868efa18e");
    assert_eq!(service.handle(post(data), question).status, 409);
}

#[test]
fn independent_phones_select_run_revoke_and_invalidate_peer_tickets() {
    let (mut m, first) = paired("full");
    let alpha = m.devices[0].id.clone();
    let qr = m.pc("pair", &[]).unwrap();
    let token = qr.lines().next().unwrap().split_once("#pair=").unwrap().1;
    let claim = m.handle(
        req("", "/api/mobile/claim", json!({"token":token})),
        no_call,
    );
    let second = claim
        .headers
        .iter()
        .find(|(k, _)| k == "Set-Cookie")
        .unwrap()
        .1
        .split(';')
        .next()
        .unwrap()
        .to_owned();
    m.pc("confirm", &[read(&claim)["code"].as_str().unwrap()])
        .unwrap();
    let beta = m.devices[1].id.clone();
    assert_ne!(alpha, beta);
    assert!(m.pc("share", &[RUN, "full"]).is_err());
    assert!(m.pc("unshare", &[]).is_err());
    assert_eq!(
        read(&m.handle(req(&second, READ, Value::Null), no_call))["state"],
        "paired"
    );
    m.pc("share", &["run-b", "view", &alpha]).unwrap();
    m.pc("share", &[RUN, "full", &beta]).unwrap();
    let mut selected = req(&first, READ, Value::Null);
    selected
        .headers
        .insert("x-daydream-run".into(), "run-b".into());
    let event = read(&m.handle(selected, |_, args| {
        assert_eq!(args[0], "run-b");
        Ok(status("running"))
    }));
    assert_eq!(event["run"], "run-b");
    assert_eq!(event["runs"].as_array().unwrap().len(), 2);
    let second_state = read(&m.handle(req(&second, READ, Value::Null), engine));
    assert_eq!(second_state["runs"].as_array().unwrap().len(), 1);
    let one = context(&mut m, &first);
    let two = context(&mut m, &second);
    assert_eq!(
        m.handle(req(&first, "/api/mobile/diff", two.clone()), no_call)
            .status,
        409
    );
    let view = read(&m.handle(req(&first, "/api/mobile/diff", one.clone()), engine));
    let post = json!({"run":RUN,"epoch":one["epoch"],"digest":view["digest"],"ticket":view["ticket"],"request":REQ});
    assert_eq!(
        m.handle(req(&first, "/api/mobile/apply", post), |op, args| {
            if op == "apply" {
                Ok("ok".into())
            } else {
                engine(op, args)
            }
        })
        .status,
        200
    );
    assert_eq!(
        m.handle(req(&second, "/api/mobile/diff", two), no_call)
            .status,
        409
    );
    m.pc("unshare", &["run-b", &alpha]).unwrap();
    assert_eq!(m.devices[0].grants.len(), 1);
    m.pc("revoke", &[&beta]).unwrap();
    assert_eq!(
        m.handle(req(&second, READ, Value::Null), no_call).status,
        403
    );
    assert_eq!(m.handle(req(&first, READ, Value::Null), engine).status, 200);
}
