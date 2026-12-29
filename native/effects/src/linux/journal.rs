//! Receipt-last coordinated renames. A durable journal identifies both sides
//! of every rename. Undo a prefix only when every observed identity agrees.
//! A concurrent edit or a foreign name leaves the journal for inspection.
use super::{
    CHANGED, File, INVALID, OFlags, Outcome, Path, PathBuf, current, errno, flush_parent, io_err,
    leaf, name, nonce, ntfs, open, parent,
};
use crate::UNKNOWN;
use rustix::fs::{AtFlags, RenameFlags, renameat_with, unlinkat};
use serde::{Deserialize, Serialize};
use std::io::{Read, Write};

const MARKER: &str = ".linux-effects.pending";
const MAX: u64 = 1024 * 1024;
pub(super) type Label = String;

pub(super) fn stamp(file: &File) -> Outcome<Label> {
    let (id, meta) = if file.metadata().map_err(io_err)?.is_dir() {
        ntfs::directory(file)?
    } else {
        ntfs::inspect(file, "-", 16 * 1024 * 1024)?
    };
    ntfs::digest(format!("{id}\t{meta}").as_bytes())
}
fn at(path: &str) -> Outcome<Option<Label>> {
    current(path, false, true)?.as_ref().map(stamp).transpose()
}
fn dir_id(path: &str) -> Outcome<String> {
    Ok(ntfs::pin_parent(path)?.0)
}

