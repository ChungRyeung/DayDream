use super::*;
use serde_json::json;
use std::{env, process::Command};

#[test]
fn isolated_project_review() {
    let parent = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target");
    fs::create_dir_all(&parent).unwrap();
    let folder = parent.join(format!("dd-host-review-{}", nonce().unwrap()));
    fs::create_dir(&folder).unwrap();
    fs::create_dir(folder.join("daydream")).unwrap();
    fs::create_dir(folder.join("profile-home")).unwrap();
    let output = Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            "review::tests::inside_review_profile",
            "--nocapture",
        ])
        .env("DD_REVIEW_TEST_ROOT", &folder)
        .env("LOCALAPPDATA", folder.join("daydream"))
        .env("XDG_DATA_HOME", &folder)
        .env("USERPROFILE", folder.join("profile-home"))
        .env("HOME", folder.join("profile-home"))
        .env("AC_HOME", folder.join("local"))
        .current_dir(&folder)
        .output()
        .unwrap();
    fs::remove_dir_all(&folder).unwrap();
    assert!(
        output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
#[test]
fn inside_review_profile() {
    let Some(base) = env::var_os("DD_REVIEW_TEST_ROOT").map(PathBuf::from) else {
        return;
    };
    assert_eq!(base, env::current_dir().unwrap());
    assert!(
        base.file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("dd-host-review-")
    );
    assert_eq!(
        Some(base.join("daydream").as_os_str()),
        env::var_os("LOCALAPPDATA").as_deref()
    );
    assert_eq!(
        Some(base.as_os_str()),
        env::var_os("XDG_DATA_HOME").as_deref()
    );
    for key in ["USERPROFILE", "HOME"] {
        assert_eq!(
            Some(base.join("profile-home").as_os_str()),
            env::var_os(key).as_deref()
        );
    }
    assert_eq!(
        Some(base.join("local").as_os_str()),
        env::var_os("AC_HOME").as_deref()
    );
    assert!(dd_storage::command(&["activate".into()]));
    let mut core = Core::open(&base, &base.join("profile")).unwrap();
    let folder = base.join("demo");
    fs::create_dir(&folder).unwrap();
    let file = folder.join("index.txt");
    fs::write(&file, "old\r\n").unwrap();
    let path = folder.to_str().unwrap();
    let p = core
        .call(
            "review",
            &["fileset", path, "plan", "move", "index.txt", "Index.txt"],
        )
        .unwrap();
    let operation = core
        .call(
            "review",
            &[
                "fileset",
                path,
                "apply",
                "move",
                "index.txt",
                "Index.txt",
                p.lines().next().unwrap(),
            ],
        )
        .unwrap();
    assert!(fs::canonicalize(&file).unwrap().ends_with("Index.txt"));
    let restored = core
        .call("review", &["fileset", path, "inspect", &operation])
        .unwrap();
    core.call(
        "review",
        &[
            "fileset",
            path,
            "undo",
            &operation,
            restored.lines().next().unwrap(),
        ],
    )
    .unwrap();
    assert!(fs::canonicalize(&file).unwrap().ends_with("index.txt"));
    let wire = |from: &str, to: &str| json!({"from":from,"to":to});
    let raw=json!({
        "schema":1,"name":"scope","scope":"applicable","executionVersion":2,"localOnly":true,
        "nodes":[
            {"id":"start","kind":"Input","config":{"goal":"Edit"}},
            {"id":"folder","kind":"Workspace","config":{"dir":folder,"files":["index.txt","new.txt"]}},
            {"id":"write","kind":"Agent","config":{"role":"code","provider":"ollama"}},
            {"id":"check","kind":"Check","config":{"requireTest":false}},
            {"id":"ok","kind":"Approval","config":{}},{"id":"apply","kind":"Apply","config":{}}
        ],
        "edges":[wire("start.request","write.request"),wire("folder.workspace","write.workspace"),
                 wire("write.patch","check.patches"),wire("check.final","ok.final"),wire("ok.approval","apply.approval")]
    }).to_string();
    let r = core.call("start", &[&raw]).unwrap();
    let before = core
        .call("review", &["projects", "folder", folder.to_str().unwrap()])
        .unwrap();
    let pinned = core
        .call("review", &["projects", "pin", &r, "write"])
        .unwrap();
    assert!(
        core.call(
            "review",
            &["projects", "forget", before.split('\t').next().unwrap()]
        )
        .is_err()
    );
    let id = pinned.split('\t').next().unwrap();
    assert!(
        core.call("review", &["projects", "get", id])
            .unwrap()
            .ends_with("\twrite")
    );
    core.call("review", &["projects", "forget", id]).unwrap();
    let a = core.runs[&r].attempt("write").unwrap().to_owned();
    core.call("edit", &[&r, "write", "index.txt", "new", &a])
        .unwrap();
    core.call("edit", &[&r, "write", "new.txt", "fresh", &a])
        .unwrap();
    core.call("complete", &[&r, "write", "done", &a]).unwrap();
    let a = core.runs[&r].attempt("check").unwrap().to_owned();
    core.call("complete", &[&r, "check", "inspected", &a])
        .unwrap();
    let digest = core.runs[&r].key().to_owned();
    let version = core.call("review", &["changes", &r]).unwrap();
    let code = version.lines().next().unwrap();
    assert!(
        core.call(
            "review",
            &["annotate", &r, code, "index.txt", "after", "2", "outside"]
        )
        .is_err()
    );
    core.call(
        "review",
        &[
            "annotate",
            &r,
            code,
            "index.txt",
            "after",
            "1",
            "check line",
        ],
    )
    .unwrap();
    let lines: serde_json::Value = serde_json::from_str(
        &core
            .call("review", &["lines", &r, code, "index.txt", "after"])
            .unwrap(),
    )
    .unwrap();
    let key = lines["notes"][0]["id"].as_str().unwrap();
    for mode in ["resolve", "reopen"] {
        core.call("review", &["line-state", &r, code, "index.txt", key, mode])
            .unwrap();
    }
    let checkpoint = core
        .call("session", &["checkpoint", &r, "before selection"])
        .unwrap();
    fs::write(folder.join("from.txt"), "moved").unwrap();
    let plan: serde_json::Value = serde_json::from_str(
        &core
            .call(
                "review",
                &["batch", path, "prepare", &r, "move\tfrom.txt\tto.txt"],
            )
            .unwrap(),
    )
    .unwrap();
    let id = plan["id"].as_str().unwrap();
    let seal = plan["stamp"].as_str().unwrap();
    assert!(
        core.call(
            "review",
            &["batch", path, "commit", id, "resume", seal, "invalid"]
        )
        .is_err()
    );
    core.call(
        "review",
        &["batch", path, "commit", id, "resume", seal, &seal[..8]],
    )
    .unwrap();
    assert_eq!(fs::read_to_string(folder.join("to.txt")).unwrap(), "moved");
    assert_eq!(core.runs[&r].state(), "applied");
    fs::write(folder.join("to.txt"), "manual").unwrap();
    let undo: serde_json::Value = serde_json::from_str(
        &core
            .call("review", &["batch", path, "preview", id, "undo"])
            .unwrap(),
    )
    .unwrap();
    assert_eq!(undo["allowed"], false);
    assert_eq!(fs::read_to_string(folder.join("to.txt")).unwrap(), "manual");
    let dashboard = |core: &mut Core| {
        serde_json::from_str::<serde_json::Value>(
            &core
                .call("review", &["backups", "find", &checkpoint, "all"])
                .unwrap(),
        )
        .unwrap()
    };
    let view = dashboard(&mut core);
    assert_eq!(view["rows"][0]["receipt"], checkpoint);
    assert_eq!(view["rows"][0]["actions"], json!(["pin"]));
    let rev = view["revision"].as_str().unwrap();
    assert!(
        core.call("review", &["backups", "rule", rev, "3651", "7", "0"])
            .is_err()
    );
    core.call("review", &["backups", "rule", rev, "2", "1", "1"])
        .unwrap();
    assert!(
        core.call("review", &["backups", "rule", rev, "0", "1", "0"])
            .is_err()
    );
    let series = core.call("review", &["series", &r, &r]).unwrap();
    let fields = [
        "note",
        &r,
        &r,
        series.lines().next().unwrap(),
        "checked",
        "OK",
    ];
    core.call("review", &fields).unwrap();
    assert!(core.call("review", &fields).is_err());
    core.call(
        "review",
        &["export", &r, base.join("backup").to_str().unwrap()],
    )
    .unwrap();
    assert!(base.join("backup/DayDream-backup.json").is_file());
    let changed = core.call("review", &["changes", &r]).unwrap();
    core.call(
        "review",
        &["undo", &r, changed.lines().next().unwrap(), "index.txt"],
    )
    .unwrap();
    assert!(core.call("undo", &[&r, &digest]).is_err());
    assert_eq!(fs::read(&file).unwrap(), b"old\r\n");
    assert!(folder.join("new.txt").is_file());
    drop(core);
    let mut core = Core::open(&base, &base.join("profile")).unwrap();
    assert!(core.call("undo", &[&r, &digest]).is_err());
    core.call("undo", &[&r]).unwrap();
    assert!(!folder.join("new.txt").exists());
    let stamp = |core: &mut Core| {
        dashboard(core)["rows"][0]["stamp"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let act = |core: &mut Core, op: &str, s: &str| {
        core.call("review", &["backups", op, &r, &checkpoint, s])
    };
    let before = stamp(&mut core);
    act(&mut core, "pin", &before).unwrap();
    assert!(act(&mut core, "schedule", &before).is_err());
    for op in ["unpin", "schedule", "cancel", "schedule"] {
        let s = stamp(&mut core);
        act(&mut core, op, &s).unwrap();
    }
    let preview = stamp(&mut core);
    assert!(act(&mut core, "retire", &preview).is_err());
    // Only the generated profile moves in simulated time.
    let config = core.dir.join("retention.json");
    let mut p: serde_json::Value = read_json(&config).unwrap();
    p["marks"][format!("{r}:{checkpoint}")]["due"] = json!(epoch() - 1);
    save(&config, &p).unwrap();
    let approved = stamp(&mut core);
    assert_ne!(approved, preview);
    let point = core.runs[&r]
        .folder()
        .join(format!("point-{checkpoint}.json"));
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        let _held = fs::File::options()
            .read(true)
            .share_mode(1)
            .open(&point)
            .unwrap();
        assert!(
            act(&mut core, "retire", &approved)
                .unwrap()
                .contains("보류")
        );
        assert!(point.is_file());
    }
    #[cfg(windows)]
    {
        let retry = stamp(&mut core);
        assert!(act(&mut core, "cleanup", &approved).is_err());
        act(&mut core, "cleanup", &retry).unwrap();
    }
    // POSIX allows unlinking a file while a reader holds an open descriptor.
    #[cfg(target_os = "linux")]
    {
        act(&mut core, "retire", &approved).unwrap();
        assert!(act(&mut core, "retire", &approved).is_err());
    }
    assert!(!point.exists());
    assert_eq!(dashboard(&mut core)["rows"][0]["actions"], json!([]));
    assert!(core.runs[&r].workspace().backup_info().is_ok());
    assert!(base.join("backup/DayDream-backup.json").is_file());
    assert_eq!(fs::read(&file).unwrap(), b"old\r\n");
}
