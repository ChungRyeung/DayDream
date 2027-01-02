use super::*;

struct TestDir(PathBuf);
impl TestDir {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("dd-editor-{}", nonce().unwrap()));
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("source.py"), "pass\n").unwrap();
        fs::write(dir.join("test_source.py"), "assert True\n").unwrap();
        Self(dir)
    }
}
impl Drop for TestDir {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

#[test]
fn manual_submission_is_local_and_keeps_original_untouched() {
    let tmp = TestDir::new();
    let root = tmp.0.to_str().unwrap();
    let mut edit = Selection {
        file: "source.py".into(),
        hash: String::new(),
        body: "print(42)\n".into(),
        files: vec!["source.py".into()],
        tests: vec![],
    };
    for checked in [false, true] {
        if checked {
            edit.tests.push("test_source.py".into());
        }
        let flow = manual(root, &edit).unwrap();
        let mut r = Run::create(
            tmp.0
                .with_file_name(format!("dd-test-editor-{}", nonce().unwrap())),
            flow,
            String::new(),
        )
        .unwrap();
        let dir = TestDir(r.folder().into());
        let a = r.attempt("editor").unwrap().to_owned();
        assert!(!r.shareable());
        assert!(r.call(Path::new(""), "generate", &["editor", &a]).is_err());
        r.call(
            Path::new(""),
            "edit",
            &["editor", &edit.file, &edit.body, &a],
        )
        .unwrap();
        r.call(Path::new(""), "complete", &["editor", "update", &a])
            .unwrap();
        assert_eq!(r.state(), if checked { "ready" } else { "completed" });
        if checked {
            let b = r.attempt("check").unwrap().to_owned();
            assert!(
                r.call(Path::new(""), "complete", &["check", "manual", &b])
                    .is_err()
            );
        }
        assert_eq!(
            image(&tmp.0, &edit.file).unwrap().as_deref(),
            Some("pass\n")
        );
        assert_eq!(r.workspace().read_selected(&edit.file).unwrap(), edit.body);
        drop(r);
        drop(dir);
    }
}
#[test]
fn independent_git_has_only_selected_index_and_no_history() {
    if jobs::resolve("git.exe").is_err() {
        return;
    }
    let tmp = TestDir::new();
    let target = tmp.0.join("branch");
    let data = vec![("a/b.py".to_string(), "def f(): pass\n".to_string())];
    create_new(&target, &data, "feature").unwrap();
    assert_eq!(indexed(&target, "a/b.py").unwrap(), Some(data[0].1.clone()));
    assert_eq!(head(&target).unwrap(), None);
    assert!(create_new(&target, &data, "another").is_err());
    assert!(image(&tmp.0, "../outside").is_err());
}
