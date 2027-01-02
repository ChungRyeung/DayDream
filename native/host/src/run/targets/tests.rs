use super::*;
use serde_json::Value;
#[test]
fn existing_failures_require_the_same_diagnostic_and_consent_generation() {
    let sample = "CHECK_FAILED 1\nTAP version 13\nok 1 - fixed\nnot ok 2 - old\n  code: 'ERR_ASSERTION'\n  expected: 85\n  actual: 84\n  operator: 'strictEqual'\n1..2\n";
    let parse = |text: &str| {
        inspect(
            "node",
            &["calc.test.js".into()],
            Path::new("scratch"),
            Err(text.into()),
        )
        .unwrap()
        .0
    };
    let first = parse(sample);
    let same = parse(sample);
    let changed = parse(&sample.replace("84", "89"));
    let goal = vec![String::from("fixed")];
    baseline::compare("node", &goal, &first, &same).unwrap();
    assert_eq!(
        baseline::compare("node", &goal, &first, &changed).unwrap_err(),
        "REGRESSION"
    );
    assert_eq!(
        baseline::compare("node", &["old".into()], &first, &same).unwrap_err(),
        "TARGET_NOT_PASSED"
    );
    let mut after = same;
    after.remove("old");
    assert_eq!(
        baseline::compare("node", &goal, &first, &after).unwrap_err(),
        "MISSING_TEST"
    );
}

#[test]
fn requires_complete_runner_specific_case_evidence() {
    let examples = [
        (
            "pytest",
            "test_calc.py",
            "test_calc.py::test_sum",
            "collected 1 item\n\ntest_calc.py::test_sum PASSED\n",
        ),
        (
            "python",
            "test_calc.py",
            "test_calc.Test.test_sum",
            "test_sum (test_calc.Test.test_sum) ... ok\nRan 1 test in 0.001s\nOK\n",
        ),
        (
            "node",
            "calc.test.js",
            "sum",
            "TAP version 13\nok 1 - sum\n1..1\n",
        ),
        (
            "vitest",
            "calc.vitest.test.js",
            "calc.vitest.test.js :: sum",
            r#"{"testResults":[{"name":"calc.vitest.test.js","assertionResults":[{"fullName":"sum","status":"passed"}]}],"numTotalTests":1,"numPassedTests":1,"numFailedTests":0}"#,
        ),
        (
            "cargo",
            "src/lib.rs",
            "tests::sum",
            "running 1 test\ntest tests::sum ... ok\n\ntest result: ok. 1 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out; finished in 0.00s\n",
        ),
    ];
    for (tool, path, id, text) in examples {
        let suite = vec![path.to_string()];
        check_post_targets(tool, &suite, text, &[id.to_string()]).unwrap();
        assert_eq!(
            check_post_targets(tool, &suite, text, &[format!("{id}-missing")]).unwrap_err(),
            "TARGET_MISSING"
        );
        assert!(check_post_targets(tool, &suite, "all tests passed", &[id.to_string()]).is_err());
    }
    for body in [
        "TAP version 13\nok 1 - sum # SKIP\n1..1\n",
        "TAP version 13\nok 1 - sum\nok 2 - sum\n1..2\n",
        "TAP version 13\nok 1 - sum\n1..2\n",
        "TAP version 13\nok 1 - calc.test.js\n1..1\n",
    ] {
        assert!(
            check_post_targets(
                "node",
                &["calc.test.js".to_string()],
                body,
                &["sum".to_string()]
            )
            .is_err()
        );
    }
}

#[test]
fn receipts_are_bound_to_checker_attempt_and_not_forged_by_manual_text() {
    let tmp = std::env::temp_dir().join(format!("dd-ids-{}", nonce().unwrap()));
    struct Temp(PathBuf);
    impl Drop for Temp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    let _temp = Temp(tmp.clone());
    let path = tmp.join("project");
    fs::create_dir_all(&path).unwrap();
    fs::write(path.join("total.mjs"), "old").unwrap();
    fs::write(path.join("total.test.mjs"), "source").unwrap();
    let mut doc = json!({"schema":1,"name":"targets","scope":"applicable","localOnly":true,
        "nodes":[{"id":"start","kind":"Input","config":{"goal":"Edit","targets":["sum"]}},
        {"id":"folder","kind":"Workspace","config":{"dir":path,"files":["total.mjs"],"tests":["total.test.mjs"]}},
        {"id":"write","kind":"Agent","config":{"role":"code","provider":"ollama"}},
        {"id":"verify","kind":"Check","config":{"requireTest":true}},
        {"id":"ok","kind":"Approval","config":{}},{"id":"apply","kind":"Apply","config":{}}],
        "edges":[{"from":"start.request","to":"write.request"},{"from":"folder.workspace","to":"write.workspace"},
        {"from":"write.patch","to":"verify.patches"},{"from":"verify.final","to":"ok.final"},{"from":"ok.approval","to":"apply.approval"}]});
    let flow = crate::expand::expand(&doc.to_string()).unwrap();
    doc["nodes"][0]["config"]["targets"] = json!(["sum", "sum"]);
    assert!(crate::expand::expand(&doc.to_string()).is_err());
    let mut r = Run::create(tmp.join("run"), flow, String::new()).unwrap();
    let root = Path::new("");
    let writer = r.attempt("write").unwrap().to_owned();
    assert!(
        r.call(root, "task", &["write", &writer])
            .unwrap()
            .contains("Required test IDs: [\"sum\"]")
    );
    r.call(root, "edit", &["write", "total.mjs", "changed", &writer])
        .unwrap();
    r.call(root, "complete", &["write", "done", &writer])
        .unwrap();
    let a = r.attempt("verify").unwrap().to_owned();
    assert_eq!(
        r.call(root, "complete", &["verify", "ok 1 - sum", &a])
            .unwrap_err(),
        "EXTERNAL_CHECK_REQUIRED"
    );
    let i = r.flow().idx("verify").unwrap();
    let hash = r.workspace.preview().unwrap().0;
    r.checking = Some(hash.clone());
    assert!(
        r.collect_targets(i, Ok(("ok 1 - sum".into(), 0, 0)))
            .is_err()
    );
    let report = r.reporter("node", &hash).unwrap().unwrap();
    assert!(
        report
            .submit(
                "original",
                ["different".into()].into_iter().collect(),
                ["different".into()].into_iter().collect()
            )
            .is_err()
    );
    assert!(r.collect_targets(i, Err("TARGET_MISSING".into())).is_err());
    let missing: Value = serde_json::from_str(&r.target_report().unwrap()).unwrap();
    assert_eq!(missing["missing"], json!(["sum"]));
    assert_eq!(missing["current"], false);
    let report = r.reporter("node", &hash).unwrap().unwrap();
    let log = report
        .submit(
            "original",
            ["sum".into()].into_iter().collect(),
            ["sum".into()].into_iter().collect(),
        )
        .unwrap();
    r.collect_targets(i, Ok((log, 0, 0))).unwrap();
    r.finish(i, "checked".into()).unwrap();
    r.save().unwrap();
    drop(r);
    let mut r = Run::load(tmp.join("run")).unwrap();
    let receipt: Value = serde_json::from_str(&r.call(root, "targets", &[]).unwrap()).unwrap();
    assert_eq!(receipt["current"], true);
    assert_eq!(receipt["executed"], json!(["sum"]));
    assert!(r.record.require_targets("other").is_err());
    r.record.steps[i].attempt = "changed".into();
    assert!(r.record.require_targets(&hash).is_err());
}
