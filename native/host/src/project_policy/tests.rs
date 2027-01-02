use super::*;
use crate::run::Run;
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        let root = std::env::temp_dir().join(format!("dd-policy-{}", crate::nonce().unwrap()));
        fs::create_dir(&root).unwrap();
        fs::create_dir(root.join("project")).unwrap();
        for name in [
            "example.txt",
            "test_sample.py",
            "foo.test.js",
            "README.md",
            "Cargo.toml",
            "Cargo.lock",
        ] {
            fs::write(root.join("project").join(name), "one\n").unwrap();
        }
        Self(root)
    }
    fn root(&self) -> String {
        self.0.join("project").to_string_lossy().into_owned()
    }
    fn book(&self) -> Book {
        Book::open(&self.0, &self.root()).unwrap()
    }
    fn graph(&self) -> Value {
        json!({"schema":1,"name":"v2","scope":"applicable","executionVersion":2,"localOnly":true,
        "nodes":[
          {"id":"start","kind":"Input","config":{"goal":"Edit"}},
          {"id":"folder","kind":"Workspace","config":{"dir":self.root(),"files":["example.txt"]}},
          {"kind":"Agent","id":"write","config":{"role":"code","provider":"ollama"}},
          {"id":"check","kind":"Check","config":{"requireTest":true}},
          {"id":"ok","kind":"Approval","config":{}},{"id":"apply","kind":"Apply","config":{}}
        ],
        "edges":[{"from":"start.request","to":"write.request"},{"from":"folder.workspace","to":"write.workspace"},
           {"from":"write.patch","to":"check.patches"},{"from":"check.final","to":"ok.final"},{"from":"ok.approval","to":"apply.approval"}]})
    }
    fn flow(&self) -> Flow {
        crate::expand::expand(&self.graph().to_string()).unwrap()
    }
    fn save(&self, cfg: &Value) -> Result<()> {
        let mut b = self.book();
        let rev = b.revision().to_string();
        let raw = cfg.to_string();
        let fp: Value =
            serde_json::from_str(&b.process(&["preview", &self.root(), &rev, &raw], false)?)
                .unwrap();
        b.process(
            &[
                "save",
                &self.root(),
                &rev,
                &raw,
                fp["fingerprint"].as_str().unwrap(),
            ],
            false,
        )?;
        Ok(())
    }
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
fn config() -> Value {
    json!({"enabled":true,"writable":true,"localOnly":true,"files":["example.txt"],
        "tests":[],"operations":[],"writePaths":["*"],"sendPaths":[],"runner":"auto",
        "packages":"none","worktree":"independent"})
}
#[test]
fn working_copy_adoption_pins_the_exact_source_and_attempt() {
    let tmp = Fixture::new();
    let mut r = Run::create(tmp.0.join("snippet"), tmp.flow(), String::new()).unwrap();
    let i = r.flow().idx("write").unwrap();
    let raw = r#"{"files":[{"path":"example.txt","content":"proposal"}]}"#;
    r.fixture_output(i, format!("source\n{raw}\nother"));
    let a = r.attempt("write").unwrap().to_owned();
    let step = |r: &mut Run, op: &str, v: &[&str]| {
        let mut args = vec!["write"];
        args.extend_from_slice(v);
        args.push(&a);
        r.call(Path::new(""), op, &args)
    };
    let capture = |r: &mut Run| {
        serde_json::from_str::<Value>(&step(r, "excerpt", &[]).unwrap()).unwrap()["snapshot"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let snap = capture(&mut r);
    assert!(step(&mut r, "adopt", &[&snap]).is_err());
    let snap = capture(&mut r);
    assert!(step(&mut r, "adopt-preview", &[&snap, "note", "different"]).is_err());
    let snap = capture(&mut r);
    let preview: Value =
        serde_json::from_str(&step(&mut r, "adopt-preview", &[&snap, "proposal", raw]).unwrap())
            .unwrap();
    let ticket = preview["ticket"].as_str().unwrap();
    assert_eq!(r.workspace().read_selected("example.txt").unwrap(), "one\n");
    step(&mut r, "adopt", &[ticket]).unwrap();
    assert!(step(&mut r, "adopt", &[ticket]).is_err());
    assert_eq!(
        r.workspace().read_selected("example.txt").unwrap(),
        "proposal"
    );
    assert_eq!(
        fs::read_to_string(tmp.0.join("project/example.txt")).unwrap(),
        "one\n"
    );
    assert!(
        r.call(Path::new(""), "transfers", &[])
            .unwrap()
            .contains("staged")
    );
}
#[test]
fn review_pins_contents_revision_and_busy_guard() {
    let tmp = Fixture::new();
    let raw = config().to_string();
    let mut book = tmp.book();
    let result = book
        .process(&["preview", &tmp.root(), "0", &raw], false)
        .unwrap();
    let result: Value = serde_json::from_str(&result).unwrap();
    let path = tmp.root();
    let args = [
        "save",
        &path,
        "0",
        &raw,
        result["fingerprint"].as_str().unwrap(),
    ];
    assert_eq!(book.process(&args, true).unwrap_err(), "PROJECT_BUSY");
    fs::write(tmp.0.join("project/example.txt"), "changed").unwrap();
    assert_eq!(book.process(&args, false).unwrap_err(), STALE);
    tmp.save(&config()).unwrap();
    assert_eq!(tmp.book().process(&args, false).unwrap_err(), STALE);
    let mut disable = config();
    disable["enabled"] = json!(false);
    tmp.save(&disable).unwrap();
    let mut b = tmp.book();
    let v: Value = serde_json::from_str(&b.process(&["get", &path, "1"], false).unwrap()).unwrap();
    assert_eq!(v["revision"], 2);
    assert_eq!(v["policy"]["enabled"], true);
    assert!(!b.current().unwrap().unwrap().policy.enabled);
}
#[test]
fn existing_and_legacy_runs_cannot_bypass_restrictions() {
    let tmp = Fixture::new();
    let flow = tmp.flow();
    let old = Run::create(tmp.0.join("old"), tmp.flow(), String::new()).unwrap();
    let mut cfg = config();
    cfg["writePaths"] = json!([]);
    tmp.save(&cfg).unwrap();
    assert_eq!(old.policy_guard().unwrap_err(), STALE);
    let mut run = Run::create(tmp.0.join("new"), flow, String::new()).unwrap();
    let attempt = run.attempt("write").unwrap().to_owned();
    let edit = ["write", "example.txt", "change", &attempt];
    assert_eq!(
        run.call(Path::new(""), "edit", &edit).unwrap_err(),
        "PROJECT_WRITE_DENIED"
    );
    drop(run);
    let mut restored = Run::load(tmp.0.join("new")).unwrap();
    tmp.save(&config()).unwrap();
    assert_eq!(
        restored.call(Path::new(""), "edit", &edit).unwrap_err(),
        STALE
    );
    restored.call(Path::new(""), "cancel", &[]).unwrap();
    assert_eq!(
        file_operation(
            &tmp.0,
            &tmp.root(),
            &["apply", "move", "example.txt", "other.txt"]
        )
        .unwrap_err(),
        "PROJECT_WRITE_DENIED"
    );
}
#[test]
fn deny_scope_expansion_and_require_pinned_checker() {
    let tmp = Fixture::new();
    let mut cfg = config();
    cfg["localOnly"] = json!(false);
    tmp.save(&cfg).unwrap();
    let mut f = tmp.flow();
    f.local_only = false;
    assert_eq!(bind(&tmp.0, &f).unwrap_err(), "PROJECT_TRANSFER_DENIED");
    cfg["tests"] = json!(["test_sample.py"]);
    tmp.save(&cfg).unwrap();
    assert_eq!(bind(&tmp.0, &tmp.flow()).unwrap_err(), INVALID);
    let mut doc = tmp.graph();
    doc["nodes"][1]["config"]["tests"] = cfg["tests"].clone();
    let flow = crate::expand::expand(&doc.to_string()).unwrap();
    let mut r = Run::create(tmp.0.join("run"), flow, String::new()).unwrap();
    let a = r.attempt("check").unwrap().to_owned();
    assert_eq!(
        r.call(Path::new(""), "complete", &["check", "pass", &a])
            .unwrap_err(),
        "EXTERNAL_CHECK_REQUIRED"
    );
    assert_eq!(
        r.call(Path::new(""), "check", &["check", "node", &a])
            .unwrap_err(),
        RUNNER
    );
}
#[test]
fn only_exact_pinned_inputs_can_be_staged_on_isolated_copy() {
    let tmp = Fixture::new();
    let mut cfg = config();
    cfg["refs"] = json!(["README.md"]);
    cfg["tests"] = json!(["foo.test.js"]);
    cfg["stageRefs"] = json!(true);
    tmp.save(&cfg).unwrap();
    let mut doc = tmp.graph();
    doc["nodes"][1]["config"]["tests"] = cfg["tests"].clone();
    let f = crate::expand::expand(&doc.to_string()).unwrap();
    let pin = bind(&tmp.0, &f).unwrap();
    let copy = tmp.0.join("scratch");
    fs::create_dir(&copy).unwrap();
    assert_eq!(
        stage(&tmp.0, &f, pin.as_ref(), &copy).unwrap(),
        vec!["foo.test.js"]
    );
    assert!(copy.join("daydream-shared/README.md").is_file());
    assert!(!tmp.0.join("project/daydream-shared").exists());
    fs::write(tmp.0.join("project/README.md"), "changed").unwrap();
    assert_eq!(bind(&tmp.0, &f).unwrap_err(), STALE);
    assert_eq!(verify(&tmp.0, &f, pin.as_ref()).unwrap_err(), STALE);
}
#[test]
fn reject_unauthorized_paths_and_lock_drift() {
    let tmp = Fixture::new();
    let mut cfg = config();
    cfg["files"] = json!(["../x"]);
    assert_eq!(tmp.save(&cfg).unwrap_err(), BAD_FILE);
    cfg["files"] = json!(["Cargo.toml"]);
    cfg["packages"] = json!("selected");
    assert_eq!(tmp.save(&cfg).unwrap_err(), "PROJECT_LOCK_REQUIRED");
    cfg["files"] = json!(["Cargo.toml", "Cargo.lock"]);
    tmp.save(&cfg).unwrap();
    fs::write(tmp.0.join("project/Cargo.lock"), "two").unwrap();
    assert_eq!(
        tmp.book()
            .current()
            .unwrap()
            .unwrap()
            .references()
            .unwrap_err(),
        STALE
    );
}
