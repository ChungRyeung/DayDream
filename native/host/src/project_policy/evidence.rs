//! Pin only explicitly selected data. Configs and shared references are
//! re-read for every permission-sensitive operation, never loaded as code.
use super::*;
use std::{collections::HashSet, io::Write};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, Default)]
pub(super) struct Evidence {
    shared_identity: Option<String>,
    refs: BTreeMap<String, String>,
    pub(super) configs: BTreeMap<String, String>,
}
fn valid(path: &str) -> bool {
    !path.is_empty()
        && path.len() <= 512
        && !path.contains(['\\', ':', '*', '?', '<', '>', '|', '"', '~'])
        && !path
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        && !dd_pty::looks_secret(path)
        && path.split('/').all(|p| {
            !p.is_empty() && !p.ends_with([' ', '.']) && p.trim() == p && !p.starts_with('.')
        })
}
fn config(path: &str) -> bool {
    let lower = path.rsplit('/').next().unwrap_or("").to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "daydream.check.json"
            | "package.json"
            | "package-lock.json"
            | "pyproject.toml"
            | "cargo.toml"
            | "cargo.lock"
            | "go.mod"
            | "go.sum"
            | "pnpm-lock.yaml"
            | "pnpm-workspace.yaml"
            | "yarn.lock"
    ) || ((lower.starts_with("tsconfig") || lower.starts_with("jsconfig"))
        && lower.ends_with(".json"))
        || (lower.starts_with("requirements") && lower.ends_with(".txt"))
}
fn controls(values: &mut [String], max: usize, refs: bool, star: bool) -> Result<()> {
    if values.len() > max {
        return Err(INVALID.into());
    }
    if star && values.len() == 1 && values[0] == "*" {
        return Ok(());
    }
    let mut known = HashSet::new();
    for p in values.iter_mut() {
        *p = p.trim().replace('\\', "/");
        let name = if refs {
            p.strip_prefix("repo:").unwrap_or(p)
        } else {
            p
        };
        if !valid(name) || !known.insert(name.to_lowercase()) {
            return Err(BAD_FILE.into());
        }
    }
    values.sort();
    Ok(())
}
fn infer(path: &str) -> Option<&'static str> {
    let lowercase = path.to_ascii_lowercase();
    let name = lowercase.rsplit('/').next()?;
    if name.ends_with(".py") && (name.starts_with("test_") || name.ends_with("_test.py")) {
        return Some("pytest");
    }
    if name.ends_with(".rs") {
        return Some("cargo");
    }
    let (base, ext) = name.rsplit_once('.')?;
    if matches!(ext, "js" | "mjs" | "cjs" | "ts" | "mts" | "cts")
        && (base.ends_with(".spec") || base.ends_with(".test"))
    {
        return Some(
            if lowercase.split('/').any(|p| p == "vitest") || base.contains(".vitest.") {
                "vitest"
            } else {
                "node"
            },
        );
    }
    None
}
pub(super) fn normalize(p: &mut Policy) -> Result<()> {
    if !matches!(p.worktree.as_str(), "default" | "independent" | "private")
        || !matches!(p.packages.as_str(), "none" | "selected")
        || (p.files.is_empty() && p.operations.is_empty())
    {
        return Err(INVALID.into());
    }
    controls(&mut p.files, 32, false, false)?;
    controls(&mut p.tests, 8, false, false)?;
    controls(&mut p.operations, 32, false, false)?;
    controls(&mut p.write_paths, 72, false, true)?;
    controls(&mut p.send_paths, 72, false, true)?;
    controls(&mut p.refs, 12, true, false)?;
    let mut paths = HashSet::new();
    for path in p.files.iter().chain(&p.tests).chain(&p.operations) {
        if !paths.insert(path.to_lowercase())
            || (p.stage_refs && path.to_lowercase().split('/').next() == Some("daydream-shared"))
        {
            return Err(INVALID.into());
        }
    }
    if p.write_paths.iter().chain(&p.send_paths).any(|path| {
        path != "*"
            && !p.files.contains(path)
            && !p.tests.contains(path)
            && !p.operations.contains(path)
    }) {
        return Err(INVALID.into());
    }
    for s in p.files.iter().filter(|s| config(s)) {
        if !p.configs.contains(s) {
            p.configs.push(s.clone())
        }
    }
    controls(&mut p.configs, 32, false, false)?;
    if p.configs.iter().any(|s| !p.files.contains(s)) {
        return Err("PROJECT_CONFIG_NOT_SELECTED".into());
    }
    if p.packages == "selected"
        && !p.configs.iter().any(|s| {
            let name = s.rsplit('/').next().unwrap_or("");
            matches!(
                name,
                "package-lock.json" | "Cargo.lock" | "go.sum" | "pnpm-lock.yaml" | "yarn.lock"
            ) || name.starts_with("requirements") && name.ends_with(".txt")
        })
    {
        return Err("PROJECT_LOCK_REQUIRED".into());
    }
    if p.runner == "auto" {
        p.runner = match p.tests.first() {
            None => "none",
            Some(first) => infer(first).ok_or(RUNNER)?,
        }
        .to_owned();
    }
    if !matches!(
        p.runner.as_str(),
        "none" | "python" | "node" | "pytest" | "vitest" | "cargo"
    ) || p.tests.is_empty() != (p.runner == "none")
        || p.tests.iter().any(|s| match infer(s) {
            Some(r) => p.runner != r && !(r == "pytest" && p.runner == "python"),
            None => true,
        })
    {
        return Err(RUNNER.into());
    }
    if p.stage_refs && (p.refs.is_empty() || p.runner != "node" || !p.local_only) {
        return Err("OFFLINE_CHECK_REQUIRED".into());
    }
    Ok(())
}
pub(super) fn repo_refs(root: &Path) -> Result<(PathBuf, Vec<String>)> {
    let git = root
        .ancestors()
        .find(|p| p.join(".git").exists())
        .ok_or("GIT_REQUIRED")?;
    if git == root || !fs::symlink_metadata(git.join(".git")).is_ok_and(|m| m.is_dir()) {
        return Err("GIT_SUBPROJECT_REQUIRED".into());
    }
    let _ = folder(git.to_str().ok_or(BAD_FILE)?)?;
    let raw = crate::project::git(git, &["ls-files", "--cached", "-z"])?;
    let mut files = vec![];
    for p in std::str::from_utf8(&raw).map_err(|_| BAD_FILE)?.split('\0') {
        if !valid(p) || git.join(p).starts_with(root) {
            continue;
        }
        if config(p)
            || matches!(
                p.rsplit('.').next(),
                Some(
                    "js" | "ts"
                        | "py"
                        | "rs"
                        | "mjs"
                        | "cjs"
                        | "go"
                        | "java"
                        | "json"
                        | "html"
                        | "css"
                        | "md"
                        | "txt"
                        | "tsx"
                        | "jsx"
                        | "toml"
                        | "yaml"
                        | "yml"
                )
            )
        {
            files.push(format!("repo:{p}"))
        }
    }
    Ok((git.to_owned(), files))
}
pub(super) fn image(root: &Path, name: &str) -> Result<Vec<u8>> {
    let bytes = Workspace::policy_image(root, name)?.ok_or("PROJECT_FILE_MISSING")?;
    if dd_pty::looks_secret(std::str::from_utf8(&bytes).map_err(|_| BAD_FILE)?) {
        return Err("PROJECT_SECRET_BLOCKED".into());
    }
    Ok(bytes)
}
pub(super) fn inspect(root: &Path, p: &Policy) -> Result<(Evidence, BTreeMap<String, String>)> {
    let mut selected = BTreeMap::new();
    for path in p.files.iter().chain(&p.tests) {
        selected.insert(path.clone(), digest(&image(root, path)?)?);
    }
    for path in &p.operations {
        if Workspace::policy_image(root, path)?.is_some() {
            return Err("DESTINATION_EXISTS".into());
        }
        selected.insert(path.clone(), "absent".into());
    }
    let (evidence, _) = pinned(root, p)?;
    Ok((evidence, selected))
}
pub(super) fn pinned(root: &Path, p: &Policy) -> Result<(Evidence, BTreeMap<String, Vec<u8>>)> {
    let mut evidence = Evidence::default();
    let mut contents = BTreeMap::new();
    for name in &p.configs {
        evidence
            .configs
            .insert(name.clone(), digest(&image(root, name)?)?);
    }
    let mut count = 0;
    let parent = if p.refs.iter().any(|s| s.starts_with("repo:")) {
        let (git, names) = repo_refs(root)?;
        evidence.shared_identity = Some(folder(git.to_str().ok_or(BAD_FILE)?)?.1);
        Some((git, names))
    } else {
        None
    };
    for name in &p.refs {
        let bytes = if let Some(path) = name.strip_prefix("repo:") {
            let (git, names) = parent.as_ref().ok_or(BAD_FILE)?;
            if !names.contains(name) {
                return Err("SHARED_REFERENCE_UNAVAILABLE".into());
            }
            image(git, path)?
        } else {
            if p.files.contains(name) || p.tests.contains(name) || p.operations.contains(name) {
                return Err(INVALID.into());
            }
            image(root, name)?
        };
        count += bytes.len();
        if count > 128 * 1024 {
            return Err("SHARED_REFERENCE_LIMIT".into());
        }
        evidence.refs.insert(name.clone(), digest(&bytes)?);
        contents.insert(name.clone(), bytes);
    }
    Ok((evidence, contents))
}
pub(super) fn stage(target: &Path, refs: BTreeMap<String, Vec<u8>>) -> Result<()> {
    // The checker has not launched yet. Use only new files and directories,
    // outside the work copy and beneath this invocation's private test copy.
    let base = target.join("daydream-shared");
    fs::create_dir(&base).map_err(|_| STALE)?;
    for (name, bytes) in refs {
        let relative = name.strip_prefix("repo:").unwrap_or(&name);
        if !valid(relative) {
            return Err(BAD_FILE.into());
        }
        let dst = base.join(relative);
        fs::create_dir_all(dst.parent().ok_or(BAD_FILE)?).map_err(|_| STALE)?;
        let (_, _pins) =
            dd_owner::ntfs::pin_parent(dst.to_str().ok_or(BAD_FILE)?).map_err(|_| STALE)?;
        let mut f = fs::File::create_new(&dst).map_err(|_| STALE)?;
        f.write_all(&bytes).map_err(|_| STALE)?;
        drop(f);
        if image(&base, relative)? != bytes {
            return Err(STALE.into());
        }
    }
    Ok(())
}
