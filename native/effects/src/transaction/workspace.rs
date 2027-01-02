//! Durable per-run selection. All writes to the original project and the
//! corresponding receipt share a Windows filesystem transaction.
#![forbid(unsafe_code)]
mod commit;
mod disk;
mod files;
pub use files::project_files;
mod record;
mod review;
#[cfg(test)]
mod tests;

use crate::{TEXT, sys};
use dd_owner::ntfs;
use disk::{folder, git, guard, hash, inspect, journal, name, plain, read_record, valid_path};
use record::{Entry, Record, Snapshot};
use std::{
    fs::{self, File},
    path::{Path, PathBuf},
};

type Result<T> = std::result::Result<T, String>;
const UNSAFE: &str = "UNSAFE_PATH";
const IO: &str = "WORKSPACE_IO";
const DAMAGED: &str = "BACKUP_DAMAGED";
const STALE: &str = "STALE_CONFIRMATION";
const CONFLICT: &str = "PROJECT_CHANGED";
const RECOVERY: &str = "RECOVERY_REQUIRED";
const BASE: &str = "selection.dd";
const START: &str = "apply.intent";
const APPLIED: &str = "applied.dd";
const UNDO: &str = "undo.intent";
const UNDONE: &str = "undone.dd";
const RESTORED: &str = "restored.dd";
const MAX_FILES: usize = 48;
const TOTAL: usize = 2 * 1024 * 1024;
const JOURNAL_MAX: usize = 3 * 1024 * 1024;
fn require(test: bool, err: &str) -> Result<()> {
    if test { Ok(()) } else { Err(err.to_owned()) }
}

/// A detached editable copy and a verified private journal. The original
/// root must be outside the profile, never the root of a drive.
pub struct Workspace {
    work: PathBuf,
    log: PathBuf,
    before: Record,
    fingerprint: String,
    state: &'static str,
}
/// After a checker exits, verify that the selected inputs still match.
/// Unselected build artifacts in this disposable copy are irrelevant.
pub struct TestCopy {
    pub hash: String,
    dir: PathBuf,
    id: String,
    expected: Record,
}
impl TestCopy {
    pub fn verify_inputs(&self) -> Result<()> {
        let (id, _pins) = folder(&self.dir)?;
        require(id == self.id, "CHECK_COPY_CHANGED")?;
        for row in &self.expected.entries {
            let path = self.dir.join(valid_path(&row.path)?);
            let (image, _handles) = inspect(&path)?;
            require(
                image.exists() == row.image.exists() && image.bytes == row.image.bytes,
                "CHECK_INPUT_CHANGED",
            )?
        }
        Ok(())
    }
}
impl Workspace {
    /// Read a selected file for PC policy review using the exact pinning,
    /// reparse point, UTF-8 and stream checks used to create a workspace.
    /// Missing files are reported separately from empty files.
    pub fn policy_image(root: &Path, relative: &str) -> Result<Option<Vec<u8>>> {
        let (_, _pins) = folder(root)?;
        let (image, _parents) = inspect(&root.join(valid_path(relative)?))?;
        Ok(image.exists().then_some(image.bytes))
    }

