use super::*;

struct Temp(PathBuf);
impl Temp {
    fn make() -> Self {
        let p = std::env::temp_dir().join(format!("dd-{}", crate::nonce().unwrap()));
        fs::create_dir(&p).unwrap();
        fs::create_dir(p.join("catalog")).unwrap();
        Self(p)
    }
    fn cmd(&self, args: &[&str]) -> Result<String> {
        command(&self.0.join("catalog"), "resource", args)
    }
    fn write(&self, file: &str, content: &str) -> String {
        let p = self
            .0
            .join(file.replace('\\', std::path::MAIN_SEPARATOR_STR));
        fs::write(&p, content).unwrap();
        p.to_str().unwrap().to_string()
    }
}
impl Drop for Temp {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
#[test]
fn skill_versions_never_rewrite_source_and_limit_search_roots() {
    let t = Temp::make();
    let file = t.write("SKILL.md", "Old version");
    let inspect = t.cmd(&["inspect", &file]).unwrap();
    let old = inspect.lines().next().unwrap();
    let key = t.cmd(&["add", "skill", "team", &file, old]).unwrap();
    let roots = t.cmd(&["root-add", t.0.to_str().unwrap()]).unwrap();
    assert!(roots.contains("dd-"));
    assert_eq!(
        t.cmd(&["root-remove", t.0.to_str().unwrap()]).unwrap(),
        "[]"
    );
    t.write("SKILL.md", "New version");
    let compare = t.cmd(&["versions", &key]).unwrap();
    assert!(compare.contains("Old version") && compare.contains("New version"));
    let inspect = t.cmd(&["inspect", &file]).unwrap();
    let latest = t
        .cmd(&["approve-current", &key, inspect.lines().next().unwrap()])
        .unwrap();
    assert!(t.cmd(&["show", "skill", &key]).is_err());
    assert_eq!(t.cmd(&["restore", &latest, old]).unwrap(), key);
    assert_eq!(t.cmd(&["show", "skill", &key]).unwrap(), "Old version");
    assert_eq!(fs::read_to_string(file).unwrap(), "New version");
    assert!(t.cmd(&["restore", &latest, old]).is_err());
}
#[test]
fn pc_pins_and_revocation() {
    let t = Temp::make();
    let base = t.0.join("catalog");
    let file = t.write("SKILL.md", "Review local changes.\r\n");
    let data = t.cmd(&["inspect", &file]).unwrap();
    let (digest, text) = data.split_once('\n').unwrap();
    assert_eq!(text, "Review local changes.\r\n");
    assert!(
        t.cmd(&["add", "skill", "review", &file, &"0".repeat(64)])
            .is_err()
    );
    let pin = t.cmd(&["add", "skill", "review", &file, digest]).unwrap();
    assert_eq!(binding(&base, "skill", "review").unwrap(), pin);
    assert_eq!(resolve(&base, "skill", &pin).unwrap(), text);
    assert!(resolve(&base, "context", "review").is_err());
    let list = t.cmd(&["list"]).unwrap();
    assert!(list.ends_with("approved"));
    assert!(!list.contains(&file));
    t.write("SKILL.md", "New content");
    assert!(t.cmd(&["list"]).unwrap().ends_with("review-required"));
    assert_eq!(resolve(&base, "skill", &pin).unwrap_err(), CHANGED);
    t.cmd(&["remove", "skill", "review"]).unwrap();
    let update = t.cmd(&["inspect", &file]).unwrap();
    let new = t
        .cmd(&[
            "add",
            "skill",
            "review",
            &file,
            update.lines().next().unwrap(),
        ])
        .unwrap();
    assert!(resolve(&base, "skill", &pin).is_err());
    assert_eq!(resolve(&base, "skill", &new).unwrap(), "New content");
    t.cmd(&["remove", "skill", "review"]).unwrap();
    assert!(resolve(&base, "skill", &new).is_err());
}
#[test]
fn no_command_or_settings_leak() {
    let t = Temp::make();
    let settings = t.write(
        "settings.json",
        r#"{"private":"hidden","hooks":{"onSave":"echo hello"}}"#,
    );
    let data = t.cmd(&["inspect", &settings]).unwrap();
    assert!(!data.contains("hidden"));
    assert!(data.contains("onSave"));
    let digest = data.lines().next().unwrap();
    assert!(
        t.cmd(&["add", "context", "inspect", &settings, digest])
            .is_err()
    );
    let key = t
        .cmd(&["add", "hook", "inspect", &settings, digest])
        .unwrap();
    assert!(
        t.cmd(&["show", "hook", &key])
            .unwrap()
            .contains("echo hello")
    );
    assert!(resolve(&t.0.join("catalog"), "hook", &key).is_err());
    assert!(t.cmd(&["run", "hook", &key]).is_err());
    let path = t.write("example.ps1", "Write-Output 'hello'");
    assert!(t.cmd(&["inspect", &path]).is_ok());
}
#[test]
fn deny_special_files_and_secrets() {
    let t = Temp::make();
    for (name, text) in [
        ("credentials.txt", "data"),
        ("auth.json", "{}"),
        (".env.md", "a"),
        ("test.txt", "API_KEY=abcdefgh"),
        ("bad.md", "bad\u{1b}[2J"),
        ("spoof.md", "abc\u{202e}def"),
        ("a.bin", "data"),
        ("binary.txt", "x\0y"),
    ] {
        let p = t.write(name, text);
        assert!(t.cmd(&["inspect", &p]).is_err());
    }
    let private = t.write("catalog\\note.txt", "private");
    assert!(t.cmd(&["inspect", &private]).is_err());
    assert!(!ordinary(0x20, 2));
    assert!(!ordinary(0x420, 1));
    assert!(ordinary(0x20, 1));
    assert!(t.cmd(&["inspect", "..\\foo.txt"]).is_err());
}

#[test]
fn declarations_only_register_reviewed_files_and_revocation_applies_to_existing_refs() {
    let t = Temp::make();
    let base = t.0.join("catalog");
    let plugin = t.0.join(".daydream").join("plugins").join("sample");
    fs::create_dir_all(plugin.join("guides")).unwrap();
    fs::create_dir_all(plugin.join("checks")).unwrap();
    let memo = t.write(r".daydream\plugins\sample\guides\build.md", "read only");
    let hook = t.write(
        r".daydream\plugins\sample\checks\test.py",
        "raise RuntimeError('do not run')",
    );
    let other = t.write(r".daydream\plugins\sample\other.md", "unknown");
    let manifest=t.write(r".daydream\plugins\sample\daydream-plugin.json",r#"{"resources":[{"type":"command","name":"build","path":"guides/build.md"},{"type":"hook","path":"checks/test.py"}],"postInstall":"private never executed"}"#);
    let list = t.cmd(&["bundles", t.0.to_str().unwrap()]).unwrap();
    assert!(list.contains(&manifest));
    let rows = t.cmd(&["bundle", &manifest]).unwrap();
    assert!(rows.contains(&memo) && rows.contains(&hook));
    assert!(!rows.contains("private") && !rows.contains("RuntimeError") && !rows.contains(&other));
    let md = rows.lines().next().unwrap();
    let add = |k: &str, id: &str, path: &str| {
        let data = t.cmd(&["inspect", path]).unwrap();
        t.cmd(&[
            "plugin-add",
            k,
            id,
            path,
            data.lines().next().unwrap(),
            &manifest,
            md,
        ])
    };
    assert!(t.cmd(&["list"]).unwrap().is_empty());
    assert!(add("context", "other", &other).is_err());
    assert!(add("context", "bad", &hook).is_err());
    let command = add("context", "build", &memo).unwrap();
    let script_ref = add("hook", "check", &hook).unwrap();
    assert!(
        t.cmd(&["audit", "context", &command])
            .unwrap()
            .contains(&manifest)
    );
    assert_eq!(resolve(&base, "context", &command).unwrap(), "read only");
    t.cmd(&["disable", "context", &command]).unwrap();
    assert!(t.cmd(&["list"]).unwrap().contains("disabled"));
    assert!(resolve(&base, "context", &command).is_err());
    assert!(binding(&base, "context", &command).is_err());
    assert_eq!(script(&base, &script_ref).unwrap().0, "py");
    t.cmd(&["disable", "hook", &script_ref]).unwrap();
    assert!(script(&base, &script_ref).is_err());
    t.cmd(&["enable", "context", &command]).unwrap();
    assert!(resolve(&base, "context", &command).is_ok());
    fs::write(&manifest, "{}").unwrap();
    assert_eq!(resolve(&base, "context", &command).unwrap_err(), CHANGED);
    assert!(t.cmd(&["enable", "hook", &script_ref]).is_err());
}

#[test]
fn plugin_paths_cannot_escape_and_inline_commands_are_never_materials() {
    let t = Temp::make();
    let m = t.write("plugin.json", "{}");
    for p in [
        "../rules.md",
        "/rules.md",
        "https://example.invalid/hook.cmd",
        "C:\\rules.md",
        "rules.md:hidden",
        "macro/$env:HOME/file.md",
        ".ssh/test.md",
        "a/../b.md",
    ] {
        fs::write(&m, serde_json::json!({"commands":[p]}).to_string()).unwrap();
        assert!(t.cmd(&["bundle", &m]).is_err(), "{p}");
    }
    let path = t.write("guide.md", "doc");
    fs::create_dir(t.0.join(".claude-plugin")).unwrap();
    let m = t.write(
        r".claude-plugin\plugin.json",
        r#"{"commands":["./guide.md"],"hooks":{"onStart":"echo private"}} "#,
    );
    let list = t.cmd(&["bundle", &m]).unwrap();
    assert!(list.contains(&path) && !list.contains("private"));
}
