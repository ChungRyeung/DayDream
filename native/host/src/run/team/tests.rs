//! Cross-provider tests deliberately avoid launching CLI, model or network.
use super::*;
use serde_json::json;

struct Room(PathBuf);
impl Room {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("dd-team-{}", nonce().unwrap()));
        fs::create_dir(&dir).unwrap();
        fs::create_dir(dir.join("project")).unwrap();
        fs::write(dir.join("project/example.txt"), "a").unwrap();
        Self(dir)
    }
    fn create(&self) -> Run {
        let doc = json!({"schema":1,"name":"team","scope":"applicable","executionVersion":2,"maxCalls":10,"localOnly":false,
        "nodes":[
            {"id":"start","kind":"Input","config":{"goal":"Edit"}},
            {"id":"folder","kind":"Workspace","config":{"dir":self.0.join("project"),"files":["example.txt"]}},
            {"id":"lead","kind":"Agent","config":{"role":"plan","provider":"claude","orchestrator":true}},
            {"id":"write","kind":"Agent","config":{"role":"code","provider":"ollama"}},
            {"id":"tests","kind":"Agent","config":{"role":"test","provider":"lmstudio","task":"default-test-only"}},
            {"id":"check","kind":"Check","config":{"requireTest":true}},
            {"id":"ok","kind":"Approval","config":{}},{"id":"apply","kind":"Apply","config":{}}
        ],
        "edges":[
          {"from":"start.request","to":"lead.request"},
          {"from":"folder.workspace","to":"lead.workspace"},
          {"from":"lead.plan","to":"write.plan"},
          {"from":"lead.plan","to":"tests.plan"},
          {"from":"folder.workspace","to":"write.workspace"},
          {"from":"folder.workspace","to":"tests.workspace"},
          {"from":"write.patch","to":"check.patches"},
          {"from":"tests.patch","to":"check.patches"},
          {"from":"check.final","to":"ok.final"},
          {"from":"ok.approval","to":"apply.approval"}]});
        let flow = crate::expand::expand(&doc.to_string()).unwrap();
        Run::create(self.0.join("run"), flow, String::new()).unwrap()
    }
}
impl Drop for Room {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn call(r: &mut Run, op: &str, id: &str, s: &str) -> Result<String> {
    let attempt = r.attempt(id)?.to_owned();
    r.call(Path::new(""), op, &[id, s, &attempt])
}
fn send(r: &mut Run, op: &str, to: &str, s: &str) -> Result<String> {
    let (a, b) = (r.attempt("lead")?.to_owned(), r.attempt(to)?.to_owned());
    r.call(Path::new(""), "team", &[op, "lead", to, s, &a, &b])
}

#[test]
fn assignments_are_targeted_and_held_until_pc_review() {
    let room = Room::new();
    let mut r = room.create();
    assert!(
        call(&mut r, "complete", "lead", "private-plan")
            .unwrap_err()
            .contains("write")
    );
    let old = r.attempt("lead").unwrap().to_owned();
    call(&mut r, "question", "lead", "priority?").unwrap();
    call(&mut r, "answer", "lead", "urgent").unwrap();
    let dst = r.attempt("write").unwrap().to_owned();
    assert_eq!(
        r.team_command(&["assign", "lead", "write", "stale", &old, &dst])
            .unwrap_err(),
        "STALE_ATTEMPT"
    );
    send(&mut r, "assign", "write", "write-only").unwrap();
    send(&mut r, "post", "tests", "test-only").unwrap();
    r.team_command(&["pause"]).unwrap();
    assert_eq!(
        call(&mut r, "complete", "lead", "private-plan").unwrap_err(),
        "TEAM_PAUSED"
    );
    drop(r);
    let mut r = Run::load(room.0.join("run")).unwrap();
    assert!(r.team_paused());
    r.team_command(&["resume"]).unwrap();
    call(&mut r, "complete", "lead", "private-plan").unwrap();
    let write = r.task(r.flow().idx("write").unwrap()).unwrap();
    let tests = r.task(r.flow().idx("tests").unwrap()).unwrap();
    assert!(
        write.contains("write-only")
            && !write.contains("test-only")
            && !write.contains("private-plan")
    );
    assert!(
        tests.contains("test-only")
            && tests.contains("default-test-only")
            && !tests.contains("write-only")
            && !tests.contains("private-plan")
    );
    let history = r.team_command(&["history", "write"]).unwrap();
    assert!(history.contains("write-only") && !history.contains("test-only"));
    let full = r.team_command(&["log"]).unwrap();
    assert!(full.contains("urgent") && full.contains("priority?"));
    assert_eq!(r.team_command(&["show", "1"]).unwrap(), "priority?");
    assert_eq!(
        send(&mut r, "relay", "write", "/quit").unwrap_err(),
        "PLAIN_MESSAGE_ONLY"
    );
    assert_eq!(
        send(&mut r, "relay", "write", "text").unwrap_err(),
        "TERMINAL_CLOSED"
    );
    let a = r.attempt("lead").unwrap().to_owned();
    r.call(Path::new(""), "rewind", &["lead", &a]).unwrap();
    assert!(!r.record.team.has_briefs());
}

#[test]
fn advisory_paths_do_not_call_cloud_or_spend_reserved_turns() {
    let room = Room::new();
    let mut r = room.create();
    let i = r.flow().idx("lead").unwrap();
    assert_eq!(r.consultation_route(i, "write,tests").unwrap().len(), 2);
    assert!(r.consultation_route(i, "write,lead").is_err());
    assert!(r.consultation_route(i, "tests,tests").is_err());
    r.record.calls = 6;
    assert_eq!(
        r.consultation_route(i, "write,tests").unwrap_err(),
        "TEAM_CALL_LIMIT"
    );
    r.record.team.open = "synthetic".into();
    r.record.team.consultations = 1;
    r.save().unwrap();
    drop(r);
    let mut r = Run::load(room.0.join("run")).unwrap();
    assert_eq!(r.count(), 0);
    assert_eq!(r.record.calls, 6);
    assert!(r.team_command(&["log"]).unwrap().contains("interrupted"));
    r.record.bot = "test".into();
    assert_eq!(send(&mut r, "post", "write", "input").unwrap_err(), STOP);
}
#[test]
fn retained_text_is_bounded_and_target_indices_validated() {
    let mut b = Book::default();
    for _ in 0..=LIMIT {
        b.log("a", "x", "y,z", "hi", "");
    }
    assert!(b.get("1").is_err());
    assert_eq!(b.records(Some("z")).lines().count(), LIMIT);
    assert!(safe("\x1b[1;1H", SHORT).is_err());
    assert_eq!(
        pending_input("첫 줄\n둘째").unwrap(),
        "\x1b[200~첫 줄\n둘째\x1b[201~"
    );
    assert!(pending_input(" \n/quit").is_err());
    assert!(pending_input("body\x1b[201~!command").is_err());
    assert!(limited(&"한".repeat(2000)).len() <= SHORT);
    b.briefs.push(Brief {
        source: 0,
        target: 4,
        assignment: false,
        text: "note".into(),
    });
    assert!(!b.valid(4));
}

#[test]
fn structured_plans_are_reviewable_and_all_or_nothing() {
    let room = Room::new();
    let mut r = room.create();
    let key = r.attempt("lead").unwrap().to_owned();
    for raw in [
        r#"{"write":"task","tests":"ok","write":"other"}"#,
        r#"{"write":"task","extra":"wrong"}"#,
        r#"{"write":"x\ny","tests":"ok"}"#,
    ] {
        assert!(r.team_command(&["sheet", "lead", &key, raw]).is_err())
    }
    let raw = json!({"summary":r#"{"write":"Build","tests":"Check"}"#}).to_string();
    let j = r.flow().idx("write").unwrap();
    r.record.flow.nodes[j].config["sendPaths"] = json!(["not-visible.txt"]);
    assert!(r.team_command(&["sheet", "lead", &key, &raw]).is_err());
    assert!(
        r.team_command(&["sheet", "lead", &key])
            .unwrap()
            .contains("restricted")
    );
    r.record.flow.nodes[j].config["sendPaths"] = json!([]);
    let sheet = r.team_command(&["sheet", "lead", &key, &raw]).unwrap();
    assert!(sheet.contains("suggested") && !r.record.team.has_briefs());
    let packet = sheet
        .replace("\tsuggested", "")
        .replace("Build", "Implement");
    assert!(
        r.team_command(&["distribute", "lead", &key, &packet.replace("Check", "")])
            .is_err()
    );
    assert!(!r.record.team.has_briefs());
    r.team_command(&["distribute", "lead", &key, &packet])
        .unwrap();
    assert!(
        r.team_command(&["distribute", "lead", &key, &packet])
            .is_err()
    );
    call(&mut r, "complete", "lead", "private").unwrap();
    let task = r.task(r.flow().idx("write").unwrap()).unwrap();
    assert!(task.contains("Implement") && !task.contains("Check") && !task.contains("private"));
}

#[test]
fn optional_claude_session_never_persists_or_follows_a_changed_task() {
    let room = Room::new();
    let mut r = room.create();
    let i = r.flow().idx("lead").unwrap();
    let j = r.flow().idx("tests").unwrap();
    assert!(r.remember(j, "remember").is_err());
    assert!(r.remember(i, "resume").is_err());
    let saved = r.remember(i, "remember").unwrap();
    r.bookmarks.insert(i, saved);
    assert!(r.remember(i, "resume").is_ok());
    r.save().unwrap();
    let copy = Run::load(room.0.join("run")).unwrap();
    assert!(copy.bookmarks.is_empty());
    drop(copy);
    call(&mut r, "question", "lead", "ask").unwrap();
    call(&mut r, "answer", "lead", "updated").unwrap();
    assert_eq!(r.memory_status(i).unwrap(), "stale");
    assert!(r.remember(i, "resume").is_err());
    let a = r.attempt("lead").unwrap().to_owned();
    r.team_command(&["forget", "lead", &a]).unwrap();
    assert!(r.bookmarks.is_empty());
}

#[test]
fn cost_plan_reserves_per_adviser_and_stops_before_unaffordable_hop() {
    fn local(_: &Record, _: usize, _: &str, _: &str) -> Job {
        Job::spawn(move |_| Ok(("hello".into(), 6, 3)))
    }
    let room = Room::new();
    let mut r = room.create();
    let mut rates = Vec::new();
    for n in r.record.flow.nodes.iter_mut().filter(|n| n.kind == "Agent") {
        n.config["model"] = "test".into();
        rates.push(json!({"id":n.id,"provider":n.field("provider"),"model":"test","input":10,"output":5,"inputRate":1,"outputRate":2}));
    }
    r.record.flow.cost_plan = json!({"limit":31,"rates":rates});
    r.record.flow.validate().unwrap();
    let i = r.flow().idx("lead").unwrap();
    assert!(
        r.start(i, Path::new(""), "launch", &[])
            .unwrap_err()
            .contains("CLI")
    );
    let a = r.attempt("lead").unwrap().to_owned();
    r.submit_consultation("lead", "write,tests", "Help", &a, local)
        .unwrap();
    for _ in 0..300 {
        r.tick(Path::new("")).unwrap();
        if !r.team_busy() {
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(2));
    }
    assert!(!r.team_busy());
    assert_eq!(r.record.calls, 1);
    assert_eq!(r.record.usage[0].estimate_nano, Some(12));
    assert!(
        r.call(Path::new(""), "cost", &[])
            .unwrap()
            .contains("팀 질의 · 예약 $0.00000002 · 입력 6 / 출력 3 · 정산 $0.000000012")
    );
    assert_eq!(r.record.cost_quote(i).unwrap_err(), "COST_PLAN_EXHAUSTED");
    assert!(r.record.team.open.is_empty());
    let mut copy = Run::load(room.0.join("run")).unwrap();
    assert_eq!(
        copy.record.cost_quote(i).unwrap_err(),
        "COST_PLAN_EXHAUSTED"
    );
    copy.record.flow.cost_plan["limit"] = 500.into();
    assert_eq!(copy.record.cost_quote(i).unwrap_err(), "COST_PLAN_CHANGED");
}

#[test]
fn cost_plan_reservations_survive_restart_without_replay() {
    let room = Room::new();
    let mut r = room.create();
    let mut rates = Vec::new();
    for n in r.record.flow.nodes.iter_mut().filter(|n| n.kind == "Agent") {
        n.config["model"] = "test".into();
        rates.push(json!({"id":n.id,"provider":n.field("provider"),"model":"test","input":10,"output":5,"inputRate":1,"outputRate":2}));
    }
    r.record.flow.cost_plan = json!({"limit":40,"rates":rates});
    let i = r.flow().idx("write").unwrap();
    let j = r.flow().idx("tests").unwrap();
    r.record.charge_call(i, "a", false).unwrap();
    r.record.charge_call(j, "b", false).unwrap();
    assert_eq!(r.record.cost_quote(i).unwrap_err(), "COST_PLAN_EXHAUSTED");
    r.record.settle_cost(i, false, Some((0, 0)), None).unwrap();
    r.record.cost_quote(i).unwrap();
    r.save().unwrap();
    let copy = Run::load(room.0.join("run")).unwrap();
    assert_eq!(copy.record.cost_quote(i).unwrap_err(), "COST_USAGE_UNKNOWN");
    assert_eq!(copy.record.calls, 2);
    let mut copy = copy;
    let hold = copy.call(Path::new(""), "cost_pending", &[]).unwrap();
    let (key, label) = hold.split_once('\t').unwrap();
    assert!(label.contains("tests"));
    assert!(
        copy.call(Path::new(""), "cost_settle", &["stale", "0"])
            .is_err()
    );
    assert!(
        copy.call(Path::new(""), "cost_settle", &[key, "-1"])
            .is_err()
    );
    copy.call(Path::new(""), "cost_settle", &[key, "0.000000021"])
        .unwrap();
    assert!(
        copy.call(Path::new(""), "cost_settle", &[key, "0"])
            .is_err()
    );
    let reopened = Run::load(room.0.join("run")).unwrap();
    assert!(
        reopened
            .record
            .cost_history()
            .unwrap()
            .contains("PC 직접 정산 $0.000000021")
    );
    assert_eq!(
        reopened.record.cost_quote(i).unwrap_err(),
        "COST_PLAN_EXHAUSTED"
    );
    assert_eq!(reopened.record.calls, 2);
    r.record
        .settle_cost(j, false, None, Some("LOCAL_MODEL_CHANGED"))
        .unwrap();
    assert_eq!(r.record.cost_quote(i).unwrap_err(), "COST_MODEL_MISMATCH");
}

#[test]
fn advice_routes_the_last_answer_only_and_stop_never_launches_the_next_hop() {
    fn local(r: &Record, i: usize, question: &str, previous: &str) -> Job {
        assert_eq!(question, "Help");
        let value = match r.flow.nodes[i].id.as_str() {
            "write" => {
                assert_eq!(previous, "");
                "first"
            }
            "tests" => {
                assert_eq!(previous, "first");
                "second"
            }
            _ => panic!("unexpected adviser"),
        };
        Job::spawn(move |_| Ok((value.into(), 6, 3)))
    }
    fn drain(r: &mut Run) {
        for _ in 0..300 {
            r.tick(Path::new("")).unwrap();
            if !r.team_busy() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(2));
        }
        panic!("synthetic dialogue did not terminate")
    }
    let room = Room::new();
    let mut r = room.create();
    let a = r.attempt("lead").unwrap().to_owned();
    r.submit_consultation("lead", "write,tests", "Help", &a, local)
        .unwrap();
    assert_eq!(r.count(), 1);
    drain(&mut r);
    assert_eq!(r.record.calls, 2);
    assert_eq!(r.record.usage.len(), 2);
    assert!(
        r.team_command(&["history", "lead"])
            .unwrap()
            .contains("second")
    );
    assert_eq!(r.step_state("lead").unwrap(), "ready");
    assert!(!r.record.team.has_briefs());
    let k = r
        .submit_consultation("lead", "write,tests", "Help", &a, local)
        .unwrap();
    assert!(r.team_command(&["stop", "wrong"]).is_err());
    r.team_command(&["stop", &k]).unwrap();
    drain(&mut r);
    assert_eq!(r.record.calls, 3);
    assert!(r.team_command(&["log"]).unwrap().contains("stopped"));
}
