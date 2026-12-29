use super::*;
#[test]
fn disallow_control_paths() {
    for path in [
        "../src",
        "NUL.txt",
        "a/.git/info",
        "a\\.env",
        "abc:abc",
        "a/x. ",
        "a/.ssh/id_rsa",
        "a~1",
    ] {
        assert!(valid_path(path).is_err())
    }
}

use std::{env, process::Command};

#[test]
fn isolated_transactions() {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("target");
    fs::create_dir_all(&dir).unwrap();
    let root = dir.join(format!("dd-effects-{}", sys::nonce().unwrap()));
    fs::create_dir(&root).unwrap();
    let result = Command::new(env::current_exe().unwrap())
        .args([
            "--exact",
            "transaction::workspace::tests::inside_temporary_profile",
            "--nocapture",
        ])
        .env("DD_EFFECTS_TEST_ROOT", &root)
        .env("LOCALAPPDATA", &root)
        .env("AC_HOME", root.join("local"))
        .current_dir(&root)
        .output()
        .unwrap();
    // Only the fresh test-owned folder (never a configured profile).
    fs::remove_dir_all(&root).unwrap();
    assert!(
        result.status.success() && String::from_utf8_lossy(&result.stdout).contains("1 passed"),
        "{}\n{}",
        String::from_utf8_lossy(&result.stdout),
        String::from_utf8_lossy(&result.stderr)
    );
}
#[test]
fn inside_temporary_profile() {
    let Some(base) = env::var_os("DD_EFFECTS_TEST_ROOT").map(PathBuf::from) else {
        return;
    };
    assert_eq!(base, env::current_dir().unwrap());
    assert_eq!(
        base,
        env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap()
    );
    assert_eq!(
        base.join("local"),
        env::var_os("AC_HOME").map(PathBuf::from).unwrap()
    );
    assert!(
        base.file_name()
            .unwrap()
            .to_string_lossy()
            .starts_with("dd-effects-")
    );
    assert!(dd_storage::command(&["activate".into()]));
    let root = base.join("원본 project");
    fs::create_dir(&root).unwrap();
    project_file_operations(&root, &base.join("files-owner"));
    let repo = root.join(".git");
    fs::create_dir(&repo).unwrap();
    let index = repo.join("index");
    fs::write(&index, "not staged").unwrap();
    let file = root.join("example.txt");
    let old = root.join("obsolete.txt");
    let new = root.join("fresh.txt");
    fs::write(&file, "v1\r\n").unwrap();
    fs::write(&old, "delete").unwrap();
    let create = |label: &str| {
        let run = base.join(label);
        fs::create_dir(&run).unwrap();
        Workspace::create(
            &root,
            &run,
            &[
                "example.txt".into(),
                "obsolete.txt".into(),
                "fresh.txt".into(),
            ],
        )
        .unwrap()
    };
    let mut w = create("first");
    assert_eq!(w.preview().unwrap().1, "");
    let scratch = base
        .join("first")
        .join("verify-0123456789abcdef0123456789abcdef");
    let snapshot = w.test_copy(&scratch, false).unwrap();
    snapshot.verify_inputs().unwrap();
    fs::write(scratch.join("example.txt"), "replacement").unwrap();
    assert_eq!(snapshot.verify_inputs().unwrap_err(), "CHECK_INPUT_CHANGED");
    assert_eq!(w.preview().unwrap().1, "");
    fs::write(w.dir().join("example.txt"), "v2\n").unwrap();
    let key = w.preview().unwrap().0;
    fs::write(w.dir().join("fresh.txt"), "new").unwrap();
    assert_eq!(w.apply(&key).unwrap_err(), STALE);
    fs::remove_file(w.dir().join("obsolete.txt")).unwrap();
    let (key, body) = w.preview().unwrap();
    assert!(body.contains("v2") && body.contains("new") && body.contains("delete"));
    assert_eq!(fs::read(&file).unwrap(), b"v1\r\n");
    {
        let _other = disk::lease().unwrap();
        assert_eq!(w.apply(&key).unwrap_err(), "PROJECT_LOCKED");
    }
    assert_eq!(fs::read(&file).unwrap(), b"v1\r\n");
    w.apply(&key).unwrap();
    assert_eq!(w.state(), "applied");
    assert_eq!(w.apply(&key).unwrap_err(), "APPROVAL_CONSUMED");
    assert_eq!(fs::read(&file).unwrap(), b"v2\n");
    assert_eq!(fs::read(&new).unwrap(), b"new");
    assert!(!old.exists());
    let mut loaded = Workspace::load(&base.join("first")).unwrap();
    assert_eq!(loaded.state(), "applied");
    loaded.undo().unwrap();
    assert_eq!(loaded.state(), "undone");
    assert_eq!(fs::read(&file).unwrap(), b"v1\r\n");
    assert_eq!(fs::read(&old).unwrap(), b"delete");
    assert!(!new.exists());
    assert_eq!(fs::read(&index).unwrap(), b"not staged");
    assert_eq!(w.undo().unwrap_err(), "UNDO_UNAVAILABLE");

    // Recreate a recently deleted filename to exercise NTFS timestamp tunnelling.
    fs::create_dir(base.join("grouped")).unwrap();
    let mut grouped = Workspace::create(
        &root,
        &base.join("grouped"),
        &[
            "example.txt".into(),
            "obsolete.txt".into(),
            "fresh.txt".into(),
        ],
    )
    .unwrap();
    let initial = grouped.preview().unwrap().0;
    grouped
        .stage_images(
            &initial,
            &[
                ("example.txt".into(), Some("updated".into())),
                ("obsolete.txt".into(), None),
                ("fresh.txt".into(), Some("new file".into())),
            ],
        )
        .unwrap();
    assert_eq!(
        grouped
            .stage_images(&initial, &[("example.txt".into(), None)])
            .unwrap_err(),
        STALE
    );
    assert_eq!(fs::read(&old).unwrap(), b"delete");
    assert!(!new.exists());
    grouped.apply(&grouped.preview().unwrap().0).unwrap();
    let digest = grouped.current_receipt().unwrap();
    grouped
        .undo_selected(&digest, &["obsolete.txt".into()])
        .unwrap();
    assert_eq!(fs::read(&old).unwrap(), b"delete");
    assert_eq!(fs::read(&file).unwrap(), b"updated");
    assert_eq!(fs::read(&new).unwrap(), b"new file");
    let mut grouped = Workspace::load(&base.join("grouped")).unwrap();
    assert!(grouped.pending_undo_digest().unwrap().is_some());
    assert_eq!(
        grouped
            .undo_selected(&digest, &["example.txt".into()])
            .unwrap_err(),
        STALE
    );
    assert_eq!(grouped.review_images().unwrap().1.len(), 2);
    grouped
        .undo_selected(&grouped.current_receipt().unwrap(), &["fresh.txt".into()])
        .unwrap();
    assert!(!new.exists());
    let mut grouped = Workspace::load(&base.join("grouped")).unwrap();
    grouped.undo().unwrap();
    assert_eq!(grouped.state(), "undone");
    assert_eq!(fs::read(&file).unwrap(), b"v1\r\n");

    let mut w = create("changed");
    fs::write(w.dir().join("example.txt"), "proposal").unwrap();
    let key = w.preview().unwrap().0;
    fs::write(&file, "user edit").unwrap();
    assert_eq!(w.apply(&key).unwrap_err(), CONFLICT);
    assert_eq!(fs::read(&file).unwrap(), b"user edit");

    let mut w = create("restore");
    fs::write(w.dir().join("example.txt"), "proposal").unwrap();
    let key = w.preview().unwrap().0;
    fs::write(w.log.join(START), "interrupted").unwrap();
    let mut loaded = Workspace::load(&base.join("restore")).unwrap();
    assert_eq!(loaded.state(), "recovery_required");
    loaded.recover().unwrap();
    assert_eq!(loaded.state(), "restored");
    assert_eq!(w.apply(&key).unwrap_err(), "APPROVAL_CONSUMED");
    assert_eq!(fs::read(&file).unwrap(), b"user edit");

    let mut w = create("tampered");
    fs::write(w.dir().join("example.txt"), "proposal").unwrap();
    let key = w.preview().unwrap().0;
    fs::write(w.log.join(BASE), "corrupt").unwrap();
    assert_eq!(w.apply(&key).unwrap_err(), DAMAGED);
    assert!(Workspace::load(&base.join("tampered")).is_err());
    assert_eq!(fs::read(&file).unwrap(), b"user edit");

    let mut w = create("undo-mismatch");
    fs::write(w.dir().join("example.txt"), "approved").unwrap();
    w.apply(&w.preview().unwrap().0).unwrap();
    fs::write(&file, "later edit").unwrap();
    assert_eq!(w.undo().unwrap_err(), CONFLICT);
    assert_eq!(fs::read(&file).unwrap(), b"later edit");

    let mut w = create("index-mismatch");
    fs::write(w.dir().join("example.txt"), "proposal").unwrap();
    let key = w.preview().unwrap().0;
    fs::write(&index, "different staging").unwrap();
    assert_eq!(w.apply(&key).unwrap_err(), "REPOSITORY_CHANGED");
    assert_eq!(fs::read(&file).unwrap(), b"later edit");
    assert_eq!(fs::read(&index).unwrap(), b"different staging");
}

