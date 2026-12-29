//! End-to-end host tests use synthetic workspaces, no network, no external tools.
use super::*;
use serde_json::{Value, json};

struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("dd-routing-{}", nonce().unwrap()));
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join("project")).unwrap();
        fs::write(root.join("project/example.txt"), "base").unwrap();
        Self(root)
    }
    fn graph(&self) -> Value {
        json!({"schema":1,"name":"v2","scope":"applicable","executionVersion":2,"localOnly":true,
        "nodes":[
          {"id":"start","kind":"Input","config":{"goal":"Edit"}},
          {"id":"folder","kind":"Workspace","config":{"dir":self.0.join("project"),"files":["example.txt"]}},
          agent("write","code"),{"id":"check","kind":"Check","config":{"requireTest":true}},
          {"id":"ok","kind":"Approval","config":{}},{"id":"apply","kind":"Apply","config":{}}
        ],
        "edges":[wire("start.request","write.request"),wire("folder.workspace","write.workspace"),
           wire("write.patch","check.patches"),wire("check.final","ok.final"),wire("ok.approval","apply.approval")]})
    }
    fn create(&self, doc: &Value) -> Run {
        let flow = crate::expand::expand(&doc.to_string()).unwrap();
        Run::create(self.0.join("run"), flow, String::new()).unwrap()
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn agent(id: &str, role: &str) -> Value {
    json!({"kind":"Agent","id":id,"config":{"role":role,"provider":"ollama"}})
}
fn wire(a: &str, b: &str) -> Value {
    json!({"from":a,"to":b})
}
fn act(r: &mut Run, op: &str, id: &str, values: &[&str]) -> Result<String> {
    let key = r.attempt(id)?.to_owned();
    let mut args = vec![id];
    args.extend_from_slice(values);
    args.push(&key);
    r.call(Path::new(""), op, &args)
}

#[test]
fn abrupt_restart_preserves_interruption_and_requires_fresh_manual_attempt() {
    let tmp = Fixture::new();
    let mut r = tmp.create(&tmp.graph());
    let old = r.attempt("write").unwrap().to_string();
    act(&mut r, "edit", "write", &["example.txt", "edited"]).unwrap();
    let i = r.flow().idx("write").unwrap();
    r.record.steps[i].state = "running".into();
    r.save().unwrap();
    drop(r);
    let dir = tmp.0.join("run");
    let recovered = Run::load(dir.clone()).unwrap();
    assert_eq!(recovered.count(), 0);
    let key = recovered.attempt("write").unwrap().to_owned();
    assert_ne!(key, old);
    assert!(
        recovered
            .interruptions("run")
            .next()
            .unwrap()
            .starts_with(&format!("run/write/{key}\t"))
    );
    drop(recovered);
    let mut again = Run::load(dir).unwrap();
    assert_eq!(again.attempt("write").unwrap(), key);
    assert!(
        again
            .call(Path::new(""), "retry", &["write", &old])
            .is_err()
    );
    again
        .call(Path::new(""), "retry", &["write", &key])
        .unwrap();
    assert!(again.interruptions("run").next().is_none());
    assert_eq!(again.count(), 0);
    assert_eq!(
        again.workspace().read_selected("example.txt").unwrap(),
        "edited"
    );
    assert_eq!(again.step_state("write").unwrap(), "ready");
}
#[test]
fn runtime_choice_survives_restart_and_rewind_replaces_only_branch_draft() {
    let tmp = Fixture::new();
    let mut g = tmp.graph();
    g["nodes"].as_array_mut().unwrap().extend([
        json!({"kind":"Human","id":"choice","config":{"question":"Route","duringRun":true,"choices":["A","B"]}}),
        json!({"kind":"Condition","id":"route","config":{"op":"equals","value":"A"}}),
        agent("other","code")
    ]);
    g["edges"].as_array_mut().unwrap().extend([
        wire("choice.answer", "route.source"),
        wire("route.yes", "write.when"),
        wire("route.no", "other.when"),
        wire("start.request", "other.request"),
        wire("folder.workspace", "other.workspace"),
        wire("other.patch", "check.patches"),
    ]);
    let mut r = tmp.create(&g);
    assert_eq!(r.state(), "question");
    assert!(act(&mut r, "answer", "choice", &["X"]).is_err());
    act(&mut r, "answer", "choice", &["A"]).unwrap();
    assert_eq!(r.step_state("other").unwrap(), "skipped");
    assert!(act(&mut r, "edit", "other", &["example.txt", "unauthorized"]).is_err());
    act(&mut r, "edit", "write", &["example.txt", "first"]).unwrap();
    act(&mut r, "complete", "write", &["A changed"]).unwrap();
    act(&mut r, "complete", "check", &["manual inspection"]).unwrap();
    assert_eq!(r.state(), "review");
    let old = r.key().to_string();
    let mut r = Run::load(tmp.0.join("run")).unwrap();
    assert_eq!(r.flow().execution_version, 2);
    act(&mut r, "rewind", "choice", &[]).unwrap();
    assert!(r.checked().is_empty() && r.key().is_empty());
    assert_eq!(r.workspace().read_selected("example.txt").unwrap(), "base");
    act(&mut r, "answer", "choice", &["B"]).unwrap();
    assert_eq!(r.step_state("other").unwrap(), "ready");
    act(&mut r, "edit", "other", &["example.txt", "second"]).unwrap();
    act(&mut r, "complete", "other", &["B changed"]).unwrap();
    act(&mut r, "complete", "check", &["manual inspection"]).unwrap();
    let new = r.key().to_string();
    assert_ne!(new, old);
    assert!(r.call(Path::new(""), "apply", &[&old]).is_err());
    assert!(r.record.history().contains("branch_no"));
    // Stop at approval. Commit uses the process-wide registry, tested by the
    // packaged smoke test in a separate temporary Windows profile.
    assert_eq!(r.state(), "review");
    assert_eq!(
        r.workspace().read_selected("example.txt").unwrap(),
        "second"
    );
    assert_eq!(
        fs::read_to_string(tmp.0.join("project/example.txt")).unwrap(),
        "base"
    );
}
#[test]
fn plan_result_selects_branch_and_fanout_waits_for_all_active_results() {
    let tmp = Fixture::new();
    let mut g = tmp.graph();
    g["nodes"].as_array_mut().unwrap().extend([
        json!({"kind":"FanOut","id":"panel","config":{"agents":[agent("left","plan"),agent("right","plan")]}}),
        json!({"kind":"Merge","id":"plans","config":{}}),
        json!({"kind":"Condition","id":"route","config":{"op":"contains","value":"ready"}})
    ]);
    g["edges"].as_array_mut().unwrap().extend([
        wire("start.request", "panel.request"),
        wire("panel.plan", "plans.items"),
        wire("plans.results", "route.source"),
        wire("route.yes", "write.when"),
        wire("plans.results", "write.results"),
    ]);
    g["nodes"][2]["config"]["repeat"] = json!({"limit":3,"until":{"op":"equals","value":"done"}});
    let mut r = tmp.create(&g);
    act(&mut r, "complete", "panel__right", &["ready"]).unwrap();
    assert_eq!(r.step_state("plans").unwrap(), "queued");
    act(&mut r, "complete", "panel__left", &["extra"]).unwrap();
    assert_eq!(r.step_state("plans").unwrap(), "done");
    assert_eq!(r.step_state("write").unwrap(), "ready");
    let initial = r.attempt("write").unwrap().to_owned();
    act(&mut r, "complete", "write", &["more"]).unwrap();
    assert_ne!(initial, r.attempt("write").unwrap());
    assert_eq!(r.step_state("check").unwrap(), "queued");
    assert!(act(&mut r, "task", "write", &[]).unwrap().contains("more"));
    act(&mut r, "complete", "write", &["done"]).unwrap();
    assert_eq!(r.step_state("check").unwrap(), "ready");
    assert!(r.record.history().contains("repeat"));
}
#[test]
fn failing_check_prepares_bounded_repair_then_requires_evidence_again() {
    let tmp = Fixture::new();
    let mut g = tmp.graph();
    g["nodes"].as_array_mut().unwrap().extend([
        json!({"kind":"Condition","id":"failed","config":{"op":"failed"}}),
        json!({"kind":"Retry","id":"repair","config":{"limit":1,"role":"code","timeoutSec":30}}),
        agent("analysis", "plan"),
        agent("replan", "plan"),
    ]);
    g["edges"].as_array_mut().unwrap().extend([
        wire("check.checks", "failed.source"),
        wire("failed.yes", "repair.when"),
        wire("repair.policy", "check.retry"),
        wire("start.request", "analysis.request"),
        wire("start.request", "replan.request"),
        wire("analysis.plan", "repair.analysis"),
        wire("replan.plan", "repair.replan"),
    ]);
    let mut r = tmp.create(&g);
    assert_eq!(r.step_state("analysis").unwrap(), "skipped");
    act(&mut r, "complete", "write", &["first"]).unwrap();
    assert!(act(&mut r, "complete", "check", &["trust"]).is_err());
    let i = r.flow().idx("check").unwrap();
    let fail = |r: &mut Run| {
        let step = &mut r.record.steps[i];
        step.set("failed");
        step.log = "CHECK_FAILED 1\nproblem".into();
        r.repair_failure(i).unwrap();
        r.advance().unwrap()
    };
    fail(&mut r);
    assert_eq!(r.step_state("analysis").unwrap(), "ready");
    assert_eq!(r.step_state("write").unwrap(), "queued");
    act(&mut r, "complete", "analysis", &["cause"]).unwrap();
    assert!(
        act(&mut r, "task", "replan", &[])
            .unwrap()
            .contains("cause")
    );
    act(&mut r, "complete", "replan", &["fix"]).unwrap();
    assert!(act(&mut r, "task", "write", &[]).unwrap().contains("fix"));
    act(&mut r, "complete", "write", &["second"]).unwrap();
    fail(&mut r);
    assert_eq!(r.state(), "failed");
    assert_eq!(r.record.retries, 1);
    assert!(r.key().is_empty() && r.checked().is_empty());
}
#[test]
fn read_only_and_proposals_never_apply() {
    for read in [true, false] {
        let tmp = Fixture::new();
        let mut g = tmp.graph();
        g["scope"] = if read { "read_only" } else { "proposal_only" }.into();
        g["nodes"].as_array_mut().unwrap().truncate(3);
        g["edges"].as_array_mut().unwrap().truncate(2);
        if read {
            g["nodes"][2] = agent("write", "plan")
        }
        let mut r = tmp.create(&g);
        assert_eq!(
            act(&mut r, "edit", "write", &["example.txt", "result"]).is_err(),
            read
        );
        if read {
            assert!(act(&mut r, "launch", "write", &[]).is_err())
        }
        act(&mut r, "complete", "write", &["finished"]).unwrap();
        assert_eq!(r.state(), "completed");
        assert!(r.call(Path::new(""), "apply", &[""]).is_err());
        assert_eq!(
            fs::read_to_string(tmp.0.join("project/example.txt")).unwrap(),
            "base"
        )
    }
}

fn race(tmp: &Fixture, join: &str) -> Value {
    let mut g = tmp.graph();
    g["nodes"][2]["config"]["groupId"] = json!("blue");
    g["nodes"][3]["config"] = json!({"mode":"compete","join":join,"minSuccess":1});
    g["nodes"]
        .as_array_mut()
        .unwrap()
        .push(agent("green", "code"));
    g["edges"].as_array_mut().unwrap().extend([
        wire("start.request", "green.request"),
        wire("folder.workspace", "green.workspace"),
        wire("green.patch", "check.patches"),
    ]);
    g
}
// Simulate a verified worker response. No external command or API is invoked.
fn verdict(r: &mut Run, j: usize, success: bool) {
    let i = r.flow().idx("check").unwrap();
    r.checking = Some(r.group_work[j].preview().unwrap().0);
    r.group_check = Some(j);
    r.complete_candidate(i, success).unwrap();
    r.advance().unwrap();
    r.save().unwrap()
}
fn blue(r: &mut Run) -> String {
    act(r, "edit", "write", &["example.txt", "blue result"]).unwrap();
    act(r, "complete", "write", &["blue ready"]).unwrap();
    assert_eq!(r.step_state("check").unwrap(), "ready");
    verdict(r, 0, true);
    r.call(Path::new(""), "candidate", &["blue"])
        .unwrap()
        .lines()
        .next()
        .unwrap()
        .to_owned()
}
#[test]
fn competition_isolates_each_writer_and_requires_selection_and_final_check() {
    let tmp = Fixture::new();
    let mut r = tmp.create(&race(&tmp, "all_settled"));
    let key = blue(&mut r);
    assert!(r.call(Path::new(""), "choose", &["blue", &key]).is_err());
    assert_eq!(
        r.node_workspace("green")
            .unwrap()
            .read_selected("example.txt")
            .unwrap(),
        "base"
    );
    act(&mut r, "edit", "green", &["example.txt", "green result"]).unwrap();
    act(&mut r, "complete", "green", &["green ready"]).unwrap();
    verdict(&mut r, 1, false);
    let mut r = Run::load(tmp.0.join("run")).unwrap();
    assert!(r.pending_selection());
    assert_eq!(r.workspace().read_selected("example.txt").unwrap(), "base");
    assert_eq!(
        r.call(Path::new(""), "candidate", &["green", "example.txt"])
            .unwrap(),
        "green result"
    );
    assert!(r.call(Path::new(""), "choose", &["blue", "stale"]).is_err());
    r.call(Path::new(""), "choose", &["blue", &key]).unwrap();
    assert!(!r.pending_selection());
    assert_eq!(
        r.workspace().read_selected("example.txt").unwrap(),
        "blue result"
    );
    assert!(act(&mut r, "complete", "check", &["manual"]).is_err());
    assert!(r.key().is_empty());
    assert_eq!(
        fs::read_to_string(tmp.0.join("project/example.txt")).unwrap(),
        "base"
    );
    let i = r.flow().idx("check").unwrap();
    r.checking = Some(r.workspace().preview().unwrap().0);
    r.finish(i, "verified".into()).unwrap();
    assert_eq!(r.state(), "review");
    act(&mut r, "rewind", "write", &[]).unwrap();
    assert!(r.key().is_empty() && r.checked().is_empty() && r.pending_selection());
    assert_eq!(r.workspace().read_selected("example.txt").unwrap(), "base");
}
#[test]
fn first_success_can_finish_early_while_all_success_rejects_failure() {
    for join in ["first_succeeded", "all_succeeded"] {
        let tmp = Fixture::new();
        let mut r = tmp.create(&race(&tmp, join));
        let key = blue(&mut r);
        if join == "all_succeeded" {
            act(&mut r, "edit", "green", &["example.txt", "other"]).unwrap();
            act(&mut r, "complete", "green", &["ready"]).unwrap();
            verdict(&mut r, 1, false);
            assert!(r.call(Path::new(""), "choose", &["blue", &key]).is_err());
        } else {
            r.call(Path::new(""), "choose", &["blue", &key]).unwrap();
            assert_eq!(r.step_state("green").unwrap(), "skipped");
            assert!(act(&mut r, "edit", "green", &["example.txt", "too late"]).is_err());
        }
    }
}
#[test]
fn competition_denies_cross_group_dependencies_and_changed_candidate() {
    let tmp = Fixture::new();
    let mut g = race(&tmp, "first_succeeded");
    let mut r = tmp.create(&g);
    g["edges"]
        .as_array_mut()
        .unwrap()
        .push(wire("write.patch", "green.reference"));
    assert!(crate::expand::expand(&g.to_string()).is_err());
    let key = blue(&mut r);
    r.group_work[0]
        .edit_selected(&[("example.txt".into(), "mutated".into())])
        .unwrap();
    assert!(r.call(Path::new(""), "choose", &["blue", &key]).is_err());
    assert_eq!(r.workspace().read_selected("example.txt").unwrap(), "base");
}
