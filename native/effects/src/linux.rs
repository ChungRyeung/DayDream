//! Linux file effects. Open relative to held directory descriptors and refuse
//! unsupported metadata, hard links and redirections. Commit the receipt last.
//! Unlike TxF, readers may observe a prefix of a multi-file transaction.
#![forbid(unsafe_code)]
#[path = "linux/journal.rs"]
mod journal;
use super::{CHANGED, FAILED, INVALID, Outcome, UNSUPPORTED};
use dd_owner::ntfs;
use journal::{Change, Label, remove, stamp};
pub(crate) use journal::{pending, recover};
use rustix::{
    fs::{Mode, OFlags, mkdirat, openat},
    io::Errno,
};
use std::{
    cell::RefCell,
    collections::HashMap,
    fs::File,
    io,
    os::unix::fs::{MetadataExt, PermissionsExt},
    path::{Path, PathBuf},
};

fn errno(e: Errno) -> u8 {
    io_err(e.into())
}
pub(crate) fn io_err(e: io::Error) -> u8 {
    use io::ErrorKind::*;
    match e.kind() {
        StorageFull | QuotaExceeded => 38,
        WouldBlock | ResourceBusy => 31,
        AlreadyExists | NotFound | DirectoryNotEmpty => CHANGED,
        Unsupported | CrossesDevices => UNSUPPORTED,
        _ => FAILED,
    }
}
pub(crate) fn nonce() -> Outcome<String> {
    let mut b = [0; 16];
    getrandom::fill(&mut b).map_err(|_| FAILED)?;
    Ok(format!("{:032x}", u128::from_be_bytes(b)))
}
pub(crate) fn decode(text: &str, limit: u32) -> Outcome<Vec<u8>> {
    use base64::prelude::{BASE64_STANDARD, Engine as _};
    if text.len() > (limit as usize).div_ceil(3) * 4 {
        return Err(INVALID);
    }
    BASE64_STANDARD
        .decode(text)
        .ok()
        .filter(|v| v.len() <= limit as usize)
        .ok_or(INVALID)
}

const FLAGS: OFlags = OFlags::CLOEXEC
    .union(OFlags::NOFOLLOW)
    .union(OFlags::NONBLOCK)
    .union(OFlags::NOCTTY);
fn name(path: &Path) -> Outcome<&str> {
    path.to_str().ok_or(INVALID)
}
fn leaf(path: &str) -> Outcome<&str> {
    path.rsplit_once('/')
        .map(|(_, s)| s)
        .filter(|s| !matches!(*s, "" | "." | ".."))
        .ok_or(INVALID)
}
pub(crate) fn parent(path: &str) -> Outcome<File> {
    let (_, mut parents) = ntfs::pin_parent(path)?;
    let dir = parents.pop().ok_or(INVALID)?;
    openat(
        dir,
        ".",
        FLAGS | OFlags::DIRECTORY | OFlags::RDONLY,
        Mode::empty(),
    )
    .map(File::from)
    .map_err(errno)
}
pub(crate) fn flush_parent(path: &str) -> Outcome<()> {
    parent(path)?.sync_all().map_err(io_err)
}

fn open(path: &str, flags: OFlags) -> Outcome<Option<File>> {
    let dir = parent(path)?;
    match openat(&dir, leaf(path)?, FLAGS | flags, Mode::from_raw_mode(0o600)) {
        Ok(fd) => Ok(Some(fd.into())),
        Err(Errno::NOENT) => Ok(None),
        Err(e) => Err(errno(e)),
    }
}

pub(crate) fn current(path: &str, _rename: bool, directory: bool) -> Outcome<Option<File>> {
    let file = open(path, OFlags::RDONLY)?;
    if let Some(f) = &file {
        let m = f.metadata().map_err(io_err)?;
        if !((m.is_file() && m.nlink() == 1) || (directory && m.is_dir())) {
            return Err(INVALID);
        }
    }
    Ok(file)
}

pub(crate) fn guard(path: &Path) -> Outcome<File> {
    let file = open(name(path)?, OFlags::CREATE | OFlags::RDWR)?.ok_or(INVALID)?;
    let m = file.metadata().map_err(io_err)?;
    if !m.is_file() || m.nlink() != 1 || m.uid() != rustix::process::geteuid().as_raw() {
        return Err(INVALID);
    }
    file.try_lock().map_err(|_| 31u8)?;
    Ok(file)
}
pub(crate) fn rename(file: &File, path: &str) -> Outcome<()> {
    use std::os::fd::AsRawFd;
    let source =
        std::fs::read_link(format!("/proc/self/fd/{}", file.as_raw_fd())).map_err(io_err)?;
    let from = name(&source)?;
    Change::plan(from, path, false, false, false, vec![])?.apply(&stamp(file)?)
}

