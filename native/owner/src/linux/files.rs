//! Linux filesystem evidence for the shared backup, review and commit API.
//! Directory descriptors anchor relative operations. Their lifetime does
//! not prevent concurrent renames; publish via the final directory fd.
use rustix::{
    fs::{Mode, OFlags, flistxattr_query, openat},
    io::Errno,
};
use sha2::{Digest, Sha256};
use std::{
    fs::{File, Metadata},
    io::{self, Read},
    os::unix::fs::{FileExt, MetadataExt},
};

type Result<T> = std::result::Result<T, u8>;
const CHANGED: u8 = 32;
const UNSUPPORTED: u8 = 33;
const INVALID: u8 = 34;
const FAILED: u8 = 36;
const DIRECTORY: OFlags = OFlags::PATH
    .union(OFlags::DIRECTORY)
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW);
const FILE: OFlags = OFlags::RDONLY
    .union(OFlags::NONBLOCK)
    .union(OFlags::CLOEXEC)
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NOCTTY);

/// Fields used by the existing review protocol. Reject devices and links
/// rather than collapsing their attributes into a regular file.
#[allow(non_snake_case)]
pub struct FileInfo {
    pub dwFileAttributes: u32,
    pub nNumberOfLinks: u32,
    pub nFileSizeLow: u32,
    pub nFileSizeHigh: u32,
}
pub fn info(file: &File) -> Result<FileInfo> {
    let m = file.metadata().map_err(|_| FAILED)?;
    if !m.is_file() && !m.is_dir() {
        return Err(INVALID);
    }
    Ok(FileInfo {
        dwFileAttributes: if m.is_dir() { 0x10 } else { 0x20 },
        nNumberOfLinks: m.nlink().try_into().map_err(|_| INVALID)?,
        nFileSizeLow: m.len() as u32,
        nFileSizeHigh: (m.len() >> 32) as u32,
    })
}
fn err(e: Errno) -> u8 {
    match e {
        Errno::NOENT => CHANGED,
        Errno::LOOP | Errno::NOTDIR => INVALID,
        Errno::NOSPC => 35,
        _ => FAILED,
    }
}
fn id(m: &Metadata) -> String {
    format!("{}:{}", m.dev(), m.ino())
}
fn modified(m: &Metadata) -> i128 {
    i128::from(m.mtime()) * 1_000_000_000 + i128::from(m.mtime_nsec())
}
fn security(m: &Metadata) -> Result<String> {
    digest(format!("{}:{}:{}", m.uid(), m.gid(), m.mode() & 0o7777).as_bytes())
}
/// No silent loss of ACLs, capabilities or custom metadata on replacement.
/// O_PATH directory handles need to be reopened through their own descriptor.
fn plain(file: &File, dir: bool) -> Result<()> {
    let rw;
    let f = if dir {
        rw = File::from(
            openat(
                file,
                ".",
                OFlags::RDONLY | OFlags::CLOEXEC | OFlags::DIRECTORY,
                Mode::empty(),
            )
            .map_err(err)?,
        );
        &rw
    } else {
        file
    };
    match flistxattr_query(f) {
        Ok(0) => Ok(()),
        _ => Err(UNSUPPORTED),
    }
}
pub fn digest(bytes: &[u8]) -> Result<String> {
    if bytes.len() > 8 * 1024 * 1024 {
        return Err(INVALID);
    }
    Ok(format!("{:x}", Sha256::digest(bytes)))
}

/// Every component is a single relative openat call with NOFOLLOW.
/// Explicitly reject empty components, dot segments and relative names.
pub fn pin_parent(path: &str) -> Result<(String, Vec<File>)> {
    if path.len() > 4095 || path.chars().any(char::is_control) {
        return Err(INVALID);
    }
    let rest = path.strip_prefix('/').ok_or(INVALID)?;
    let mut parts = rest.split('/').peekable();
    let mut pins = vec![File::from(
        rustix::fs::open("/", DIRECTORY, Mode::empty()).map_err(err)?,
    )];
    while let Some(segment) = parts.next() {
        if matches!(segment, "" | "." | "..") || segment.len() > 255 || pins.len() > 256 {
            return Err(INVALID);
        }
        if parts.peek().is_none() {
            break;
        }
        let next = openat(
            pins.last().ok_or(INVALID)?,
            segment,
            DIRECTORY,
            Mode::empty(),
        )
        .map_err(err)?;
        pins.push(File::from(next));
    }
    let dir = pins.last().ok_or(INVALID)?.metadata().map_err(|_| FAILED)?;
    Ok((id(&dir), pins))
}

