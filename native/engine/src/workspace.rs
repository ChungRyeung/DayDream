//! Exclusive creation of a staged, detached copy. No source project reads,
//! Git commands, ACL changes, overwrites, renames or recursive deletes here.
use crate::{Result, list, require, text};
use dd_rules::V;
use std::collections::{HashMap, HashSet};
#[cfg(not(target_os = "linux"))]
use std::fs;
use std::fs::File;
use std::io::Write;
use std::path::{Path, PathBuf};

const UNSAFE: &str = "UNSAFE_PATH";
const CHANGED: &str = "COPY_CHANGED";

fn allocation(s: &str) -> bool {
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
fn component(s: &str) -> bool {
    if s.is_empty() || s.ends_with([' ','.']) || s.chars().any(|c| {
        c.is_control() || matches!(c,'/'|'\\'|':'|'<'|'>'|'"'|'|'|'?'|'*'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
    }){return false}
    let lower = s.to_ascii_lowercase();
    let stem = lower.split('.').next().unwrap_or_default();
    if matches!(
        lower.as_str(),
        ".git" | ".ssh" | ".aws" | ".env" | ".claude" | ".codex" | ".gemini"
    ) || lower.starts_with(".env.")
        || matches!(stem, "aux" | "prn" | "nul" | "con" | "conin$" | "conout$")
    {
        return false;
    }
    for prefix in ["com", "lpt"] {
        if lower.strip_prefix(prefix).is_some_and(|rest| {
            matches!(
                rest.split('.').next(),
                Some("1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³")
            )
        }) {
            return false;
        }
    }
    true
}
fn entries(v: &V) -> Result<Vec<(&str, &str)>> {
    let list = list(v, "files")?;
    require(list.len() <= 512, "SELECTION_TOO_LARGE")?;
    let mut bytes = 0;
    let mut names = HashSet::new();
    let mut out = Vec::with_capacity(list.len());
    for file in list {
        let path = text(file, "path")?;
        let content = text(file, "content")?;
        require(
            path.encode_utf16().count() <= 512 && path.split('/').all(component),
            UNSAFE,
        )?;
        require(names.insert(path.to_lowercase()), "DUPLICATE_PATH")?;
        require(
            content.len() <= 128 * 1024 && !content.contains('\0'),
            "INVALID_TEXT",
        )?;
        bytes += content.len();
        require(bytes <= 2 * 1024 * 1024, "SELECTION_TOO_LARGE")?;
        out.push((path, content));
    }
    for name in &names {
        for (pos, _) in name.match_indices('/') {
            require(!names.contains(&name[..pos]), UNSAFE)?;
        }
    }
    Ok(out)
}

// A directory opened without FILE_SHARE_DELETE cannot be substituted while
// this worker creates the selected files. Never follow junctions or symlinks.
#[cfg(windows)]
fn pin(dir: &Path) -> Result<File> {
    use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
    const FILE_READ_ATTRIBUTES: u32 = 0x80;
    const SHARE_READ_WRITE: u32 = 0x03;
    const OPEN_REPARSE_POINT: u32 = 0x0020_0000;
    const BACKUP_SEMANTICS: u32 = 0x0200_0000;
    const REPARSE: u32 = 0x0400;
    let file = File::options()
        .access_mode(FILE_READ_ATTRIBUTES)
        .share_mode(SHARE_READ_WRITE)
        .custom_flags(OPEN_REPARSE_POINT | BACKUP_SEMANTICS)
        .open(dir)
        .map_err(|_| UNSAFE)?;
    let metadata = file.metadata().map_err(|_| UNSAFE)?;
    require(
        metadata.is_dir() && metadata.file_attributes() & REPARSE == 0,
        UNSAFE,
    )?;
    Ok(file)
}
#[cfg(not(any(windows, target_os = "linux")))]
fn pin(_dir: &Path) -> Result<File> {
    Err(UNSAFE)
}

#[cfg(not(target_os = "linux"))]
fn unique_dir(dir: &Path) -> Result<File> {
    fs::create_dir(dir).map_err(|_| CHANGED)?;
    pin(dir)
}

/// Only the validated text selection crosses this private pipe. The receipt
/// identifies how many files were closed. The daemon independently compares
/// the contents and directory membership before publishing the private slot.
pub fn copy(v: &V) -> Result<V> {
    let parent = Path::new(text(v, "parent")?);
    let token = text(v, "allocation")?;
    require(
        allocation(token) && parent.is_absolute() && parent.parent().is_some(),
        UNSAFE,
    )?;
    #[cfg(windows)]
    {
        use std::path::{Component, Prefix};
        let local = matches!(parent.components().next(),Some(Component::Prefix(p)) if matches!(p.kind(),Prefix::Disk(_)));
        require(local, UNSAFE)?;
    }
    let selections = entries(v)?;
    #[cfg(target_os = "linux")]
    {
        use rustix::fs::{Mode, OFlags, mkdirat, openat};
        let parent_name = parent.join(".dd-anchor");
        let (_, pins) =
            dd_owner::ntfs::pin_parent(parent_name.to_str().ok_or(UNSAFE)?).map_err(|_| UNSAFE)?;
        let create = |base: &File, name: &str| -> Result<File> {
            mkdirat(base, name, Mode::from_raw_mode(0o700)).map_err(|_| CHANGED)?;
            openat(
                base,
                name,
                OFlags::PATH | OFlags::DIRECTORY | OFlags::CLOEXEC | OFlags::NOFOLLOW,
                Mode::empty(),
            )
            .map(File::from)
            .map_err(|_| CHANGED)
        };
        let root = create(pins.last().ok_or(UNSAFE)?, &format!(".dd-copy-{token}"))?;
        let mut dirs = HashMap::<PathBuf, File>::new();
        for (path, content) in &selections {
            let mut rel = PathBuf::new();
            let mut parts = path.split('/').peekable();
            while let Some(part) = parts.next() {
                let base = dirs.get(&rel).unwrap_or(&root);
                if parts.peek().is_none() {
                    let mut file = File::from(
                        openat(
                            base,
                            part,
                            OFlags::WRONLY
                                | OFlags::CREATE
                                | OFlags::EXCL
                                | OFlags::NOFOLLOW
                                | OFlags::CLOEXEC,
                            Mode::from_raw_mode(0o600),
                        )
                        .map_err(|_| CHANGED)?,
                    );
                    file.write_all(content.as_bytes()).map_err(|_| CHANGED)?;
                } else {
                    rel.push(part);
                    if !dirs.contains_key(&rel) {
                        let child = create(base, part)?;
                        dirs.insert(rel.clone(), child);
                    }
                }
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    {
        let chain = parent.ancestors().collect::<Vec<_>>();
        let _pins = chain
            .into_iter()
            .rev()
            .map(pin)
            .collect::<Result<Vec<_>>>()?;
        let root = parent.join(format!(".dd-copy-{token}"));
        let _root = unique_dir(&root)?;
        let mut locked = HashMap::<PathBuf, File>::new();
        for (path, content) in &selections {
            let mut dest = root.clone();
            let mut parts = path.split('/').peekable();
            while let Some(part) = parts.next() {
                dest.push(part);
                if parts.peek().is_some() && !locked.contains_key(&dest) {
                    locked.insert(dest.clone(), unique_dir(&dest)?);
                }
            }
            let mut file = File::create_new(&dest).map_err(|_| CHANGED)?;
            file.write_all(content.as_bytes()).map_err(|_| CHANGED)?;
        }
    }
    Ok((selections.len() as i64).into())
}

#[cfg(test)]
mod tests {
    use super::*;
    fn files(paths: &[&str]) -> V {
        V::object([(
            "files",
            V::Arr(
                paths
                    .iter()
                    .map(|p| V::object([("path", (*p).into()), ("content", "한글".into())]))
                    .collect(),
            ),
        )])
    }
    #[test]
    fn validate_every_selected_path_before_allocation() {
        for path in [
            "../outside",
            ".git/hooks/post-commit",
            "a//b",
            r"foo\bar",
            "a/CON.txt",
            "LPT¹",
            "x:y",
            "file.",
            " ./.env",
            "/absolute",
        ] {
            assert!(entries(&files(&[path])).is_err(), "{path}");
        }
        assert!(entries(&files(&["a", "A"])).is_err());
        assert!(entries(&files(&["a/b.txt", "a"])).is_err());
        assert_eq!(
            entries(&files(&["테스트/a.txt", "테스트/b.txt"]))
                .unwrap()
                .len(),
            2
        );
    }
    #[test]
    fn only_an_opaque_allocation_name_is_accepted() {
        assert!(allocation("01234567-1234-1234-1234-123456789012"));
        assert!(!allocation("01234567-1234-1234-1234-123456789/12"));
        assert!(!allocation("../a"));
    }
}