fn project_file_operations(root: &Path, private: &Path) {
    fs::create_dir(private).unwrap();
    let command =
        |args: &[&str]| project_files(root, private, args, |s| s.contains("private payload"));
    let act = |kind: &str, from: &str, to: &str| {
        let raw = command(&["plan", kind, from, to]).unwrap();
        let stamp = raw.lines().next().unwrap();
        let id = command(&["apply", kind, from, to, stamp]).unwrap();
        assert!(command(&["apply", kind, from, to, stamp]).is_err());
        let detail = command(&["inspect", &id]).unwrap();
        (id, detail.lines().next().unwrap().to_owned())
    };
    let undo = |(id, stamp): &(String, String)| command(&["undo", id, stamp]);
    fs::create_dir_all(root.join("Art/icons")).unwrap();
    let source = root.join("new.png");
    let target = root.join("Art/icons/logo.png");
    let before = b"\x89PNG\r\n\x1a\nbefore";
    let after = b"\x89PNG\r\n\x1a\nafter";
    fs::write(&source, b"\x89PNG\r\n\x1a\nprivate payload").unwrap();
    assert!(command(&["plan", "binary", "new.png", "new-copy.png"]).is_err());
    fs::write(&source, after).unwrap();
    fs::write(&target, before).unwrap();
    assert!(command(&["plan", "move", "Art", "Art/new"]).is_err());
    assert!(command(&["plan", "move", "Art", "../new"]).is_err());
    assert!(command(&["plan", "move", "Art", "new.png"]).is_err());
    assert!(command(&["plan", "remove", ".env", ""]).is_err());
    let raw = command(&["plan", "binary", "new.png", "Art/icons/logo.png"]).unwrap();
    fs::write(&source, b"MZ\x00").unwrap();
    assert!(
        command(&[
            "apply",
            "binary",
            "new.png",
            "Art/icons/logo.png",
            raw.lines().next().unwrap()
        ])
        .is_err()
    );
    fs::write(&source, after).unwrap();
    let receipt = act("binary", "new.png", "Art/icons/logo.png");
    assert_eq!(fs::read(&source).unwrap(), after);
    assert_eq!(fs::read(&target).unwrap(), after);
    undo(&receipt).unwrap();
    assert!(undo(&receipt).is_err());
    assert_eq!(fs::read(&target).unwrap(), before);
    let deleted = act("remove", "Art/icons/logo.png", "");
    assert!(!target.exists());
    undo(&deleted).unwrap();
    assert_eq!(fs::read(&target).unwrap(), before);
    let renamed = act("move", "new.png", "NEW.png");
    assert_eq!(
        command(&["mapping", &renamed.0]).unwrap(),
        "new.png\tNEW.png"
    );
    assert!(
        fs::canonicalize(root.join("NEW.png"))
            .unwrap()
            .ends_with("NEW.png")
    );
    undo(&renamed).unwrap();
    assert_eq!(
        command(&["mapping", &renamed.0]).unwrap(),
        "NEW.png\tnew.png"
    );
    assert!(fs::canonicalize(&source).unwrap().ends_with("new.png"));
    let folder = act("move", "Art", "art");
    assert!(
        fs::canonicalize(root.join("art/icons/logo.png"))
            .unwrap()
            .ends_with("art/icons/logo.png")
    );
    undo(&folder).unwrap();
    let moved = act("move", "Art", "Archive");
    let destination = root.join("Archive/icons/logo.png");
    assert!(destination.exists() && !target.exists());
    undo(&moved).unwrap();
    assert!(target.exists() && !destination.exists());
    let moved = act("move", "Art", "Archive");
    fs::write(&destination, after).unwrap();
    assert!(undo(&moved).is_err());
    assert_eq!(fs::read(&destination).unwrap(), after);
    assert_eq!(command(&["list"]).unwrap().lines().count(), 6);
    let folders = act("mkdir", "", "src/archive/v2");
    assert!(root.join("src/archive/v2").is_dir());
    assert!(command(&["plan", "mkdir", "", "src/archive"]).is_err());
    let child = root.join("src/archive/keep.txt");
    fs::write(&child, "preserve").unwrap();
    assert!(undo(&folders).is_err());
    assert!(root.join("src/archive/v2").is_dir());
    fs::remove_file(&child).unwrap();
    undo(&folders).unwrap();
    assert!(!root.join("src/archive").exists());
}