#[derive(Default)]
pub(crate) struct Transaction {
    /// Names owned by this transaction until the journal owns recovery.
    temps: RefCell<Vec<(String, u64, u64, bool)>>,
    locked: RefCell<HashMap<String, (File, Label)>>,
    steps: RefCell<Vec<Change>>,
    scope: RefCell<Option<(PathBuf, PathBuf)>>,
}
impl Drop for Transaction {
    fn drop(&mut self) {
        for (path, dev, ino, dir) in self.temps.get_mut().drain(..).rev() {
            if let Ok(Some(f)) = current(&path, false, true)
                && let Ok(meta) = f.metadata()
                && (dev, ino) == (meta.dev(), meta.ino())
            {
                let _ = remove(&path, dir);
            }
        }
    }
}
impl Transaction {
    pub fn new() -> Outcome<Self> {
        Ok(Self::default())
    }
    pub fn bind(&self, root: &Path, log: &Path) -> Outcome<()> {
        if !root.is_absolute() || !log.is_absolute() || journal::pending(log)? {
            return Err(super::UNKNOWN);
        }
        *self.scope.borrow_mut() = Some((root.to_owned(), log.to_owned()));
        Ok(())
    }
    fn retain(&self, path: &str, file: &File) -> Outcome<()> {
        let meta = file.metadata().map_err(io_err)?;
        self.temps
            .borrow_mut()
            .push((path.to_owned(), meta.dev(), meta.ino(), meta.is_dir()));
        Ok(())
    }
    pub fn stage(&self, path: &str) -> Outcome<File> {
        let f = open(path, OFlags::RDWR | OFlags::CREATE | OFlags::EXCL)?.ok_or(INVALID)?;
        self.retain(path, &f)?;
        Ok(f)
    }
    pub fn inspect(&self, path: &str) -> Outcome<File> {
        // Transaction-local view of an unpublished file, e.g. absent paths
        // verified by the shared commit controller before publication.
        let steps = self.steps.borrow();
        let at = steps
            .iter()
            .find(|s| s.to == path)
            .map_or(path, |s| s.from.as_str());
        let f = current(at, false, false)?.ok_or(CHANGED)?;
        let meta = f.metadata().map_err(io_err)?;
        if !self
            .temps
            .borrow()
            .iter()
            .any(|(p, d, i, _)| p == at && *d == meta.dev() && *i == meta.ino())
        {
            return Err(CHANGED);
        }
        Ok(f)
    }
    pub fn restore(&self, path: &str, flags: u32, _created: i64, modified: i64) -> Outcome<()> {
        use std::time::{Duration, UNIX_EPOCH};
        if flags > 0o777 || modified < 0 {
            return Err(INVALID);
        }
        let f = self.inspect(path)?;
        f.set_permissions(std::fs::Permissions::from_mode(flags))
            .map_err(io_err)?;
        if modified != 0 {
            f.set_modified(UNIX_EPOCH + Duration::from_nanos(modified as u64))
                .map_err(io_err)?;
        }
        f.sync_all().map_err(io_err)
    }
    pub fn lock(&self, path: &str) -> Outcome<File> {
        let f = self.moving(path)?;
        if !f.metadata().map_err(io_err)?.is_file() {
            return Err(INVALID);
        }
        Ok(f)
    }
    pub fn moving(&self, path: &str) -> Outcome<File> {
        let f = current(path, true, true)?.ok_or(CHANGED)?;
        f.try_lock().map_err(|_| 31u8)?;
        self.locked.borrow_mut().insert(
            path.to_owned(),
            (f.try_clone().map_err(io_err)?, stamp(&f)?),
        );
        Ok(f)
    }
    fn queue(&self, step: Change) -> Outcome<()> {
        let locks = self.locked.borrow();
        if let Some((_, label)) = locks.get(&step.from) {
            if &step.source != label {
                return Err(CHANGED);
            }
        } else {
            return Err(CHANGED);
        }
        if let Some(before) = &step.original
            && locks.get(&step.to).is_none_or(|(_, label)| label != before)
        {
            return Err(CHANGED);
        }
        self.steps.borrow_mut().push(step);
        Ok(())
    }
    pub fn move_staged(&self, path: &str, temp: Option<&str>, existed: bool) -> Outcome<()> {
        let step = match temp {
            Some(from) => {
                let ours = self.temps.borrow().iter().any(|x| x.0 == from);
                if ours {
                    self.inspect(from)?.sync_all().map_err(io_err)?;
                }
                Change::plan(from, path, existed, ours, false, vec![])?
            }
            None if existed => Change::plan(
                path,
                &super::transaction::temporary(path)?,
                false,
                false,
                true,
                vec![],
            )?,
            _ => return Err(INVALID),
        };
        self.queue(step)
    }

    /// Build and publish a whole directory chain by moving its top folder.
    /// For Undo only the original empty chain may be moved into quarantine.
    pub fn directories(&self, paths: &[PathBuf], create: bool) -> Outcome<Vec<File>> {
        let top = name(paths.first().ok_or(INVALID)?)?;
        let hidden = super::transaction::temporary(top)?;
        let (from, to) = if create {
            (hidden.as_str(), top)
        } else {
            (top, hidden.as_str())
        };
        let mut chain = vec![];
        let mut files = vec![];
        for p in paths {
            let tail = p.strip_prefix(top).map_err(|_| INVALID)?;
            let stage = Path::new(from).join(tail);
            let at = if tail.as_os_str().is_empty() {
                from
            } else {
                name(&stage)?
            };
            if create {
                mkdirat(parent(at)?, leaf(at)?, Mode::from_raw_mode(0o700)).map_err(errno)?;
            }
            let f = self.moving(at)?;
            if !f.metadata().map_err(io_err)?.is_dir() {
                return Err(CHANGED);
            }
            if create {
                self.retain(at, &f)?;
                flush_parent(at)?;
            }
            chain.push((name(tail)?.to_owned(), stamp(&f)?));
            files.push(f);
        }
        self.queue(Change::plan(from, to, false, create, !create, chain)?)?;
        Ok(files)
    }
    pub fn publish(self, path: &str, source: Option<&str>, exists: bool) -> Outcome<()> {
        self.move_staged(path, source, exists)?;
        self.commit()
    }
    pub fn commit(mut self) -> Outcome<()> {
        let steps = std::mem::take(self.steps.get_mut());
        let scope = self.scope.get_mut().take();
        journal::commit(steps, scope, || self.temps.get_mut().clear())
    }
}