    /// Create a single-use selection, including proposed new text files.
    pub fn create(root: &Path, run_dir: &Path, files: &[String]) -> Result<Self> {
        let (_, _home) = folder(run_dir)?;
        let (root_id, _project) = folder(root)?;
        let rootpath = name(root)?.to_lowercase();
        let private = name(run_dir)?.to_lowercase();
        require(
            !Path::new(&rootpath).starts_with(&private)
                && !Path::new(&private).starts_with(&rootpath),
            UNSAFE,
        )?;
        require(
            !files.is_empty() && files.len() <= MAX_FILES,
            "INVALID_SELECTION",
        )?;
        let log = run_dir.join("changes");
        let work = run_dir.join("work");
        let mut entries = vec![];
        let mut total = 0;
        let mut known = std::collections::BTreeSet::new();
        for relative in files {
            let path = valid_path(relative)?;
            require(known.insert(path.to_lowercase()), "DUPLICATE_FILE")?;
            let (image, _pins) = inspect(&root.join(&path))?;
            total += image.bytes.len();
            require(total <= TOTAL, "SELECTION_TOO_LARGE")?;
            entries.push(Entry { path, image });
        }
        fs::create_dir(&log).map_err(|_| "WORKSPACE_EXISTS")?;
        let (log_id, _pins) = folder(&log)?;
        fs::create_dir(&work).map_err(|_| "WORKSPACE_EXISTS")?;
        let (work_id, _pins2) = folder(&work)?;
        let before = Record {
            root: root.to_owned(),
            root_id,
            work_id,
            log_id,
            git: git(root)?.0,
            key: sys::nonce().map_err(|_| IO)?,
            entries,
        };
        let bytes = before.pack()?;
        let fingerprint = hash(&bytes)?;
        journal(&log.join(BASE), &bytes)?;
        require(read_record(&log.join(BASE))? == bytes, DAMAGED)?;
        for e in &before.entries {
            let dst = work.join(&e.path);
            let mut parent = work.clone();
            for part in Path::new(&e.path).parent().ok_or(UNSAFE)?.components() {
                parent.push(part);
                match fs::create_dir(&parent) {
                    Err(x) if x.kind() != std::io::ErrorKind::AlreadyExists => {
                        return Err(IO.into());
                    }
                    _ => {}
                }
                folder(&parent)?;
            }
            if e.image.exists() {
                journal(&dst, &e.image.bytes)?;
            }
        }
        Ok(Self {
            before,
            fingerprint,
            work,
            log,
            state: "draft",
        })
    }
    /// Validate the complete backup and recover transaction state from disk.
    pub fn load(run_dir: &Path) -> Result<Self> {
        let log = run_dir.join("changes");
        let work = run_dir.join("work");
        let (id, _pins) = folder(&log)?;
        let bytes = read_record(&log.join(BASE))?;
        let before = Record::unpack(&bytes)?;
        require(id == before.log_id, DAMAGED)?;
        let mut ws = Self {
            before,
            work,
            log,
            fingerprint: hash(&bytes)?,
            state: "draft",
        };
        let _lock = guard(&ws.log)?;
        ws.state = ws.status()?;
        Ok(ws)
    }
    /// The only project folder used as the participant's cwd.
    pub fn dir(&self) -> &Path {
        &self.work
    }
    pub fn root(&self) -> &Path {
        &self.before.root
    }
    /// Stable NTFS directory identity captured when the project was opened.
    pub fn root_id(&self) -> &str {
        &self.before.root_id
    }
    fn selected(&self, relative: &str) -> Result<(PathBuf, Vec<File>)> {
        let path = valid_path(relative)?;
        require(
            self.before.entries.iter().any(|e| e.path == path),
            "NOT_SELECTED",
        )?;
        let (id, mut pins) = folder(&self.work)?;
        require(id == self.before.work_id, UNSAFE)?;
        let target = self.work.join(path);
        pins.extend(folder(target.parent().ok_or(UNSAFE)?)?.1);
        Ok((target, pins))
    }
    pub fn read_selected(&self, relative: &str) -> Result<String> {
        let (target, _pins) = self.selected(relative)?;
        let (image, _handles) = inspect(&target)?;
        Ok(record::text(&image.bytes)?.to_owned())
    }
    pub fn edit_selected(&self, changes: &[(String, String)]) -> Result<()> {
        require(self.state == "draft" && !changes.is_empty(), "NOT_EDITABLE")?;
        let mut staged = Vec::new();
        let mut total = 0;
        let mut used = std::collections::BTreeSet::new();
        for (relative, body) in changes {
            let (target, pins) = self.selected(relative)?;
            require(used.insert(target.clone()), "DUPLICATE_FILE")?;
            inspect(&target)?;
            record::text(body.as_bytes())?;
            total += body.len();
            require(
                body.len() <= TEXT as usize && total <= TOTAL,
                "SELECTION_TOO_LARGE",
            )?;
            staged.push((target, pins, body))
        }
        for (target, _pins, body) in staged {
            let temp = target.with_file_name(format!(".ac-{}", sys::nonce().map_err(|_| IO)?));
            journal(&temp, body.as_bytes())?;
            fs::rename(&temp, &target).map_err(|_| IO)?;
        }
        Ok(())
    }
    pub fn state(&self) -> &str {
        self.state
    }
    /// Construct a fresh disposable copy of exactly the selected bytes. In
    /// post-apply mode compare disk evidence with the committed receipt first.
    pub fn test_copy(&self, target: &Path, committed: bool) -> Result<TestCopy> {
        self.check_copy(target, committed, None)
    }
    /// Derive a private checker slot for this workspace, including a
    /// competing candidate's own log parent.
    pub fn folder_for_check(&self, nonce: &str) -> Result<PathBuf> {
        require(
            nonce.len() == 32 && nonce.bytes().all(|b| b.is_ascii_hexdigit()),
            UNSAFE,
        )?;
        Ok(self
            .log
            .parent()
            .ok_or(UNSAFE)?
            .join(format!("verify-{nonce}")))
    }
    /// Build the baseline with only the explicitly verified test replacements.
    pub fn proof_copy(&self, target: &Path, red: &[String], digest: &str) -> Result<TestCopy> {
        self.check_copy(target, false, Some((red, digest)))
    }
    fn check_copy(
        &self,
        target: &Path,
        committed: bool,
        proof: Option<(&[String], &str)>,
    ) -> Result<TestCopy> {
        let _lock = guard(&self.log)?;
        let _pins = self.verify()?;
        let mut rec = match (committed, self.status()?) {
            (false, "draft") => {
                self.before.matches()?;
                self.candidate()?
            }
            (true, "applied") => {
                let r = self.receipt(APPLIED)?;
                r.matches()?;
                r
            }
            _ => return Err(CONFLICT.into()),
        };
        if let Some((red, digest)) = proof {
            require(hash(&rec.pack()?)? == digest, STALE)?;
            let mut original = self.before.clone();
            for test in red {
                let path = valid_path(test)?;
                let index = original
                    .entries
                    .iter()
                    .position(|e| e.path == path)
                    .ok_or(UNSAFE)?;
                original.entries[index].image = rec.entries[index].image.clone();
            }
            rec = original
        }
        let base = self.log.parent().ok_or(UNSAFE)?;
        require(
            target.parent() == Some(base)
                && target.file_name().is_some_and(|n| {
                    n.to_str().is_some_and(|s| {
                        s.starts_with("verify-")
                            && s[7..].len() == 32
                            && s[7..].bytes().all(|c| c.is_ascii_hexdigit())
                    })
                }),
            UNSAFE,
        )?;
        fs::create_dir(target).map_err(|_| IO)?;
        let _copy = folder(target)?;
        for e in &rec.entries {
            let mut sub = target.to_owned();
            let safe = valid_path(&e.path)?;
            for part in Path::new(&safe).parent().ok_or(UNSAFE)?.components() {
                sub.push(part);
                if !sub.try_exists().map_err(|_| UNSAFE)? {
                    fs::create_dir(&sub).map_err(|_| IO)?
                }
                folder(&sub)?;
            }
            if e.image.exists() {
                journal(&target.join(safe), &e.image.bytes)?;
            }
        }
        Ok(TestCopy {
            hash: hash(&rec.pack()?)?,
            dir: target.to_owned(),
            id: _copy.0,
            expected: rec,
        })
    }
    pub fn current_receipt(&self) -> Result<String> {
        let _lock = guard(&self.log)?;
        let _pins = self.verify()?;
        require(self.status()? == "applied", CONFLICT)?;
        let receipt = self.receipt(APPLIED)?;
        receipt.matches()?;
        hash(&receipt.pack()?)
    }
    pub fn selected_images(&self) -> Result<Vec<(String, Option<String>)>> {
        Self::images(&self.candidate()?)
    }
    pub fn baseline_images(&self) -> Result<Vec<(String, Option<String>)>> {
        Self::images(&self.before)
    }
    fn images(rec: &Record) -> Result<Vec<(String, Option<String>)>> {
        rec.entries
            .iter()
            .map(|e| {
                let value = if e.image.exists() {
                    Some(record::text(&e.image.bytes)?.to_string())
                } else {
                    None
                };
                Ok((e.path.replace('\\', "/"), value))
            })
            .collect()
    }
    /// Removal only changes a preselected private copy. Publication and
    /// restoration go through the same reviewed TxF receipt as text writes.
    pub fn unstage_file(&self, relative: &str) -> Result<()> {
        require(self.state == "draft", "NOT_EDITABLE")?;
        let (target, _pins) = self.selected(relative)?;
        let exists = inspect(&target)?.0.exists();
        if exists {
            fs::remove_file(&target).map_err(|_| IO)?;
        }
        Ok(())
    }
    fn status(&self) -> Result<&'static str> {
        #[cfg(target_os = "linux")]
        if sys::pending(&self.log).map_err(commit::map)? {
            return Ok("recovery_required");
        }
        let has = |part: &str| plain(&self.log.join(part));
        let (start, applied, undo, undone, restored) = (
            has(START)?,
            has(APPLIED)?,
            has(UNDO)?,
            has(UNDONE)?,
            has(RESTORED)?,
        );
        if applied {
            self.receipt(APPLIED)?;
        }
        if undone {
            self.receipt(UNDONE)?;
        }
        match (start, applied, undo, undone, restored) {
            (false, false, false, false, false) => Ok("draft"),
            (true, false, false, false, false) | (true, true, true, false, false) => {
                Ok("recovery_required")
            }
            (true, true, false, false, false) => Ok("applied"),
            (true, true, true, true, false) => Ok("undone"),
            (true, false, false, false, true) => Ok("restored"),
            _ => Err(DAMAGED.into()),
        }
    }
    fn original_receipt(&self, which: &str) -> Result<Record> {
        let receipt = Record::unpack(&read_record(&self.log.join(which))?)?;
        let base = &self.before;
        require(
            receipt.root == base.root
                && receipt.root_id == base.root_id
                && receipt.log_id == base.log_id
                && receipt.work_id == base.work_id
                && receipt.git == base.git
                && receipt.entries.len() == base.entries.len()
                && receipt
                    .entries
                    .iter()
                    .zip(&base.entries)
                    .all(|(a, b)| a.path == b.path),
            DAMAGED,
        )?;
        let intent = read_record(&self.log.join(if which == APPLIED { START } else { UNDO }))?;
        require(
            receipt.key == format!("{which}:{}", self.fingerprint)
                && hash(&receipt.pack()?)?.as_bytes() == intent,
            DAMAGED,
        )?;
        Ok(receipt)
    }
    fn verify(&self) -> Result<Vec<File>> {
        let (id, mut pins) = folder(&self.log)?;
        require(
            id == self.before.log_id
                && hash(&read_record(&self.log.join(BASE))?)? == self.fingerprint,
            DAMAGED,
        )?;
        let (id, roots) = folder(&self.before.root)?;
        require(id == self.before.root_id, CONFLICT)?;
        pins.extend(roots);
        let (git_state, git_handles) = git(&self.before.root)?;
        require(git_state == self.before.git, "REPOSITORY_CHANGED")?;
        pins.extend(git_handles);
        Ok(pins)
    }
    fn candidate(&self) -> Result<Record> {
        let (work_id, _pins) = folder(&self.work)?;
        require(work_id == self.before.work_id, UNSAFE)?;
        let mut next = self.before.clone();
        next.key = format!("review:{}", self.fingerprint);
        let mut n = 0;
        for e in &mut next.entries {
            let (image, _p) = inspect(&self.work.join(&e.path))?;
            n += image.bytes.len();
            require(n <= TOTAL, "SELECTION_TOO_LARGE")?;
            e.image = image;
        }
        Ok(next)
    }
    /// Return an exact approval key and full text diff. The key binds the
    /// selection, the original snapshot, the checked work and the run nonce.
    pub fn preview(&self) -> Result<(String, String)> {
        let _gate = guard(&self.log)?;
        let _pins = self.verify()?;
        let next = match self.status()? {
            "draft" => {
                self.before.matches()?;
                self.candidate()?
            }
            "applied" | "undone" => self.receipt(APPLIED)?,
            _ => return Err(RECOVERY.into()),
        };
        let mut diff = String::new();
        for (a, b) in self.before.entries.iter().zip(&next.entries) {
            if !a.image.same_content(&b.image) {
                record::diff(&mut diff, a, b)?;
            }
        }
        Ok((hash(&next.pack()?)?, diff))
    }
    /// Commit only the exact approved candidate, once.
    pub fn apply(&mut self, digest: &str) -> Result<()> {
        self.commit(Some(digest), None)
    }
    /// Restore the immutable pre-apply snapshot after revalidating files.
    pub fn undo(&mut self) -> Result<()> {
        self.commit(None, None)
    }
    /// Resolve interrupted transactions by observing both the project and
    /// immutable receipt. Never replay a write on an inconclusive result.
    pub fn recover(&mut self) -> Result<()> {
        let _gate = guard(&self.log)?;
        let _pins = self.verify()?;
        let _lease = disk::lease()?;
        #[cfg(target_os = "linux")]
        sys::recover(&self.before.root, &self.log).map_err(|_| RECOVERY)?;
        self.state = self.status()?;
        let existing = match self.state {
            "applied" => self.receipt(APPLIED)?,
            "undone" => self.receipt(UNDONE)?,
            "recovery_required" if plain(&self.log.join(UNDO))? => {
                self.receipt(APPLIED)?.matches()?;
                let archived = self
                    .log
                    .join(format!("aborted-{}.dd", sys::nonce().map_err(|_| IO)?));
                fs::rename(self.log.join(UNDO), archived).map_err(|_| RECOVERY)?;
                self.state = "applied";
                return Ok(());
            }
            "recovery_required" => {
                self.before.matches()?;
                journal(&self.log.join(RESTORED), self.fingerprint.as_bytes())?;
                self.state = "restored";
                return Ok(());
            }
            "restored" => self.before.clone(),
            _ => return Err("NOTHING_TO_RECOVER".into()),
        };
        existing.matches()
    }
}
