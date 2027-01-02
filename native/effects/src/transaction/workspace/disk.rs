//! Pinned local paths, explicit content limits and Git evidence.
use super::*;
use std::io::{Read, Seek, Write};
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(windows)]
const OPEN_REPARSE: u32 = 0x0020_0000;

pub(super) fn name(p: &Path) -> Result<&str> {
    p.to_str().ok_or_else(|| UNSAFE.into())
}
pub(super) fn hash(b: &[u8]) -> Result<String> {
    ntfs::digest(b).map_err(|_| IO.into())
}
pub(super) fn folder(path: &Path) -> Result<(String, Vec<File>)> {
    let (id, pins) = ntfs::pin_parent(name(&path.join("pinned"))?).map_err(|_| UNSAFE)?;
    let real = fs::canonicalize(path).map_err(|_| UNSAFE)?;
    let original = name(path)?;
    #[cfg(target_os = "linux")]
    require(original == name(&real)?, UNSAFE)?;
    #[cfg(windows)]
    let expected = name(&real)?.strip_prefix(r"\\?\").ok_or(UNSAFE)?;
    #[cfg(windows)]
    require(original.eq_ignore_ascii_case(expected), UNSAFE)?;
    Ok((id, pins))
}
pub(super) fn valid_path(rel: &str) -> Result<String> {
    #[cfg(target_os = "linux")]
    require(!rel.contains('\\'), UNSAFE)?;
    let s = rel.replace('/', std::path::MAIN_SEPARATOR_STR);
    require(
        s.len() <= 1024
            && s.split(std::path::MAIN_SEPARATOR).count() <= 32
            && !s.chars().any(char::is_control),
        UNSAFE,
    )?;
    for p in s.split(std::path::MAIN_SEPARATOR) {
        let lower = p.to_lowercase();
        let stem = lower.split('.').next().unwrap_or("").trim();
        require(
            !p.is_empty()
                && !p.contains([':', '|', '*', '?', '<', '>', '"', '~'])
                && !p.ends_with(['.', ' '])
                && !matches!(stem, "con" | "prn" | "aux" | "nul" | "conin$" | "conout$")
                && !["com", "lpt"]
                    .iter()
                    .any(|s| stem.starts_with(s) && stem.chars().count() == 4)
                && !matches!(
                    lower.as_str(),
                    ".git"
                        | ".hg"
                        | ".svn"
                        | ".ssh"
                        | ".aws"
                        | ".npmrc"
                        | ".pypirc"
                        | ".codex"
                        | ".claude"
                        | ".gemini"
                        | ".daydream-m9"
                        | ".ac"
                        | ".ac-owner"
                        | "node_modules"
                        | "id_rsa"
                        | "id_ed25519"
                        | "credentials.json"
                        | "auth.json"
                        | "local.token"
                )
                && !lower.starts_with(".env")
                && !lower.starts_with(".ac-")
                && ![".pem", ".key", ".p12", ".pfx", ".token", ".sqlite", ".db"]
                    .iter()
                    .any(|x| lower.ends_with(x)),
            UNSAFE,
        )?;
    }
    Ok(s)
}
pub(super) fn plain(path: &Path) -> Result<bool> {
    let Some(f) = sys::current(name(path)?, false, false).map_err(|_| DAMAGED)? else {
        return Ok(false);
    };
    let attr = ntfs::info(&f).map_err(|_| DAMAGED)?;
    require(
        attr.nNumberOfLinks == 1 && attr.dwFileAttributes & 0x410 == 0,
        DAMAGED,
    )?;
    Ok(true)
}
pub(super) fn guard(path: &Path) -> Result<File> {
    let _pins = folder(path)?;
    #[cfg(target_os = "linux")]
    let file = sys::guard(&path.join("operation.lock")).map_err(|_| "PROJECT_LOCKED")?;
    #[cfg(windows)]
    let file = File::options()
        .write(true)
        .create(true)
        .truncate(false)
        .share_mode(0)
        .custom_flags(OPEN_REPARSE)
        .open(path.join("operation.lock"))
        .map_err(|_| "PROJECT_LOCKED")?;
    let attr = ntfs::info(&file).map_err(|_| UNSAFE)?;
    require(
        attr.nNumberOfLinks == 1 && attr.dwFileAttributes & 0x410 == 0,
        UNSAFE,
    )?;
    Ok(file)
}
pub(super) fn lease() -> Result<dd_storage::RegistryLease> {
    #[cfg(target_os = "linux")]
    let local = dd_storage::local_data()?;
    #[cfg(windows)]
    let local = std::env::var_os("LOCALAPPDATA").ok_or(UNSAFE)?;
    dd_storage::claim_registry(name(
        &Path::new(&local)
            .join("AgentCanvas-ownership")
            .join("registry.sqlite"),
    )?)
}
pub(super) fn journal(path: &Path, body: &[u8]) -> Result<()> {
    let (_id, _pins) = ntfs::pin_parent(name(path)?).map_err(|_| UNSAFE)?;
    #[cfg(target_os = "linux")]
    let mut f = ntfs::pinned_file(name(path)?, &_pins, true).map_err(|_| IO)?;
    #[cfg(windows)]
    let mut f = File::options()
        .write(true)
        .create_new(true)
        .share_mode(0)
        .open(path)
        .map_err(|_| IO)?;
    f.write_all(body)
        .and_then(|_| f.sync_all())
        .map_err(|_| IO)?;
    #[cfg(target_os = "linux")]
    sys::flush_parent(name(path)?).map_err(|_| IO)?;
    Ok(())
}
pub(super) fn read_record(path: &Path) -> Result<Vec<u8>> {
    let (_id, _pins) = ntfs::pin_parent(name(path)?).map_err(|_| UNSAFE)?;
    let file = sys::current(name(path)?, false, false)
        .map_err(|_| DAMAGED)?
        .ok_or(DAMAGED)?;
    let attr = ntfs::info(&file).map_err(|_| DAMAGED)?;
    require(
        attr.nNumberOfLinks == 1 && attr.dwFileAttributes & 0x410 == 0,
        DAMAGED,
    )?;
    let mut bytes = vec![];
    file.take((JOURNAL_MAX + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| DAMAGED)?;
    require(bytes.len() <= JOURNAL_MAX, DAMAGED)?;
    Ok(bytes)
}
pub(super) fn inspect(path: &Path) -> Result<(Snapshot, Vec<File>)> {
    let target = name(path)?;
    let (parent, mut pins) = ntfs::pin_parent(target).map_err(|_| UNSAFE)?;
    let Some(mut file) = sys::current(target, false, false).map_err(|_| CONFLICT)? else {
        return Ok((
            Snapshot {
                id: format!("{parent}:absent"),
                attrs: "-".into(),
                bytes: vec![],
            },
            pins,
        ));
    };
    let (id, attrs) = ntfs::inspect(&file, &parent, TEXT).map_err(|_| "UNSUPPORTED_FILE")?;
    ntfs::streams(target).map_err(|_| UNSAFE)?;
    file.rewind().map_err(|_| IO)?;
    let mut bytes = vec![];
    (&file)
        .take(TEXT as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| IO)?;
    record::text(&bytes)?;
    require(id.ends_with(&hash(&bytes)?), CONFLICT)?;
    pins.push(file);
    Ok((Snapshot { id, attrs, bytes }, pins))
}

fn git_file(path: &Path, pins: &mut Vec<File>) -> Result<Vec<u8>> {
    let (_id, parents) = ntfs::pin_parent(name(path)?).map_err(|_| UNSAFE)?;
    pins.extend(parents);
    let Some(file) = sys::current(name(path)?, false, false).map_err(|_| CONFLICT)? else {
        return Ok(vec![]);
    };
    let attr = ntfs::info(&file).map_err(|_| UNSAFE)?;
    require(
        attr.nNumberOfLinks == 1 && attr.dwFileAttributes & 0x410 == 0,
        UNSAFE,
    )?;
    let mut bytes = vec![];
    (&file)
        .take(crate::ASSET as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| IO)?;
    require(
        bytes.len() <= crate::ASSET as usize,
        "GIT_METADATA_TOO_LARGE",
    )?;
    pins.push(file);
    Ok(bytes)
}
pub(super) fn git(root: &Path) -> Result<(String, Vec<File>)> {
    let mut pins = vec![];
    for ancestor in root.ancestors() {
        let dir = ancestor.join(".git");
        if !dir.try_exists().map_err(|_| UNSAFE)? {
            continue;
        }
        let mut pointer = String::new();
        let (dir, common) = if fs::symlink_metadata(&dir).map_err(|_| UNSAFE)?.is_file() {
            let link = git_file(&dir, &mut pins)?;
            let target = std::str::from_utf8(&link)
                .map_err(|_| UNSAFE)?
                .trim()
                .strip_prefix("gitdir: ")
                .ok_or(UNSAFE)?
                .replace('/', std::path::MAIN_SEPARATOR_STR);
            let meta = PathBuf::from(target);
            require(
                meta.is_absolute()
                    && meta
                        .parent()
                        .and_then(Path::file_name)
                        .is_some_and(|s| s == "worktrees"),
                UNSAFE,
            )?;
            let common = meta
                .parent()
                .and_then(Path::parent)
                .ok_or(UNSAFE)?
                .to_owned();
            require(common.file_name().is_some_and(|s| s == ".git"), UNSAFE)?;
            let (common_id, handles) = folder(&common)?;
            pins.extend(handles);
            let back = git_file(&meta.join("gitdir"), &mut pins)?;
            let parent = git_file(&meta.join("commondir"), &mut pins)?;
            require(
                std::str::from_utf8(&back)
                    .map_err(|_| UNSAFE)?
                    .trim()
                    .replace('/', std::path::MAIN_SEPARATOR_STR)
                    .eq_ignore_ascii_case(name(&dir)?)
                    && std::str::from_utf8(&parent).map_err(|_| UNSAFE)?.trim() == "../..",
                UNSAFE,
            )?;
            pointer = format!(
                "{}{}{}{}",
                common_id,
                hash(&link)?,
                hash(&back)?,
                hash(&parent)?
            );
            (meta, common)
        } else {
            (dir.clone(), dir)
        };
        let (mut evidence, parents) = folder(&dir)?;
        evidence += &pointer;
        pins.extend(parents);
        for file in ["index.lock", "HEAD.lock", "packed-refs.lock"] {
            require(
                !dir.join(file).try_exists().map_err(|_| UNSAFE)?
                    && !common.join(file).try_exists().map_err(|_| UNSAFE)?,
                "REPOSITORY_BUSY",
            )?;
        }
        let head = git_file(&dir.join("HEAD"), &mut pins)?;
        evidence += &hash(&head)?;
        if let Some(branch) = std::str::from_utf8(&head)
            .map_err(|_| UNSAFE)?
            .trim()
            .strip_prefix("ref: refs/")
        {
            let branch = common.join("refs").join(valid_path(branch)?);
            if branch.try_exists().map_err(|_| UNSAFE)? {
                evidence += &hash(&git_file(&branch, &mut pins)?)?;
            }
        }
        for file in ["index", "packed-refs", "config"] {
            let source = if file == "index" { &dir } else { &common };
            evidence += &hash(&git_file(&source.join(file), &mut pins)?)?;
        }
        return Ok((hash(evidence.as_bytes())?, pins));
    }
    Ok(("-".into(), pins))
}
