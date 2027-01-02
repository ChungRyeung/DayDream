use super::*;

struct Fixture {
    root: PathBuf,
    paths: Paths,
}
impl Drop for Fixture {
    fn drop(&mut self) {
        // The unique directory was created with create_dir by this fixture.
        fs::remove_dir_all(&self.root).unwrap();
    }
}
impl Fixture {
    fn new() -> Self {
        // WinSQLite limits database paths to MAX_PATH including sidecars.
        let temp = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target");
        fs::create_dir_all(&temp).unwrap();
        let id = records::string(
            &Database::open(":memory:", 6).unwrap(),
            "SELECT lower(hex(randomblob(16)))",
        )
        .unwrap();
        let root = temp.join(format!("DayDream-9-{id}"));
        fs::create_dir(&root).unwrap();
        let paths = Paths::new(root.join("기록 보존"), root.join("registry")).unwrap();
        Self { root, paths }
    }
    fn legacy() -> Self {
        let f = Self::new();
        let p = &f.paths;
        private(&p.home, true).unwrap();
        private(&p.reg, true).unwrap();
        p.initial().unwrap();
        p.registry().unwrap();
        File::create_new(p.home.join("instance.sqlite")).unwrap();
        let canvas = Database::open(name(&p.canvas()).unwrap(), 2).unwrap();
        let reg = Database::open(name(&p.regdb()).unwrap(), 2).unwrap();
        reg.exec("PRAGMA user_version=0;").unwrap();
        let data = r#"{"protection":1}"#;
        let sum = hash(data.as_bytes()).unwrap();
        canvas
            .exec(&format!(
                "INSERT INTO objects VALUES ('profile-compatibility','reader','{data}','{sum}')"
            ))
            .unwrap();
        canvas.query("PRAGMA journal_mode=WAL", &[], 6).unwrap();
        drop(canvas);
        drop(reg);
        File::create_new(p.home.join("instance.sqlite-journal")).unwrap();
        if !p.home.join("canvas.sqlite-wal").exists() {
            File::create_new(p.home.join("canvas.sqlite-wal")).unwrap();
        }
        f
    }
}
#[test]
fn new_owner_is_bound_to_profile_and_registry_and_status_works_with_live_instance() {
    let f = Fixture::new();
    let p = &f.paths;
    assert_eq!(execute(p, "inspect", None).unwrap().state, "empty");
    assert!(!p.home.exists());
    let r = execute(p, "activate", None).unwrap();
    assert_eq!(r.state, "active");
    let lock = session(&p.home.join("instance.sqlite")).unwrap();
    assert_eq!(execute(p, "status", None).unwrap().generation, r.generation);
    assert_eq!(execute(p, "inspect", None).unwrap_err(), "M9_PROFILE_BUSY");
    drop(lock);
    assert_eq!(
        execute(p, "rollback", None).unwrap_err(),
        "M9_ROLLBACK_UNSAFE"
    );
    fs::rename(&p.witness, f.root.join("moved")).unwrap();
    assert_eq!(execute(p, "status", None).unwrap_err(), INCOMPLETE);
}
#[test]
fn handoff_preserves_v2_legacy_bytes_and_recovers_between_publications() {
    let f = Fixture::legacy();
    let p = &f.paths;
    let id = "00000000-0000-4000-a000-000000000011";
    let content = "fixture-only";
    let data_hash = hash(content.as_bytes()).unwrap();
    let backup = format!("{id}.json");
    fs::create_dir(p.home.join("backups")).unwrap();
    publish(&p.home.join("backups").join(&backup), content).unwrap();
    let receipt =
        format!(r#"{{"state":"applied","version":4,"id":"{id}","backupHash":"{data_hash}"}}"#);
    let ordered =
        format!(r#"{{"backupHash":"{data_hash}","id":"{id}","state":"applied","version":4}}"#);
    let digest = hash(receipt.as_bytes()).unwrap();
    let checkpoint = hash(ordered.as_bytes()).unwrap();
    let owner = hash(
        format!(
            r#"["{}","{}"]"#,
            p.profile().unwrap(),
            name(&p.home).unwrap().to_lowercase().replace('\\', "\\\\")
        )
        .as_bytes(),
    )
    .unwrap();
    Database::open(name(&p.canvas()).unwrap(), 2)
        .unwrap()
        .exec(&format!(
            "INSERT INTO objects VALUES ('receipt','{id}','{receipt}','{digest}')"
        ))
        .unwrap();
    Database::open(name(&p.regdb()).unwrap(),2).unwrap()
        .exec(&format!("INSERT INTO checkpoints VALUES ('{owner}','{id}',4,'{checkpoint}'), ('foreign','other',15,'{checkpoint}')")).unwrap();
    let original = fs::read(p.canvas()).unwrap();
    let registry = fs::read(p.regdb()).unwrap();
    assert_eq!(execute(p, "inspect", None).unwrap().state, "legacy");
    assert!(!p.stage.exists());
    let r = execute(p, "prepare", None).unwrap();
    let key = &r.generation;
    assert_eq!(r.receipts, 1);
    assert_eq!(
        fs::read_to_string(p.stage.join(key).join("backups").join(&backup)).unwrap(),
        content
    );
    assert_eq!(execute(p, "verify", Some(key)).unwrap().state, "prepared");
    assert_eq!(
        execute(p, "activate", Some(&"f".repeat(64))).unwrap_err(),
        "M9_CONFIRMATION_STALE"
    );
    // Simulate the process exiting after the first of two publications.
    folder(p.witness_dir().unwrap()).unwrap();
    publish(&p.witness, &read(&p.stage.join("prepared")).unwrap()).unwrap();
    assert_eq!(execute(p, "status", None).unwrap().state, "prepared");
    assert_eq!(
        execute(p, "rollback", None).unwrap_err(),
        "M9_ROLLBACK_UNSAFE"
    );
    assert_eq!(execute(p, "activate", Some(key)).unwrap().state, "active");
    assert_eq!(fs::read(p.canvas()).unwrap(), original);
    assert_eq!(fs::read(p.regdb()).unwrap(), registry);
}
#[test]
fn changed_data_and_tampered_snapshot_never_overwrite_the_source() {
    let f = Fixture::legacy();
    let p = &f.paths;
    let r = execute(p, "prepare", None).unwrap();
    let before = fs::read(p.canvas()).unwrap();
    fs::write(p.stage.join(&r.generation).join("backup-index"), "changed").unwrap();
    assert_eq!(
        execute(p, "activate", None).unwrap_err(),
        "M9_SNAPSHOT_DAMAGED"
    );
    assert_eq!(fs::read(p.canvas()).unwrap(), before);
    assert_eq!(execute(p, "rollback", None).unwrap().state, "rolled_back");
    assert!(p.stage.join(&r.generation).is_dir());
    let next = execute(p, "prepare", None).unwrap();
    assert_ne!(r.generation, next.generation);
    Database::open(name(&p.regdb()).unwrap(), 2)
        .unwrap()
        .exec("PRAGMA user_version=7;")
        .unwrap();
    assert_eq!(
        execute(p, "activate", None).unwrap_err(),
        "M9_SOURCE_CHANGED"
    );
    assert!(!p.witness.exists());
}
fn legacy_implicit(f: &Fixture) {
    let db = Database::open(name(&f.paths.canvas()).unwrap(), 2).unwrap();
    let zero = "0".repeat(64);
    db.exec(&format!(r#"BEGIN;
      DELETE FROM objects WHERE kind='profile-compatibility';
      INSERT INTO runs VALUES ('run','{{"id":"run","state":"unknown","stateVersion":1}}');
      INSERT INTO events (runId,seq,data) VALUES ('run',1,'{{"runId":"run","seq":1}}');
      INSERT INTO requests VALUES ('pc','start','{{"key":"start","bodyHash":"{zero}","action":"flow-run"}}');
      INSERT INTO requests VALUES ('pc','input','{{"key":"input","bodyHash":"{zero}","action":"live-control"}}');
      COMMIT;"#)).unwrap();
}

#[test]
fn implicit_v2_only_imports_reader_without_replaying_history() {
    let f = Fixture::legacy();
    legacy_implicit(&f);
    let p = &f.paths;
    let before = fs::read(p.canvas()).unwrap();
    let r = execute(p, "prepare", None).unwrap();
    assert!(r.reader_pending);
    assert_eq!((r.runs, r.requests, r.busy), (1, 2, 0));
    assert_eq!(before, fs::read(p.canvas()).unwrap());
    let result = execute(p, "activate", Some(&r.generation)).unwrap();
    assert!(!result.reader_pending);
    assert_eq!(result.state, "active");
    let mut files = vec![];
    let (db, _) = snapshot::frozen(&p.canvas(), &mut files).unwrap();
    assert_eq!(
        records::string(&db, "SELECT json_extract(data,'$.state') FROM runs").unwrap(),
        "unknown"
    );
    assert_eq!(
        records::string(
            &db,
            "SELECT data FROM objects WHERE kind='profile-compatibility'"
        )
        .unwrap(),
        r#"{"protection":1}"#
    );
    let (frozen, _) = snapshot::frozen(
        &p.stage.join(r.generation).join("canvas.sqlite"),
        &mut files,
    )
    .unwrap();
    assert!(
        frozen
            .query(
                "SELECT key FROM objects WHERE kind='profile-compatibility'",
                &[],
                2
            )
            .unwrap()
            .data
            .is_empty()
    );
}

#[test]
fn interruption_after_reader_commit_resumes_only_if_other_rows_match() {
    let f = Fixture::legacy();
    legacy_implicit(&f);
    let p = &f.paths;
    let mut r = execute(p, "prepare", None).unwrap();
    folder(p.witness_dir().unwrap()).unwrap();
    publish(&p.witness, &read(&p.stage.join("prepared")).unwrap()).unwrap();
    let source = snapshot::Source::open(p, &mut r).unwrap();
    reader::intent(p, &r, &source.registry_sum).unwrap();
    drop(source);
    reader::import(p, &r).unwrap();
    execute(p, "verify", Some(&r.generation)).unwrap();
    Database::open(name(&p.canvas()).unwrap(), 2)
        .unwrap()
        .exec("DELETE FROM requests WHERE key='input'")
        .unwrap();
    assert_eq!(
        execute(p, "activate", Some(&r.generation)).unwrap_err(),
        "M9_SOURCE_CHANGED"
    );
    assert!(!p.stage.join("active").exists());
}

#[test]
fn a_missing_protected_reader_is_not_synthesized() {
    let f = Fixture::legacy();
    legacy_implicit(&f);
    let p = &f.paths;
    Database::open(name(&p.canvas()).unwrap(), 2)
        .unwrap()
        .exec("UPDATE requests SET data=json_set(data,'$.action','undo') WHERE key='input'")
        .unwrap();
    assert_eq!(
        execute(p, "prepare", None).unwrap_err(),
        "M9_READER_REQUIRED"
    );
    assert!(!p.stage.join("prepared").exists());
}

#[test]
fn unread_wal_and_pending_receipt_block_handoff() {
    let f = Fixture::legacy();
    let p = &f.paths;
    fs::write(p.home.join("canvas.sqlite-wal"), "outstanding").unwrap();
    assert_eq!(
        execute(p, "prepare", None).unwrap_err(),
        "M9_WAL_NOT_CHECKPOINTED"
    );
    fs::write(p.home.join("canvas.sqlite-wal"), "").unwrap();
    let data = r#"{"id":"receipt","version":1,"state":"pending"}"#;
    let sum = hash(data.as_bytes()).unwrap();
    Database::open(name(&p.canvas()).unwrap(), 2)
        .unwrap()
        .exec(&format!(
            "INSERT INTO objects VALUES ('receipt','receipt','{data}','{sum}')"
        ))
        .unwrap();
    assert_eq!(execute(p, "inspect", None).unwrap().pending, 1);
    assert_eq!(
        execute(p, "prepare", None).unwrap_err(),
        "M9_RECOVERY_REQUIRED"
    );
    assert!(!p.witness.exists());
}