pub(super) fn remove(path: &str, is_dir: bool) -> Outcome<()> {
    let d = parent(path)?;
    unlinkat(
        &d,
        leaf(path)?,
        if is_dir {
            AtFlags::REMOVEDIR
        } else {
            AtFlags::empty()
        },
    )
    .map_err(errno)?;
    d.sync_all().map_err(io_err)
}
fn rename(from: &str, to: &str, exchange: bool, dirs: (&str, &str)) -> Outcome<()> {
    use std::os::unix::fs::MetadataExt;
    let src = parent(from)?;
    let dst = parent(to)?;
    let identity = |dir: &File| -> Outcome<String> {
        let m = dir.metadata().map_err(io_err)?;
        Ok(format!("{}:{}", m.dev(), m.ino()))
    };
    if identity(&src)? != dirs.0 || identity(&dst)? != dirs.1 {
        return Err(CHANGED);
    }
    let flags = if exchange {
        RenameFlags::EXCHANGE
    } else {
        RenameFlags::NOREPLACE
    };
    renameat_with(&src, leaf(from)?, &dst, leaf(to)?, flags).map_err(errno)?;
    src.sync_all().and_then(|_| dst.sync_all()).map_err(io_err)
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Change {
    pub from: String,
    pub to: String,
    pub source: Label,
    pub original: Option<Label>,
    pub temporary_from: bool,
    temporary_to: bool,
    src_dir: String,
    dst_dir: String,
    chain: Vec<(String, Label)>,
}
impl Change {
    pub fn plan(
        from: &str,
        to: &str,
        exists: bool,
        temporary_from: bool,
        temporary_to: bool,
        chain: Vec<(String, Label)>,
    ) -> Outcome<Self> {
        let original = at(to)?;
        if exists != original.is_some() || from == to {
            return Err(CHANGED);
        }
        let change = Self {
            from: from.into(),
            to: to.into(),
            source: at(from)?.ok_or(CHANGED)?,
            original,
            temporary_from,
            temporary_to,
            src_dir: dir_id(from)?,
            dst_dir: dir_id(to)?,
            chain,
        };
        change.check_chain(from)?;
        Ok(change)
    }
    fn check_chain(&self, base: &str) -> Outcome<()> {
        for (i, (tail, label)) in self.chain.iter().enumerate() {
            let path = child(base, tail);
            if at(name(&path)?)?.as_ref() != Some(label) {
                return Err(CHANGED);
            }
            let mut entries = std::fs::read_dir(&path).map_err(io_err)?;
            let next = entries
                .next()
                .transpose()
                .map_err(io_err)?
                .map(|f| f.path());
            if entries.next().is_some()
                || next != self.chain.get(i + 1).map(|(p, _)| child(base, p))
            {
                return Err(CHANGED);
            }
        }
        Ok(())
    }
    fn state(&self) -> Outcome<(Option<Label>, Option<Label>)> {
        if dir_id(&self.from)? != self.src_dir || dir_id(&self.to)? != self.dst_dir {
            return Err(CHANGED);
        }
        Ok((at(&self.from)?, at(&self.to)?))
    }
    fn unchanged(&self) -> Outcome<bool> {
        Ok(self.state()? == (Some(self.source.clone()), self.original.clone()))
    }
    fn published(&self) -> Outcome<bool> {
        Ok(self.state()? == (self.original.clone(), Some(self.source.clone())))
    }
    pub fn apply(&self, expected: &str) -> Outcome<()> {
        if self.source != expected || !self.unchanged()? {
            return Err(CHANGED);
        }
        self.check_chain(&self.from)?;
        rename(
            &self.from,
            &self.to,
            self.original.is_some(),
            (&self.src_dir, &self.dst_dir),
        )?;
        if !self.published()? {
            return Err(UNKNOWN);
        }
        self.check_chain(&self.to)
    }
    fn reverse(&self) -> Outcome<()> {
        if self.published()? {
            self.check_chain(&self.to)?;
            rename(
                &self.to,
                &self.from,
                self.original.is_some(),
                (&self.dst_dir, &self.src_dir),
            )?;
        }
        if self.unchanged()? {
            return Ok(());
        }
        // Repeating recovery after a previous temporary has been cleaned.
        if self.temporary_from && self.state()? == (None, self.original.clone()) {
            Ok(())
        } else {
            Err(UNKNOWN)
        }
    }
    fn cleanup(&self, committed: bool) -> Outcome<()> {
        let (path, expected) = match (
            committed,
            self.temporary_from,
            self.temporary_to,
            &self.original,
        ) {
            (true, true, false, Some(old)) => (&self.from, old),
            (true, false, true, None) => (&self.to, &self.source),
            (false, true, false, _) => (&self.from, &self.source),
            _ => return Ok(()),
        };
        if dir_id(path)?
            != if path == &self.from {
                self.src_dir.clone()
            } else {
                self.dst_dir.clone()
            }
        {
            return Err(UNKNOWN);
        }
        if at(path)?.is_none() {
            return Ok(());
        }
        if at(path)?.as_ref() != Some(expected) {
            return Err(UNKNOWN);
        }
        if self.chain.is_empty() {
            return remove(path, false);
        }
        for (suffix, label) in self.chain.iter().rev() {
            let p = child(path, suffix);
            if !p.try_exists().map_err(io_err)? {
                continue;
            }
            if at(name(&p)?)?.as_ref() != Some(label) {
                return Err(UNKNOWN);
            }
            remove(name(&p)?, true)?;
        }
        Ok(())
    }
}
fn child(base: &str, tail: &str) -> PathBuf {
    if tail.is_empty() {
        PathBuf::from(base)
    } else {
        Path::new(base).join(tail)
    }
}

fn temporary(path: &str) -> bool {
    leaf(path)
        .ok()
        .and_then(|s| s.strip_prefix(".ac-"))
        .and_then(|s| s.strip_suffix(".tmp"))
        .is_some_and(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
}
fn validate(steps: &[Change], root: &Path, log: &Path) -> Outcome<()> {
    let receipt = steps.last().ok_or(INVALID)?;
    if steps.len() > 64
        || Path::new(&receipt.to).parent() != Some(log)
        || !receipt.temporary_from
        || receipt.original.is_some()
        || !(receipt.to.ends_with(".dd") || receipt.to.ends_with(".undo"))
    {
        return Err(INVALID);
    }
    for s in steps {
        for (v, owned) in [(&s.from, s.temporary_from), (&s.to, s.temporary_to)] {
            let p = Path::new(v);
            if !p.is_absolute()
                || p.components()
                    .any(|c| matches!(c, std::path::Component::ParentDir))
                || (!p.starts_with(root) && p.parent() != Some(log))
                || (owned != temporary(v))
            {
                return Err(INVALID);
            }
        }
        if s.temporary_to && (s.temporary_from || s.original.is_some()) || s.chain.len() > 16 {
            return Err(INVALID);
        }
        for (i, (suffix, _)) in s.chain.iter().enumerate() {
            if (i == 0 && !suffix.is_empty())
                || i > 0 && Path::new(suffix).parent() != Some(Path::new(&s.chain[i - 1].0))
                || suffix.split('/').any(|part| matches!(part, "." | ".."))
            {
                return Err(INVALID);
            }
        }
    }
    Ok(())
}

pub(crate) fn pending(log: &Path) -> Outcome<bool> {
    Ok(current(name(&log.join(MARKER))?, false, false)?.is_some())
}
fn write(log: &Path, steps: &[Change]) -> Outcome<()> {
    let data = serde_json::to_vec(steps).map_err(|_| INVALID)?;
    if data.len() as u64 > MAX {
        return Err(INVALID);
    }
    let temp = log.join(format!(".ac-{}.tmp", nonce()?));
    let file = name(&temp)?;
    let mut f = open(file, OFlags::CREATE | OFlags::EXCL | OFlags::WRONLY)?.ok_or(INVALID)?;
    f.write_all(ntfs::digest(&data)?.as_bytes())
        .and_then(|_| f.write_all(&data))
        .and_then(|_| f.sync_all())
        .map_err(io_err)?;
    let id = dir_id(file)?;
    rename(file, name(&log.join(MARKER))?, false, (&id, &id))
}

fn finish(steps: &[Change], log: Option<&Path>, published: bool) -> Outcome<()> {
    if !published {
        for change in steps.iter().rev() {
            change.reverse()?
        }
    }
    for change in steps {
        change.cleanup(published)?
    }
    if let Some(log) = log {
        remove(name(&log.join(MARKER))?, false)?;
    }
    Ok(())
}

pub(crate) fn recover(root: &Path, log: &Path) -> Outcome<()> {
    let Some(f) = current(name(&log.join(MARKER))?, false, false)? else {
        return Ok(());
    };
    let mut data = Vec::new();
    f.take(MAX + 65).read_to_end(&mut data).map_err(io_err)?;
    let (sum, body) = data.split_at_checked(64).ok_or(INVALID)?;
    if body.len() as u64 > MAX || sum != ntfs::digest(body)?.as_bytes() {
        return Err(UNKNOWN);
    }
    let steps: Vec<Change> = serde_json::from_slice(body).map_err(|_| INVALID)?;
    validate(&steps, root, log)?;
    let committed = steps.last().ok_or(INVALID)?.published()?;
    finish(&steps, Some(log), committed)
}
pub(super) fn commit(
    steps: Vec<Change>,
    scope: Option<(PathBuf, PathBuf)>,
    handoff: impl FnOnce(),
) -> Outcome<()> {
    let last = steps.last().ok_or(INVALID)?;
    for change in &steps {
        if !change.unchanged()? {
            return Err(CHANGED);
        }
        flush_parent(&change.from)?;
    }
    let log = scope.as_ref().map(|(_, log)| log.as_path());
    if let Some((root, log)) = &scope {
        validate(&steps, root, log)?;
        write(log, &steps)?;
    } else if steps.len() != 1 {
        return Err(INVALID);
    }
    handoff();
    for change in &steps {
        if let Err(e) = change.apply(&change.source) {
            if last.published()? {
                return Err(UNKNOWN);
            }
            finish(&steps, log, false).map_err(|_| UNKNOWN)?;
            return Err(e);
        }
    }
    finish(&steps, log, true).map_err(|_| UNKNOWN)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    struct Example {
        base: PathBuf,
        root: PathBuf,
        log: PathBuf,
        steps: Vec<Change>,
    }
    impl Example {
        fn prepared() -> Self {
            let base =
                std::env::temp_dir().join(format!("daydream-linux-journal-{}", nonce().unwrap()));
            fs::create_dir(&base).unwrap();
            let root = base.join("코드");
            let log = base.join("changes");
            fs::create_dir(&root).unwrap();
            fs::create_dir(&log).unwrap();
            let mut steps = vec![];
            for (dir, key, payload, existing) in [
                (&root, "one.txt", "updated", true),
                (&root, "two.txt", "created", false),
                (&log, "applied.dd", "receipt", false),
            ] {
                let path = dir.join(key);
                if existing {
                    fs::write(&path, "original").unwrap();
                }
                let tmp = dir.join(format!(".ac-{}.tmp", nonce().unwrap()));
                fs::write(&tmp, payload).unwrap();
                steps.push(
                    Change::plan(
                        name(&tmp).unwrap(),
                        name(&path).unwrap(),
                        existing,
                        true,
                        false,
                        vec![],
                    )
                    .unwrap(),
                );
            }
            write(&log, &steps).unwrap();
            Self {
                base,
                root,
                log,
                steps,
            }
        }
    }
    impl Drop for Example {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.base).unwrap()
        }
    }
    #[test]
    fn every_interrupted_prefix_rolls_back_until_the_receipt_is_present() {
        for count in 0..=3 {
            let case = Example::prepared();
            for step in case.steps.iter().take(count) {
                step.apply(&step.source).unwrap()
            }
            assert!(pending(&case.log).unwrap());
            recover(&case.root, &case.log).unwrap();
            recover(&case.root, &case.log).unwrap();
            assert!(!pending(&case.log).unwrap());
            assert_eq!(
                fs::read_to_string(case.root.join("one.txt")).unwrap(),
                if count == 3 { "updated" } else { "original" }
            );
            assert_eq!(case.root.join("two.txt").exists(), count == 3);
            assert_eq!(case.log.join("applied.dd").exists(), count == 3);
            for step in &case.steps {
                assert!(!Path::new(&step.from).exists())
            }
        }
    }
    #[test]
    fn recovery_preserves_intervening_edits_and_refuses_a_moved_root() {
        let case = Example::prepared();
        let step = &case.steps[0];
        step.apply(&step.source).unwrap();
        assert!(recover(&case.log, &case.log).is_err());
        fs::write(&step.to, "edited after interruption").unwrap();
        assert!(recover(&case.root, &case.log).is_err());
        assert!(pending(&case.log).unwrap());
        assert_eq!(
            fs::read_to_string(&step.to).unwrap(),
            "edited after interruption"
        );
        assert_eq!(fs::read_to_string(&step.from).unwrap(), "original");
    }
}
