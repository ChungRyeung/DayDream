//! Explicit local discovery of declarations only. Keep pins during directory
//! enumeration. Do not read provider settings or load plugin code. Registration
//! still requires inspect + explicit approval of the displayed content hash.
use super::*;
use std::collections::BTreeMap;

pub(super) fn path_key(path: &str) -> String {
    if cfg!(windows) {
        path.to_lowercase()
    } else {
        path.to_owned()
    }
}

#[derive(Default)]
pub(super) struct Inventory {
    pub(super) rows: BTreeMap<String, String>,
    pub(super) bundles_only: bool,
    scanned: usize,
    pub(super) partial: bool,
}
impl Inventory {
    fn dirs(&mut self, parent: &Path) -> Vec<PathBuf> {
        self.entries(parent, true)
    }
    fn entries(&mut self, parent: &Path, directories: bool) -> Vec<PathBuf> {
        if self.scanned >= 512 || self.rows.len() >= 256 {
            self.partial = true;
            return vec![];
        }
        self.scanned += 1;
        let Ok((_dir, _pins)) = ntfs::pin_parent(parent.join("list").to_str().unwrap_or("")) else {
            return vec![];
        };
        let Ok(items) = fs::read_dir(parent) else {
            return vec![];
        };
        let mut paths = vec![];
        for (index, item) in items.take(257).enumerate() {
            if index >= 256 || paths.len() >= 128 {
                self.partial = true;
                break;
            }
            let Ok(item) = item else {
                self.partial = true;
                continue;
            };
            if item
                .file_type()
                .is_ok_and(|f| if directories { f.is_dir() } else { f.is_file() })
                && item.file_name().to_str().is_some_and(name)
            {
                paths.push(item.path());
            }
        }
        paths.sort();
        paths
    }
    pub(super) fn candidate(&mut self, kind: &str, label: &str, key: &str, path: PathBuf) {
        if self.rows.len() >= 256 {
            self.partial = true;
            return;
        }
        let Some(p) = path.to_str() else { return };
        if p.len() > 1024
            || p.chars().any(hidden)
            || p.contains(['\r', '\n', '\t'])
            || dd_pty::looks_secret(p)
            || !name(key)
        {
            return;
        }
        let Ok((_dir, _pins)) = ntfs::pin_parent(p) else {
            return;
        };
        // Inspect directory metadata only. Offline placeholders, links and
        // oversized candidates should never be opened for discovery.
        if fs::symlink_metadata(&path).is_ok_and(|m| super::admissible(&m) && m.len() <= LIMIT) {
            self.rows
                .entry(path_key(p))
                .or_insert_with(|| format!("{kind}\t{label}\t{key}\t{p}"));
        }
    }
    pub(super) fn skills(&mut self, label: &str, path: &Path) {
        for d in self.dirs(path) {
            if let Some(key) = d.file_name().and_then(|v| v.to_str()) {
                self.candidate("skill", label, key, d.join("SKILL.md"));
            }
        }
    }
    pub(super) fn documents(&mut self, label: &str, folder: &Path) {
        for path in self.entries(folder, false) {
            let Some(key) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            if key.to_ascii_lowercase().ends_with(".md") {
                self.candidate("context", label, key, path.clone())
            }
        }
    }
    pub(super) fn hooks(&mut self, label: &str, folder: &Path) {
        for path in self.entries(folder, false) {
            let Some(key) = path.file_name().and_then(|s| s.to_str()) else {
                continue;
            };
            let lower = key.to_ascii_lowercase();
            if lower == "hooks.json"
                || lower.ends_with(".hooks.json")
                || matches!(
                    lower.rsplit_once('.').map(|(_, ext)| ext),
                    Some("py" | "ps1" | "sh" | "bat" | "cmd" | "js" | "mjs" | "cjs")
                )
            {
                self.candidate("hook", label, key, path.clone())
            }
        }
    }
    fn bundle(&mut self, label: &str, folder: &Path) {
        if self.bundles_only {
            for candidate in super::plugin::MANIFESTS {
                self.candidate("plugin", label, "manifest", folder.join(candidate));
            }
            return;
        }
        self.skills(label, &folder.join("skills"));
        self.documents(&format!("{label} · 에이전트 문서"), &folder.join("agents"));
        self.documents(&format!("{label} · 명령 문서"), &folder.join("commands"));
        self.hooks(label, &folder.join("hooks"));
        self.candidate("hook", label, "hooks.json", folder.join("hooks.json"));
        for key in ["AGENTS.md", "CLAUDE.md", "GEMINI.md"] {
            self.candidate("context", label, key, folder.join(key));
        }
    }
    fn scan(&mut self, root: &Path, project: bool) {
        let scope = if project { "프로젝트" } else { "개인" };
        if self.bundles_only {
            if project {
                self.bundle("프로젝트", root);
            }
        } else {
            self.candidate(
                "hook",
                &format!("{scope} · agents"),
                "agents-hooks",
                root.join(".agents").join("hooks.json"),
            );
            for tool in ["agents", "codex", "claude", "gemini"] {
                let label = format!("{scope} · {tool}");
                let folder = root.join(format!(".{tool}"));
                self.skills(&label, &folder.join("skills"));
                if tool == "codex" {
                    self.skills(&label, &folder.join("skills").join(".system"));
                }
                if tool != "agents" {
                    self.candidate(
                        "hook",
                        &label,
                        &format!("{tool}-hooks"),
                        folder.join("hooks.json"),
                    );
                    self.hooks(&label, &folder.join("hooks"));
                    self.documents(&format!("{label} · 에이전트 문서"), &folder.join("agents"));
                    self.documents(&format!("{label} · 명령 문서"), &folder.join("commands"));
                }
                if matches!(tool, "claude" | "gemini") {
                    for key in ["settings.json", "settings.local.json"] {
                        if tool == "gemini" && key != "settings.json" {
                            continue;
                        }
                        self.candidate(
                            "hook",
                            &format!("{label} · 훅 설정 후보"),
                            &format!("{tool}-{key}"),
                            folder.join(key),
                        );
                    }
                }
                let context = match tool {
                    "agents" => "AGENTS.md",
                    "claude" => "CLAUDE.md",
                    "gemini" => "GEMINI.md",
                    _ => continue,
                };
                let file = if project {
                    root.join(context)
                } else if tool == "agents" {
                    root.join(".codex").join(context)
                } else {
                    folder.join(context)
                };
                self.candidate("context", &label, context, file);
            }
        }
        for bundle in self.dirs(&root.join(".daydream").join("plugins")) {
            if let Some(key) = bundle.file_name().and_then(|v| v.to_str()) {
                self.bundle(&format!("{scope} · DayDream 플러그인 {key}"), &bundle);
            }
        }
    }
    fn plugins(&mut self, home: &Path) {
        for tool in ["codex", "claude"] {
            let cache = home.join(format!(".{tool}")).join("plugins").join("cache");
            for provider in self.dirs(&cache) {
                for plugin in self.dirs(&provider) {
                    for version in self.dirs(&plugin) {
                        let rel = version.strip_prefix(&cache).unwrap_or(&version);
                        let label = format!("{tool} · 플러그인 {}", rel.display());
                        self.bundle(&label, &version);
                    }
                }
            }
        }
        for bundle in self.dirs(&home.join(".gemini").join("extensions")) {
            if let Some(key) = bundle.file_name().and_then(|v| v.to_str()) {
                self.bundle(&format!("gemini · 플러그인 {key}"), &bundle);
            }
        }
    }
}

