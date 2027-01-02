//! Local PC project inspection. Source Git is read using ls-tree, ls-files
//! and raw blobs, never a clean/textconv filter, checkout or network fetch.
use super::*;
use dd_effects::transaction::Workspace;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;
const BAD: &str = "WORKSPACE_SELECTION";
const DIFFERENT: &str = "WORKSPACE_CHANGED";
const PRIVATE: &str = "GIT_PRIVATE_FILE";
const COPY: &str = "INDEPENDENT_COPY_REQUIRED";
const MAX: usize = 131072;
#[cfg(test)]
mod tests;

fn digest(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}
fn text(bytes: &[u8]) -> Result<String> {
    let s = utf(bytes)?;
    if bytes.len() > MAX || s.contains('\0') || dd_pty::looks_secret(s) {
        return Err(PRIVATE.into());
    }
    Ok(s.to_owned())
}
fn check_path(file: &str) -> Result<()> {
    if file.len() > 512
        || file.contains(['\\', ':'])
        || file
            .split('/')
            .any(|p| p.is_empty() || p.starts_with('.') || p.ends_with(['.', ' ']))
        || file.chars().any(char::is_control)
        || dd_pty::looks_secret(file)
    {
        return Err(BAD.into());
    }
    Ok(())
}
fn image(root: &Path, file: &str) -> Result<Option<String>> {
    check_path(file)?;
    Workspace::policy_image(root, file)?
        .as_deref()
        .map(text)
        .transpose()
}
fn refs(root: &Path) -> Result<Vec<Source>> {
    let marker = root.join(".git");
    let data = marker.symlink_metadata().map_err(|_| "GIT_ROOT")?;
    if !data.is_dir()
        || data.is_symlink()
        || marker.join("commondir").exists()
        || marker.join("objects/info/alternates").exists()
    {
        return Err("GIT_ROOT".into());
    }
    dd_owner::ntfs::pin_parent(marker.join("HEAD").to_str().ok_or(BAD)?).map_err(|_| "GIT_ROOT")?;
    sources(root)
}
fn head(root: &Path) -> Result<Option<String>> {
    match git(root, &["rev-parse", "--verify", "HEAD"]) {
        Ok(bytes) => {
            let id = utf(&bytes)?.trim();
            if !oid(id) {
                return Err("GIT_REF".into());
            }
            Ok(Some(id.to_owned()))
        }
        Err(_) if git(root, &["rev-list", "--all", "--count"]).is_ok_and(|v| v == b"0\n") => {
            Ok(None)
        }
        Err(e) => Err(e),
    }
}
fn indexed(root: &Path, file: &str) -> Result<Option<String>> {
    let data = git(root, &["ls-files", "--stage", "-z", "--", file])?;
    if data.is_empty() {
        return Ok(None);
    }
    let (row, name) = utf(&data)?
        .strip_suffix('\0')
        .and_then(|s| s.split_once('\t'))
        .ok_or(BAD)?;
    let fields = row.split_whitespace().collect::<Vec<_>>();
    let ["100644" | "100755", id, "0"] = fields.as_slice() else {
        return Err("GIT_INDEX_CONFLICT".into());
    };
    if !oid(id) || name != file {
        return Err(BAD.into());
    }
    text(&git(root, &["cat-file", "blob", id])?).map(Some)
}
fn base(root: &Path, file: &str) -> Result<Option<String>> {
    let Some(id) = head(root)? else {
        return Ok(None);
    };
    if git(root, &["ls-tree", "--full-tree", "-z", &id, "--", file])?.is_empty() {
        return Ok(None);
    }
    blob(root, &id, file).map(Some)
}
fn diff(path: &str, from: Option<&str>, to: Option<&str>) -> String {
    if from == to {
        return "변경 없음 / Unchanged".into();
    }
    let a = from.unwrap_or("").split_inclusive('\n').collect::<Vec<_>>();
    let b = to.unwrap_or("").split_inclusive('\n').collect::<Vec<_>>();
    let first = a.iter().zip(&b).take_while(|(x, y)| x == y).count();
    let same = a[first..]
        .iter()
        .rev()
        .zip(b[first..].iter().rev())
        .take_while(|(x, y)| x == y)
        .count();
    let mut out = format!(
        "{}   @@ {}   −{}  +{}\n",
        path,
        first + 1,
        a.len() - first - same,
        b.len() - first - same
    );
    for (mark, lines) in [('-', a), ('+', b)] {
        for line in &lines[first..lines.len() - same] {
            out.push(mark);
            out.push_str(line);
            if !line.ends_with('\n') {
                out.push_str("\n\\ No newline\n")
            }
        }
    }
    out
}
fn stage_new(root: &Path, name: &str, files: &[String]) -> Result<()> {
    if root.join(".git").symlink_metadata().is_ok() {
        return Err(COPY.into());
    }
    let _guard = dd_owner::ntfs::pin_parent(root.join("new-index").to_str().ok_or(BAD)?)
        .map_err(|_| COPY)?;
    git(
        root,
        &[
            "init",
            "--quiet",
            "--template=",
            &format!("--initial-branch={name}"),
            ".",
        ],
    )?;
    if !files.is_empty() {
        let mut add = vec!["-c", "core.autocrlf=false", "add", "--force", "--"];
        add.extend(files.iter().map(String::as_str));
        git(root, &add)?;
    }
    Ok(())
}
/// The project policy isolates the private index from the source repository.
/// Only the approved snapshot is staged. No source worktree registration,
/// remote, hook, history or identity is inherited or created.
pub(crate) fn private_git(ws: &Workspace) -> Result<()> {
    refs(ws.root())?;
    head(ws.root())?.ok_or("GIT_COMMIT_REQUIRED")?;
    let files = ws
        .baseline_images()?
        .into_iter()
        .filter_map(|(p, b)| b.map(|_| p))
        .collect::<Vec<_>>();
    for file in &files {
        check_path(file)?;
    }
    stage_new(ws.dir(), "daydream", &files)?;
    for file in files {
        if indexed(ws.dir(), &file)? != Some(ws.read_selected(&file)?) {
            return Err(DIFFERENT.into());
        }
    }
    Ok(())
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Selection {
    file: String,
    hash: String,
    body: String,
    files: Vec<String>,
    tests: Vec<String>,
}
fn distinct(names: &[String], limit: usize) -> Result<()> {
    let mut seen = BTreeSet::new();
    if names.len() > limit {
        return Err(BAD.into());
    }
    for name in names {
        check_path(name)?;
        if !seen.insert(name.to_lowercase()) {
            return Err(BAD.into());
        }
    }
    Ok(())
}
fn manual(dir: &str, edit: &Selection) -> Result<Flow> {
    let tests = !edit.tests.is_empty();
    let mut graph = json!({"schema":1,"name":format!("PC · {}",edit.file.chars().take(87).collect::<String>()),
        "localOnly":true,"scope":if tests{"applicable"}else{"proposal_only"},
        "nodes":[
          {"id":"request","kind":"Input","config":{"goal":format!("PC에서 직접 편집 · {}",edit.file)}},
          {"id":"folder","kind":"Workspace","config":{"dir":dir,"files":edit.files,"tests":edit.tests}},
          {"id":"editor","kind":"Agent","config":{"provider":"manual","executionMode":"manual","role":"code","paths":[edit.file]}}
        ],
        "edges":[{"from":"request.request","to":"editor.request"},{"from":"folder.workspace","to":"editor.workspace"}]});
    if tests {
        graph["nodes"].as_array_mut().ok_or(BAD)?.extend([
            json!({"id":"check","kind":"Check","config":{"requireTool":true}}),
            json!({"id":"review","kind":"Approval","config":{}}),
            json!({"id":"apply","kind":"Apply","config":{"postTest":false}}),
        ]);
        graph["edges"].as_array_mut().ok_or(BAD)?.extend(
            [
                ("editor.patch", "check.patches"),
                ("check.final", "review.final"),
                ("check.finalChecks", "review.checks"),
                ("review.approval", "apply.approval"),
                ("check.final", "apply.final"),
                ("check.finalChecks", "apply.checks"),
            ]
            .map(|(from, to)| json!({"from":from,"to":to})),
        );
    }
    let flow = expand::expand(&graph.to_string())?;
    flow.validate()?;
    Ok(flow)
}

fn create_new(root: &Path, files: &[(String, String)], branch: &str) -> Result<()> {
    let _pin = dd_owner::ntfs::pin_parent(root.to_str().ok_or(BAD)?).map_err(|_| COPY)?;
    fs::create_dir(root).map_err(|_| COPY)?;
    for (path, body) in files {
        let mut dir = root.to_owned();
        let mut parts = path.split('/').peekable();
        while let Some(part) = parts.next() {
            dir.push(part);
            if parts.peek().is_none() {
                break;
            }
            match fs::create_dir(&dir) {
                Err(e) if e.kind() != std::io::ErrorKind::AlreadyExists => return Err(COPY.into()),
                _ => {}
            }
            dd_owner::ntfs::pin_parent(dir.join("new").to_str().ok_or(BAD)?).map_err(|_| COPY)?;
        }
        let filename = dir.to_str().ok_or(BAD)?;
        let (_, pins) = dd_owner::ntfs::pin_parent(filename).map_err(|_| COPY)?;
        #[cfg(target_os = "linux")]
        let mut out = dd_owner::ntfs::pinned_file(filename, &pins, true).map_err(|_| COPY)?;
        #[cfg(windows)]
        let mut out = fs::File::create_new(&dir).map_err(|_| COPY)?;
        out.write_all(body.as_bytes())
            .and_then(|_| out.sync_all())
            .map_err(|_| COPY)?;
        drop(pins);
    }
    stage_new(
        root,
        branch,
        &files.iter().map(|(p, _)| p.clone()).collect::<Vec<_>>(),
    )?;
    for (path, body) in files {
        if indexed(root, path)?.as_ref() != Some(body) {
            return Err(DIFFERENT.into());
        }
    }
    Ok(())
}

impl Core {
    fn edit_run(&mut self, dir: &str, raw: &str, confirm: &[&str]) -> Result<String> {
        let input: Selection = serde_json::from_str(raw).map_err(|_| BAD)?;
        distinct(&input.files, 32)?;
        distinct(&input.tests, 8)?;
        if !input.files.contains(&input.file) || input.files.iter().any(|p| input.tests.contains(p))
        {
            return Err(BAD.into());
        }
        let root = Path::new(dir);
        let prior = image(root, &input.file)?.ok_or(BAD)?;
        if digest(prior.as_bytes()) != input.hash || prior == input.body {
            return Err(DIFFERENT.into());
        }
        text(input.body.as_bytes())?;
        let flow = manual(dir, &input)?;
        let policy = project_policy::bind(&self.dir, &flow)?;
        if let Some(p) = project_policy::verify(&self.dir, &flow, policy.as_ref())? {
            p.writable(&input.file)?;
        }
        let mut images = vec![];
        for p in input.files.iter().chain(&input.tests) {
            images.push((p.clone(), image(root, p)?.ok_or(BAD)?))
        }
        let seal = digest(&serde_json::to_vec(&(dir, raw, policy, &images)).map_err(|_| BAD)?);
        if confirm.is_empty() {
            return Ok(json!({"seal":seal,"scope":flow.scope,"diff":diff(&input.file,Some(&prior),Some(&input.body))}).to_string());
        }
        if confirm != [seal.as_str()] {
            return Err(DIFFERENT.into());
        }
        let id = self.create(flow, String::new())?;
        let result = (|| -> Result<()> {
            let run = self.runs.get(&id).ok_or(BAD)?;
            for (p, s) in images {
                if run.workspace().read_selected(&p)? != s {
                    return Err(DIFFERENT.into());
                }
            }
            let a = run.attempt("editor")?.to_owned();
            self.call("edit", &[&id, "editor", &input.file, &input.body, &a])?;
            self.call("complete", &[&id, "editor", "PC 직접 편집", &a])?;
            Ok(())
        })();
        if let Err(e) = result {
            let _ = self.call("cancel", &[&id]);
            return Err(e);
        }
        Ok(id)
    }
    pub(crate) fn workspace_command(&mut self, args: &[&str]) -> Result<String> {
        let [command, folder, fields @ ..] = args else {
            return Err(BAD.into());
        };
        let dir = project_policy::workspace_root(folder)?;
        let root = Path::new(&dir);
        if root.starts_with(&self.dir) || self.dir.starts_with(root) {
            return Err(BAD.into());
        }
        match (*command, fields) {
            ("read", [file]) => {
                let body = image(root, file)?.ok_or(BAD)?;
                Ok(json!({"hash":digest(body.as_bytes()),"body":body}).to_string())
            }
            ("manual", [raw, confirm @ ..]) => self.edit_run(&dir, raw, confirm),
            ("refs", []) => {
                let data = refs(root)?
                    .into_iter()
                    .map(|r| json!({"key":r.key,"commit":r.commit,"kind":r.kind,"label":r.label}))
                    .collect::<Vec<_>>();
                Ok(json!(data).to_string())
            }
            ("diff", [mode, file, key]) => {
                let current = image(root, file)?;
                let (before, after) = match *mode {
                    "run" => {
                        let r = self.runs.get(*key).ok_or("RUN_NOT_FOUND")?;
                        if !r.bot().is_empty() || r.workspace().root() != root {
                            return Err(BAD.into());
                        }
                        r.policy_guard()?;
                        (current, Some(r.workspace().read_selected(file)?))
                    }
                    _ => {
                        let items = refs(root)?;
                        match *mode {
                            "staged" => (base(root, file)?, indexed(root, file)?),
                            "unstaged" => (indexed(root, file)?, current),
                            "all" => (base(root, file)?, current),
                            "branch" => {
                                let source = items
                                    .into_iter()
                                    .find(|s| s.key == *key)
                                    .ok_or("GIT_SOURCE_CHANGED")?;
                                (current, Some(blob(root, &source.commit, file)?))
                            }
                            _ => return Err(BAD.into()),
                        }
                    }
                };
                let summary = diff(file, before.as_deref(), after.as_deref());
                Ok(json!({"diff":summary,"body":if *mode=="branch"{after}else{None}}).to_string())
            }
            ("copy", [key, target, files, confirm @ ..]) => {
                if project_policy::workspace_mode(&self.dir, &dir)?.is_some() {
                    return Err("PROJECT_POLICY_COPY_DENIED".into());
                }
                let paths: Vec<String> = serde_json::from_str(files).map_err(|_| BAD)?;
                distinct(&paths, 40)?;
                if paths.is_empty()
                    || target.len() > 46
                    || !target
                        .as_bytes()
                        .first()
                        .is_some_and(u8::is_ascii_alphanumeric)
                    || !target
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"_-".contains(&b))
                {
                    return Err(COPY.into());
                }
                let source = refs(root)?
                    .into_iter()
                    .find(|s| s.key == *key)
                    .ok_or("GIT_SOURCE_CHANGED")?;
                let dest = root.parent().ok_or(COPY)?.join(target);
                if dest.symlink_metadata().is_ok() {
                    return Err(COPY.into());
                }
                let mut contents = vec![];
                let mut size = 0;
                for path in paths {
                    image(root, &path)?;
                    let body = blob(root, &source.commit, &path)?;
                    size += body.len();
                    if size > 2 * 1024 * 1024 {
                        return Err("GIT_SIZE".into());
                    }
                    contents.push((path, body));
                }
                let seal =
                    digest(&serde_json::to_vec(&(root, key, target, &contents)).map_err(|_| BAD)?);
                if confirm.is_empty() {
                    return Ok(
                        json!({"seal":seal,"dest":dest,"commit":source.commit,"bytes":size})
                            .to_string(),
                    );
                }
                if confirm != [seal.as_str()] {
                    return Err(DIFFERENT.into());
                }
                create_new(&dest, &contents, target)?;
                Ok(dest.to_str().ok_or(COPY)?.to_owned())
            }
            _ => Err(BAD.into()),
        }
    }
}
