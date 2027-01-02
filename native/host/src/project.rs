//! Git supplies local branch and worktree commit snapshots only. Import into
//! an existing selected draft through the same role and attempt guard as edit.
use super::*;
mod files;
pub(crate) use files::private_git;
use std::{
    io::Read,
    process::{Command, Stdio},
    thread,
};
pub(super) fn git(root: &Path, args: &[&str]) -> Result<Vec<u8>> {
    let mut cmd = Command::new(jobs::resolve("git.exe")?);
    cmd.env_clear();
    for var in ["SystemRoot", "TEMP", "TMP", "WINDIR"] {
        if let Some(v) = std::env::var_os(var) {
            cmd.env(var, v);
        }
    }
    cmd.env("GIT_CONFIG_NOSYSTEM", "1")
        .env(
            "GIT_CONFIG_GLOBAL",
            if cfg!(windows) { "NUL" } else { "/dev/null" },
        )
        .env("GIT_NO_LAZY_FETCH", "1")
        .env("GIT_TERMINAL_PROMPT", "0")
        .env("GIT_ALLOW_PROTOCOL", "")
        .env("GIT_NO_REPLACE_OBJECTS", "1")
        .args([
            "--no-pager",
            "--no-optional-locks",
            "--literal-pathspecs",
            "-c",
            "core.fsmonitor=false",
            "-c",
            if cfg!(windows) {
                "core.hooksPath=NUL"
            } else {
                "core.hooksPath=/dev/null"
            },
            "-c",
            "protocol.allow=never",
        ])
        .args(args)
        .current_dir(root)
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .stdout(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    let mut child = cmd.spawn().map_err(|_| "GIT_START")?;
    let stdout = child.stdout.take().ok_or("GIT_STDOUT")?;
    let reader = thread::spawn(move || {
        let mut buf = vec![];
        stdout.take(1_048_577).read_to_end(&mut buf).map(|_| buf)
    });
    let start = Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|_| "GIT_WAIT")? {
            if !status.success() {
                return Err("GIT_LOCAL_UNAVAILABLE".into());
            }
            break;
        }
        if start.elapsed().as_secs() >= 4 {
            let _ = child.kill();
            let _ = child.wait();
            return Err("GIT_TIMEOUT".into());
        }
        thread::sleep(Duration::from_millis(8))
    }
    let data = reader
        .join()
        .map_err(|_| "GIT_READ")?
        .map_err(|_| "GIT_READ")?;
    if data.len() > 1_048_576 {
        return Err("GIT_SIZE".into());
    }
    Ok(data)
}
fn utf(data: &[u8]) -> Result<&str> {
    std::str::from_utf8(data).map_err(|_| "GIT_UTF8".into())
}
/// A missing working-tree name can still be a tracked deletion. Check both
/// the index and HEAD using the same local-only Git environment as compare.
pub(super) fn guard_file_target(root: &Path, fields: &[&str]) -> Result<()> {
    let [
        "plan" | "apply",
        kind @ ("move" | "binary" | "mkdir"),
        from,
        to,
        ..,
    ] = fields
    else {
        return Ok(());
    };
    let from = from.replace('\\', "/");
    let to = to.replace('\\', "/");
    if to.contains(':')
        || to
            .split('/')
            .any(|part| part.starts_with('.') || part.is_empty())
    {
        return Err("UNSAFE_PATH".into());
    }
    if (cfg!(windows) && *kind == "move" && from.eq_ignore_ascii_case(&to))
        || (*kind == "binary" && root.join(&to).try_exists().map_err(|_| "GIT_ROOT")?)
    {
        return Ok(());
    }
    let Some(repo) = root
        .ancestors()
        .find(|p| p.join(".git").symlink_metadata().is_ok())
    else {
        return Ok(());
    };
    let key = |path: &str| {
        if cfg!(windows) {
            path.to_lowercase()
        } else {
            path.to_owned()
        }
    };
    let relative = root.strip_prefix(repo).map_err(|_| "GIT_ROOT")?.join(&to);
    let relative = PathBuf::from(key(relative.to_str().ok_or("GIT_UTF8")?));
    let guard = |raw: &[u8]| -> Result<()> {
        for row in utf(raw)?.split('\0').filter(|s| !s.is_empty()) {
            let path = PathBuf::from(key(row));
            if path.starts_with(&relative) || relative.starts_with(path) {
                return Err(
                    "대상 경로가 Git에 이미 등록되어 있습니다. 새 경로를 지정하세요.".into(),
                );
            }
        }
        Ok(())
    };
    guard(&git(repo, &["ls-files", "--cached", "-z"])?)?;
    match git(repo, &["ls-tree", "-r", "-z", "--name-only", "HEAD"]) {
        Ok(bytes) => guard(&bytes),
        Err(_) if git(repo, &["rev-list", "--all", "--count"]).is_ok_and(|d| d == b"0\n") => Ok(()),
        Err(e) => Err(e),
    }
}
fn oid(s: &str) -> bool {
    matches!(s.len(), 40 | 64) && s.bytes().all(|b| b.is_ascii_hexdigit())
}
struct Source {
    key: String,
    kind: String,
    commit: String,
    label: String,
}
fn sources(root: &Path) -> Result<Vec<Source>> {
    if !root.join(".git").try_exists().map_err(|_| "GIT_ROOT")? {
        return Err("GIT_ROOT".into());
    }
    let mut items = vec![];
    let mut add = |kind: &str, commit: &str, label: &str| -> Result<()> {
        if !oid(commit) || label.is_empty() || label.chars().any(char::is_control) {
            return Err("GIT_REF".into());
        }
        let key = dd_owner::ntfs::digest(
            format!("{}\0{kind}\0{commit}\0{label}", root.display()).as_bytes(),
        )
        .map_err(|_| "GIT_SOURCE")?;
        items.push(Source {
            key,
            kind: kind.to_owned(),
            commit: commit.to_owned(),
            label: label.to_owned(),
        });
        Ok(())
    };
    let refs = git(
        root,
        &[
            "for-each-ref",
            "--count=500",
            "--format=%(HEAD)%09%(objectname)%09%(refname:strip=2)",
            "refs/heads/",
        ],
    )?;
    for row in utf(&refs)?.lines() {
        let fields = row.split('\t').collect::<Vec<_>>();
        if let [mark, id, label] = &fields[..] {
            add(if *mark == "*" { "current" } else { "branch" }, id, label)?
        }
    }
    let data = git(root, &["worktree", "list", "--porcelain", "-z"])?;
    for row in utf(&data)?.split("\0\0") {
        let mut fields = row.split('\0');
        if let (Some(label), Some(id)) = (
            fields.next().and_then(|s| s.strip_prefix("worktree ")),
            fields.next().and_then(|s| s.strip_prefix("HEAD ")),
        ) {
            add("worktree-HEAD", id, label)?
        }
    }
    Ok(items)
}
fn blob(root: &Path, commit: &str, file: &str) -> Result<String> {
    if !oid(commit) {
        return Err("GIT_REF".into());
    }
    let path = file.replace('\\', "/");
    let raw = git(
        root,
        &["ls-tree", "--full-tree", "-l", "-z", commit, "--", &path],
    )?;
    let (header, name) = utf(&raw)?
        .strip_suffix('\0')
        .and_then(|s| s.split_once('\t'))
        .ok_or("GIT_FILE_MISSING")?;
    let fields = header.split_whitespace().collect::<Vec<_>>();
    let ["100644" | "100755", "blob", id, size] = &fields[..] else {
        return Err("GIT_FILE_TYPE".into());
    };
    if name != path || !oid(id) || !size.parse::<usize>().is_ok_and(|n| n <= 131072) {
        return Err("GIT_FILE_LIMIT".into());
    }
    let raw = git(root, &["cat-file", "blob", id])?;
    let body = utf(&raw)?;
    if body.contains('\0') || dd_pty::looks_secret(body) || body.len() > 131072 {
        return Err("GIT_PRIVATE_FILE".into());
    }
    Ok(body.to_string())
}
impl Core {
    pub(super) fn project(&mut self, args: &[&str]) -> Result<String> {
        let [cmd, id, rest @ ..] = args else {
            return Err("GIT_COMMAND".into());
        };
        let r = self.runs.get(*id).ok_or("RUN_NOT_FOUND")?;
        if !r.bot().is_empty() {
            return Err("GIT_PC_ONLY".into());
        }
        let root = r.workspace().root();
        let refs = sources(root)?;
        if *cmd == "list" && rest.is_empty() {
            return Ok(refs
                .into_iter()
                .map(|s| format!("{}\t{}\t{}\t{}", s.key, s.kind, s.label, s.commit))
                .collect::<Vec<_>>()
                .join("\n"));
        }
        let (key, file, take) = match (*cmd, rest) {
            ("compare", [key, file]) => (*key, *file, None),
            ("compare", [_, key, file]) => (*key, *file, None),
            ("take", [node, key, file, attempt]) => (*key, *file, Some((*node, *attempt))),
            _ => return Err("GIT_COMMAND".into()),
        };
        let source = refs
            .iter()
            .find(|s| s.key == key)
            .ok_or("GIT_SOURCE_CHANGED")?;
        let workspace = if rest.len() >= 3 {
            r.node_workspace(rest[0])?
        } else {
            r.workspace()
        };
        let prior = workspace.read_selected(file)?;
        let value = blob(root, &source.commit, file)?;
        if let Some((node, attempt)) = take {
            return self.call("edit", &[id, node, file, &value, attempt]);
        }
        if value == prior {
            return Ok("identical".into());
        }
        let mut diff = format!("--- draft/{file}\n+++ {}/{file}\n", source.label);
        for (mark, body) in [('-', prior), ('+', value)] {
            for line in body.split_inclusive('\n') {
                diff.push(mark);
                diff.push_str(line)
            }
            if !body.ends_with('\n') {
                diff.push_str("\n\\ No newline at end of file\n")
            }
        }
        Ok(diff)
    }
}
