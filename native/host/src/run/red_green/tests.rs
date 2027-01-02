use super::*;
use serde_json::{Value, json};
const BEFORE: &str = "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport {total} from './total.mjs'\ntest('base',()=>assert.equal(total(3,1,2),5))\n";
const APPEND: &str = "test('shipping once', () => assert.equal(total(20, 4, 5), 85))\n";
fn graph(path: &Path) -> Value {
    let wire = |from: &str, to: &str| json!({"from":from,"to":to});
    json!({
     "schema":1,"name":"red green","scope":"applicable","localOnly":true,
     "nodes":[
      {"id":"start","kind":"Input","config":{"goal":"Shipping"}},
      {"id":"folder","kind":"Workspace","config":{"dir":path,"files":["total.mjs"],"tests":["total.test.mjs"]}},
      {"id":"write","kind":"Agent","config":{"role":"code","provider":"ollama"}},
      {"id":"spec","kind":"Agent","config":{"role":"test","provider":"ollama"}},
      {"id":"check","kind":"Check","config":{"requireTest":true,"redGreen":true,"testId":"shipping once","assertion":"assert.equal(total(20, 4, 5), 85)","expected":"85"}},
      {"id":"ok","kind":"Approval","config":{}},{"id":"apply","kind":"Apply","config":{}}
     ],
     "edges":[wire("start.request","write.request"),wire("folder.workspace","write.workspace"),
       wire("start.request","spec.request"),wire("folder.workspace","spec.workspace"),
       wire("write.patch","check.patches"),wire("spec.patch","check.patches"),wire("check.final","ok.final"),wire("ok.approval","apply.approval")]
    })
}
#[test]
fn proof_is_bound_to_approved_source_and_observed_failure() {
    let mut g = graph(Path::new(r"C:\example"));
    let flow = crate::expand::expand(&g.to_string()).unwrap();
    let p = proof(&flow).unwrap().unwrap();
    let changed = format!("{BEFORE}{APPEND}");
    assert!(p.accepted("total.test.mjs", Some(BEFORE), &changed));
    for other in [
        changed.replace("85", "84"),
        changed.replace("base", "b"),
        format!("{changed}test('other',()=>true)"),
    ] {
        assert!(!p.accepted("total.test.mjs", Some(BEFORE), &other))
    }
    let tap = "TAP version 13\nok 1 - base\nnot ok 2 - shipping once\n  code: 'ERR_ASSERTION'\n  expected: 85\n  operator: 'strictEqual'\n1..2\n";
    assert!(p.evidence(tap, true).is_ok());
    for changed in [
        tap.replace("85", "84"),
        tap.replace("ERR_ASSERTION", "OTHER"),
        tap.replace("shipping once", "other"),
        tap.replace("not ok", "ok"),
    ] {
        assert!(p.evidence(&changed, true).is_err())
    }
    for (k, v) in [
        ("proofRows", json!("not supported")),
        ("expected", json!("86")),
        ("requireTest", json!(false)),
        ("mode", json!("compete")),
    ] {
        g["nodes"][4]["config"][k] = v;
        assert!(crate::expand::expand(&g.to_string()).is_err(), "{k}");
        g = graph(Path::new(r"C:\example"))
    }
}
#[test]
#[ignore = "Explicit external Node checker and previously built Windows job helper required"]
fn explicit_node_fixture() {
    run_js(false, "node");
    run_js(true, "node");
}
#[test]
#[ignore = "Explicit DAYDREAM_VITEST module and Windows job helper required"]
fn explicit_vitest_fixture() {
    run_js(false, "vitest");
}
fn run_js(compete: bool, runner: &str) {
    let (before, append) = if runner == "vitest" {
        (
            "import {total} from './total.mjs'\ntest('base',()=>expect(total(3,1,2)).toBe(5))\n",
            "test(\"shipping once\", () => expect(total(20, 4, 5), \"DAYDREAM_EQUALITY_FAILED\").toBe(85))\n",
        )
    } else {
        (BEFORE, APPEND)
    };
    let root = Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap();
    let tmp = std::env::temp_dir().join(format!("dd-red-green-{}", nonce().unwrap()));
    fs::create_dir(&tmp).unwrap();
    let _cleanup = Directories(vec![tmp.clone()]);
    let project = tmp.join("demo");
    fs::create_dir(&project).unwrap();
    let src = "export const total=(p,q,s)=>(p+s)*q\n";
    fs::write(project.join("total.mjs"), src).unwrap();
    fs::write(project.join("total.test.mjs"), before).unwrap();
    let mut doc = graph(&project);
    doc["nodes"][4]["config"]["proofRunner"] = runner.into();
    if compete {
        let c = &mut doc["nodes"][4]["config"];
        c["mode"] = "compete".into();
        c["join"] = "first_succeeded".into();
        for (index, other) in [(2, "other_code"), (3, "other_test")] {
            let mut node = doc["nodes"][index].clone();
            node["id"] = other.into();
            node["config"]["groupId"] = "other".into();
            doc["nodes"][index]["config"]["groupId"] = "blue".into();
            doc["nodes"].as_array_mut().unwrap().push(node);
            doc["edges"].as_array_mut().unwrap().extend([
                json!({"from":"start.request","to":format!("{other}.request")}),
                json!({"from":"folder.workspace","to":format!("{other}.workspace")}),
                json!({"from":format!("{other}.patch"),"to":"check.patches"}),
            ]);
        }
    }
    let flow = crate::expand::expand(&doc.to_string()).unwrap();
    let mut r = Run::create(tmp.join("run"), flow, String::new()).unwrap();
    for (id, path, body) in [
        (
            "write",
            "total.mjs",
            "export const total=(p,q,s)=>p*q+s\n".to_string(),
        ),
        ("spec", "total.test.mjs", format!("{before}{append}")),
    ] {
        let attempt = r.attempt(id).unwrap().to_owned();
        r.call(root, "edit", &[id, path, &body, &attempt]).unwrap();
        r.call(root, "complete", &[id, "done", &attempt]).unwrap();
    }
    let a = r.attempt("check").unwrap().to_owned();
    assert!(r.call(root, "complete", &["check", "passed", &a]).is_err());
    assert!(r.call(root, "check", &["check", "python", &a]).is_err());
    if compete {
        r.call(root, "check", &["check", runner, "blue", &a])
            .unwrap();
        let started = Instant::now();
        while r.count() > 0 && started.elapsed().as_secs() < 20 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            r.tick(root).unwrap();
        }
        let data = r.call(root, "candidate", &["blue"]).unwrap();
        r.call(root, "choose", &["blue", data.lines().next().unwrap()])
            .unwrap();
        assert_eq!(r.step_state("check").unwrap(), "ready");
    }
    let a = r.attempt("check").unwrap().to_owned();
    r.call(root, "check", &["check", runner, &a]).unwrap();
    let started = Instant::now();
    while r.count() > 0 && started.elapsed().as_secs() < 20 {
        std::thread::sleep(std::time::Duration::from_millis(50));
        r.tick(root).unwrap()
    }
    let log = &r.record.steps[r.flow().idx("check").unwrap()].log;
    assert_eq!(r.state(), "review", "{log}");
    assert!(log.contains("red passed") && log.contains("regression passed"));
    assert_eq!(fs::read_to_string(project.join("total.mjs")).unwrap(), src);
}