/// Open exactly one named file via a validated parent without following
/// symlinks or blocking on a FIFO. The optional create flag is exclusive.
pub fn pinned_file(path: &str, pins: &[File], create: bool) -> Result<File> {
    let name = path.rsplit_once('/').map(|(_, s)| s).ok_or(INVALID)?;
    if matches!(name, "" | "." | "..") {
        return Err(INVALID);
    }
    let mut flags = FILE;
    if create {
        flags |= OFlags::RDWR | OFlags::CREATE | OFlags::EXCL;
    }
    let fd = openat(
        pins.last().ok_or(INVALID)?,
        name,
        flags,
        Mode::from_bits_truncate(0o600),
    )
    .map_err(err)?;
    let f = File::from(fd);
    let m = f.metadata().map_err(|_| FAILED)?;
    if !m.is_file() || m.nlink() != 1 {
        return Err(INVALID);
    }
    Ok(f)
}
pub fn streams(path: &str) -> Result<()> {
    let (_, pins) = pin_parent(path)?;
    plain(&pinned_file(path, &pins, false)?, false)
}
pub fn protection(file: &File) -> Result<String> {
    let m = file.metadata().map_err(|_| FAILED)?;
    if !m.is_dir() {
        return Err(INVALID);
    }
    plain(file, true)?;
    security(&m)
}
pub fn directory(file: &File) -> Result<(String, String)> {
    let m = file.metadata().map_err(|_| FAILED)?;
    if m.mode() & 0o7000 != 0 {
        return Err(INVALID);
    }
    Ok((
        id(&m),
        format!("{}:1:0:{}", m.mode() & 0o777, protection(file)?),
    ))
}
/// Read a bounded file at offset zero and reject concurrent changes to
/// ownership, link count, data, access, permissions or timestamps.
pub fn inspect(file: &File, parent: &str, limit: u32) -> Result<(String, String)> {
    let m = file.metadata().map_err(|_| FAILED)?;
    if !m.is_file()
        || m.nlink() != 1
        || m.size() > u64::from(limit.min(16 * 1024 * 1024))
        || m.mode() & 0o7000 != 0
    {
        return Err(INVALID);
    }
    plain(file, false)?;
    let mut data = vec![0; m.size() as usize];
    file.read_exact_at(&mut data, 0).map_err(|_| CHANGED)?;
    let n = file.metadata().map_err(|_| FAILED)?;
    if m.ctime() != n.ctime()
        || m.ctime_nsec() != n.ctime_nsec()
        || modified(&m) != modified(&n)
        || m.size() != n.size()
        || n.nlink() != 1
        || m.mode() != n.mode()
        || m.uid() != n.uid()
        || m.gid() != n.gid()
    {
        return Err(CHANGED);
    }
    Ok((
        format!(
            "{parent}:{}:{}:{:x}",
            id(&m),
            modified(&m),
            Sha256::digest(data)
        ),
        format!("{}:1:{}:{}", m.mode() & 0o777, modified(&m), security(&m)?),
    ))
}
fn read(path: &str, expected: &str, limit: u32) -> Result<String> {
    let (parent, pins) = pin_parent(path)?;
    let file = match pinned_file(path, &pins, false) {
        Err(CHANGED) if expected == format!("{parent}:absent") => return Ok("-".into()),
        f => f?,
    };
    let (actual, meta) = inspect(&file, &parent, limit)?;
    if actual != expected {
        return Err(CHANGED);
    }
    Ok(meta)
}
pub(crate) fn read_batch(raw: bool) -> Result<String> {
    let mut text = String::new();
    io::stdin()
        .take(4_194_305)
        .read_to_string(&mut text)
        .map_err(|_| INVALID)?;
    if text.len() > 4_194_304 || !text.ends_with('\n') || text.lines().count() > 32 {
        return Err(INVALID);
    }
    let mut results = Vec::new();
    for row in text.lines() {
        let (path, expected) = row.split_once('\t').ok_or(INVALID)?;
        results.push(read(
            path,
            expected,
            if raw { 8 * 1024 * 1024 } else { 128 * 1024 },
        )?);
    }
    Ok(results.join("\n"))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, io::Write, os::unix::fs::symlink};

    #[test]
    fn invalid_paths_fail_before_any_write() {
        for p in [
            "",
            ".",
            "relative/a",
            "/a/../b",
            "/a/./b",
            "//file",
            "/a/",
            "/a\t/b",
            "/a//b",
        ] {
            assert!(pin_parent(p).is_err(), "{p:?}");
        }
    }
    #[test]
    fn pinned_operations_reject_links_and_keep_original_directory() {
        let root = std::env::temp_dir().canonicalize().unwrap().join(format!(
            "dd-owner-files-{}-{}",
            std::process::id(),
            rand_core::RngCore::next_u64(&mut rand_core::OsRng)
        ));
        fs::create_dir(&root).unwrap();
        let dir = root.join("old");
        fs::create_dir(&dir).unwrap();
        let path = dir.join("input");
        let raw = path.to_str().unwrap();
        let (parent, pins) = pin_parent(raw).unwrap();
        let mut file = pinned_file(raw, &pins, true).unwrap();
        file.write_all(b"test").unwrap();
        let proof = inspect(&file, &parent, 4).unwrap();
        assert!(proof.0.ends_with(&digest(b"test").unwrap()));
        assert_eq!(read(raw, &proof.0, 4).unwrap(), proof.1);
        assert!(inspect(&file, &parent, 3).is_err());
        let alias = root.join("alias");
        fs::hard_link(&path, &alias).unwrap();
        assert!(inspect(&file, &parent, 4).is_err());
        fs::remove_file(&alias).unwrap();
        symlink(&path, &alias).unwrap();
        assert!(streams(alias.to_str().unwrap()).is_err());
        let new = root.join("moved");
        fs::rename(&dir, &new).unwrap();
        symlink(&new, &dir).unwrap();
        assert!(pin_parent(raw).is_err());
        assert_eq!(
            inspect(&pinned_file(raw, &pins, false).unwrap(), &parent, 4).unwrap(),
            proof
        );
        fs::remove_file(&dir).unwrap();
        fs::remove_file(&alias).unwrap();
        fs::remove_file(new.join("input")).unwrap();
        fs::remove_dir(&new).unwrap();
        fs::remove_dir(&root).unwrap();
    }
}