pub(super) fn with_roots(
    project: Option<&str>,
    bundles_only: bool,
    roots: &[PathBuf],
) -> Result<String> {
    let mut found = Inventory {
        bundles_only,
        ..Inventory::default()
    };
    if let Some(folder) = project.filter(|s| !s.is_empty()) {
        let path = Path::new(folder);
        let _pin = ntfs::pin_parent(path.join("list").to_str().ok_or(PATH)?).map_err(|_| PATH)?;
        found.scan(path, true);
    }
    for folder in roots {
        if bundles_only {
            found.bundle("사용자 등록", folder);
        } else {
            if let Some(label) = folder.file_name().and_then(|v| v.to_str()) {
                found.candidate("skill", "사용자 등록", label, folder.join("SKILL.md"));
            }
            found.skills("사용자 등록", folder);
            found.skills("사용자 등록", &folder.join("skills"));
            found.hooks("사용자 등록", &folder.join("hooks"));
        }
    }
    if let Some(home) =
        std::env::var_os(if cfg!(windows) { "USERPROFILE" } else { "HOME" }).map(PathBuf::from)
    {
        if !home.is_absolute() {
            return Err(PATH.into());
        }
        found.scan(&home, false);
        found.plugins(&home);
    }
    let mut rows: Vec<_> = found.rows.into_values().collect();
    if found.partial {
        rows.push("PARTIAL".into())
    }
    Ok(rows.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn candidates_are_not_registered_or_loaded() {
        let base = std::env::temp_dir().join(crate::nonce().unwrap());
        let files = [
            ".codex/plugins/cache/owner/plug/1.2.3/skills/unit/SKILL.md",
            ".agents/skills/fix/SKILL.md",
            ".claude/hooks.json",
            r"CLAUDE.md",
            ".codex/plugins/cache/owner/plug/1.2.3/scripts/SKILL.md",
            ".codex/auth.json",
        ];
        for file in files {
            let p = base.join(file.replace('/', std::path::MAIN_SEPARATOR_STR));
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(p, b"never include contents").unwrap();
        }
        let mut i = Inventory::default();
        i.scan(&base, true);
        i.plugins(&base);
        assert_eq!(i.rows.len(), 4);
        assert!(i.rows.values().any(
            |line| line.replace('\\', "/").contains("plug/1.2.3") && line.contains("\tunit\t")
        ));
        assert!(
            !i.rows
                .values()
                .any(|line| line.contains("never include contents") || line.contains("auth.json"))
        );
        assert!(!base.join("resources.json").exists());
        fs::remove_dir_all(&base).unwrap();
    }
    #[test]
    fn plugin_commands_are_text_and_hook_scripts_need_separate_review() {
        let base = std::env::temp_dir().join(crate::nonce().unwrap());
        let catalog = base.join("catalog");
        fs::create_dir_all(&catalog).unwrap();
        let plugin = base.join(
            ".claude/plugins/cache/lab/utils/2.0".replace('/', std::path::MAIN_SEPARATOR_STR),
        );
        let mut inventory = Inventory::default();
        let script = plugin.join("hooks/review.py".replace('/', std::path::MAIN_SEPARATOR_STR));
        let settings =
            base.join(".claude/settings.json".replace('/', std::path::MAIN_SEPARATOR_STR));
        let context =
            plugin.join("commands/explain.md".replace('/', std::path::MAIN_SEPARATOR_STR));
        for (path, text) in [
            (script.clone(), "raise RuntimeError('do not run')"),
            (
                settings.clone(),
                r#"{"unrelated":"private-field","hooks":{"onStart":[]}}"#,
            ),
            (context.clone(), "Explain this selection"),
            (
                plugin.join("agents/qa.md".replace('/', std::path::MAIN_SEPARATOR_STR)),
                "Review this selection",
            ),
            (
                plugin.join("hooks/hooks.json".replace('/', std::path::MAIN_SEPARATOR_STR)),
                r#"{"hooks":{}}"#,
            ),
            (
                plugin.join("scripts/side-effect.py".replace('/', std::path::MAIN_SEPARATOR_STR)),
                "do not load",
            ),
            (
                plugin.join("hooks/bad.exe".replace('/', std::path::MAIN_SEPARATOR_STR)),
                "unsupported",
            ),
            (
                base.join(
                    ".gemini/extensions/demo/GEMINI.md".replace('/', std::path::MAIN_SEPARATOR_STR),
                ),
                "rules",
            ),
            (
                base.join(
                    ".daydream/plugins/demo/hooks/check.ps1"
                        .replace('/', std::path::MAIN_SEPARATOR_STR),
                ),
                "throw 'do not run'",
            ),
        ] {
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, text).unwrap();
        }
        inventory.scan(&base, true);
        inventory.plugins(&base);
        let list = inventory.rows.into_values().collect::<Vec<_>>();
        assert_eq!(list.len(), 7, "{list:?}");
        assert!(!list.iter().any(|s| s.contains("side-effect")
            || s.contains("bad.exe")
            || s.contains("private-field")));
        let add = |kind: &str, id: &str, path: &Path| {
            let data = inspect(&catalog, path).unwrap();
            command(
                &catalog,
                "resource",
                &["add", kind, id, path.to_str().unwrap(), &data.digest],
            )
        };
        assert!(
            !inspect(&catalog, &settings)
                .unwrap()
                .text
                .contains("private-field")
        );
        let cfg = add("hook", "settings", &settings).unwrap();
        assert!(super::super::script(&catalog, &cfg).is_err());
        let doc = add("context", "explain", &context).unwrap();
        assert_eq!(
            resolve(&catalog, "context", &doc).unwrap(),
            "Explain this selection"
        );
        assert!(add("context", "review", &script).is_err());
        let key = add("hook", "review", &script).unwrap();
        assert!(resolve(&catalog, "hook", &key).is_err());
        assert_eq!(super::super::script(&catalog, &key).unwrap().0, "py");
        fs::write(&script, "updated").unwrap();
        assert_eq!(super::super::script(&catalog, &key).unwrap_err(), CHANGED);
        fs::remove_dir_all(&base).unwrap();
    }
}