fn python_flow(project: &Path, runner: &str) -> Value {
    let mut g = graph(project);
    let w = &mut g["nodes"][1]["config"];
    w["files"] = json!(["total.py"]);
    w["tests"] = json!(["test_base.py"]);
    w["create"] = json!(["test_more.py"]);
    g["nodes"][4]["config"] = json!({"requireTest":true,"redGreen":true,"proofRunner":runner,
        "proofRows":"test_base.py | test_case1 | assert.equal(total(20,4,5),85) | 85\ntest_more.py | test_case2 | assert.equal(total(4,2,5),13) | 13 | total.py\ntest_more.py | test_case3 | assert.equal(total(2,3,5),11) | 11 | total.py"});
    g
}
#[test]
fn rows_require_explicit_sources_and_exact_blocks() {
    let g = python_flow(Path::new(r"C:\example"), "pytest");
    let flow = crate::expand::expand(&g.to_string()).unwrap();
    let p = proof(&flow).unwrap().unwrap();
    let text = p
        .block("test_more.py", &p.by_file()["test_more.py"])
        .unwrap();
    assert!(text.starts_with("from total import total\n\n"));
    assert!(p.accepted("test_more.py", None, &text));
    assert!(!p.accepted("test_more.py", Some(""), &text));
    assert!(!p.accepted("test_more.py", None, &text.replace("13", "14")));
    for (a, b) in [
        ("total.py", "other.py"),
        ("test_case3", "test_case2"),
        ("total(4,2,5)", "total(4,run(),5)"),
        ("test_more.py", "../test_more.py"),
    ] {
        let mut invalid = g.clone();
        let row = &mut invalid["nodes"][4]["config"]["proofRows"];
        *row = json!(row.as_str().unwrap().replace(a, b));
        assert!(crate::expand::expand(&invalid.to_string()).is_err());
    }
}
#[test]
fn vitest_proof_requires_the_declared_equality_and_case() {
    let mut g = graph(Path::new(r"C:\example"));
    g["nodes"][4]["config"]["proofRunner"] = json!("vitest");
    let flow = crate::expand::expand(&g.to_string()).unwrap();
    let p = proof(&flow).unwrap().unwrap();
    let evidence=json!({"numTotalTests":1,"numFailedTests":1,"numPassedTests":0,"testResults":[{"name":"total.test.mjs","assertionResults":[
        {"fullName":"shipping once","status":"failed","failureMessages":["AssertionError: DAYDREAM_EQUALITY_FAILED"]}]}]}).to_string();
    assert!(p.evidence(&evidence, true).is_ok());
    assert!(p.evidence(&evidence, false).is_err());
    assert!(
        p.evidence(
            &evidence.replace("DAYDREAM_EQUALITY_FAILED", "unexpected"),
            true
        )
        .is_err()
    );
    assert!(
        p.evidence(&evidence.replace("shipping once", "unexpected"), true)
            .is_err()
    );
}
#[test]
#[ignore = "Explicit local Python unittest + pytest and Windows job helper required"]
fn python_proof_with_new_file() {
    for runner in ["python", "pytest"] {
        let root = Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .unwrap()
            .parent()
            .unwrap();
        let tmp = std::env::temp_dir().join(format!("dd-python-proof-{}", nonce().unwrap()));
        fs::create_dir(&tmp).unwrap();
        let _cleanup = Directories(vec![tmp.clone()]);
        let project = tmp.join("demo");
        fs::create_dir(&project).unwrap();
        let src = "def total(p,q,s):\n    return (p+s)*q\n";
        let tests = "from total import total\nimport unittest\nclass Base(unittest.TestCase):\n    def test_original(self):\n        self.assertEqual(total(3,1,2),5)\n";
        fs::write(project.join("total.py"), src).unwrap();
        fs::write(project.join("test_base.py"), tests).unwrap();
        let flow = crate::expand::expand(&python_flow(&project, runner).to_string()).unwrap();
        let p = proof(&flow).unwrap().unwrap();
        let mut r = Run::create(tmp.join("run"), flow, String::new()).unwrap();
        let test_task = r.task(r.flow().idx("spec").unwrap()).unwrap();
        let writer = r.attempt("write").unwrap().to_owned();
        r.call(
            root,
            "edit",
            &[
                "write",
                "total.py",
                "def total(p,q,s):\n    return p*q+s\n",
                &writer,
            ],
        )
        .unwrap();
        r.call(root, "complete", &["write", "done", &writer])
            .unwrap();
        let attempt = r.attempt("spec").unwrap().to_owned();
        for (path, items) in p.by_file() {
            let block = p.block(path, &items).unwrap();
            assert!(test_task.contains(&block));
            let before = if path == "test_base.py" { tests } else { "" };
            r.call(
                root,
                "edit",
                &["spec", path, &format!("{before}\n{block}\n"), &attempt],
            )
            .unwrap();
        }
        r.call(root, "complete", &["spec", "done", &attempt])
            .unwrap();
        let a = r.attempt("check").unwrap().to_owned();
        r.call(root, "check", &["check", runner, &a]).unwrap();
        let started = Instant::now();
        while r.count() > 0 && started.elapsed().as_secs() < 60 {
            std::thread::sleep(std::time::Duration::from_millis(50));
            r.tick(root).unwrap()
        }
        let log = &r.record.steps[r.flow().idx("check").unwrap()].log;
        assert_eq!(r.state(), "review", "{runner} {log}");
        assert!(log.contains("test_case3") && log.contains("regression passed"));
        assert_eq!(fs::read_to_string(project.join("total.py")).unwrap(), src);
        assert!(!project.join("test_more.py").exists());
    }
}
