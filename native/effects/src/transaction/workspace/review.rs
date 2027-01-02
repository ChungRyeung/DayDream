//! Receipt inspection, hash-linked group Undo and isolated staging.
use super::*;
use std::collections::BTreeSet;

type Changes = Vec<(String, Option<String>, Option<String>)>;

impl Workspace {
    fn point_path(&self, id: &str) -> Result<PathBuf> {
        require(
            id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit()),
            UNSAFE,
        )?;
        let (log, _pins) = folder(&self.log)?;
        require(log == self.before.log_id, DAMAGED)?;
        Ok(self
            .log
            .parent()
            .ok_or(UNSAFE)?
            .join(format!("point-{id}.json")))
    }
    /// Bind a disposable checkpoint to its NTFS identity and exact contents.
    /// Transaction receipts and selection.dd are never addressed by this API.
    pub fn point_info(&self, id: &str) -> Result<(String, Vec<u8>)> {
        use std::io::{Read, Seek};
        let path = self.point_path(id)?;
        let file = name(&path)?;
        let (parent, _pins) = ntfs::pin_parent(file).map_err(commit::map)?;
        let mut f = sys::current(file, false, false)
            .map_err(commit::map)?
            .ok_or(STALE)?;
        let identity = ntfs::inspect(&f, &parent, 16 * 1024 * 1024).map_err(commit::map)?;
        ntfs::streams(file).map_err(commit::map)?;
        let mut raw = vec![];
        f.rewind().map_err(|_| IO)?;
        f.take(16 * 1024 * 1024 + 1)
            .read_to_end(&mut raw)
            .map_err(|_| IO)?;
        require(identity.0.ends_with(&hash(&raw)?), STALE)?;
        Ok((
            hash(format!("{}\n{}", identity.0, identity.1).as_bytes())?,
            raw,
        ))
    }
    pub fn retire_point(&self, id: &str, seal: &str) -> Result<()> {
        let _gate = guard(&self.log)?;
        let _lease = disk::lease()?;
        let _guard = self.verify()?;
        require(
            matches!(self.status()?, "undone" | "draft" | "restored"),
            RECOVERY,
        )?;
        let path = self.point_path(id)?;
        let file = name(&path)?;
        let (parent, _pins) = ntfs::pin_parent(file).map_err(commit::map)?;
        let tx = sys::Transaction::new().map_err(commit::map)?;
        let locked = tx.lock(file).map_err(commit::map)?;
        let (key, attrs) =
            ntfs::inspect(&locked, &parent, 16 * 1024 * 1024).map_err(commit::map)?;
        require(hash(format!("{key}\n{attrs}").as_bytes())? == seal, STALE)?;
        drop(locked);
        ntfs::streams(file).map_err(commit::map)?;
        tx.move_staged(file, None, true).map_err(commit::map)?;
        tx.commit().map_err(commit::map)
    }
    /// Walk immutable partial restores. Each transaction can transition a
    /// changed entry to its exact baseline once, and must leave the rest intact.
    pub(super) fn receipt(&self, which: &str) -> Result<Record> {
        let mut last = self.original_receipt(which)?;
        if which != APPLIED {
            return Ok(last);
        }
        for _ in 0..=self.before.entries.len() {
            let previous = hash(&last.pack()?)?;
            let next = format!("part-{}.dd", &previous[..24]);
            let path = self.log.join(&next);
            if !plain(&path)? {
                return Ok(last);
            }
            let now = Record::unpack(&read_record(&path)?)?;
            require(
                now.key == format!("part-{previous}.dd:{}", self.fingerprint)
                    && now.root == last.root
                    && now.root_id == last.root_id
                    && now.git == last.git
                    && now.work_id == last.work_id
                    && now.log_id == last.log_id
                    && now.entries.len() == last.entries.len(),
                DAMAGED,
            )?;
            let (mut changed, mut remaining) = (false, false);
            for ((old, new), base) in last
                .entries
                .iter()
                .zip(&now.entries)
                .zip(&self.before.entries)
            {
                require(new.path == old.path, DAMAGED)?;
                if new.image != old.image {
                    require(
                        !old.image.same_content(&base.image) && new.image.same_content(&base.image),
                        DAMAGED,
                    )?;
                    changed = true;
                } else if !new.image.same_content(&base.image) {
                    remaining = true
                }
            }
            require(changed && remaining, DAMAGED)?;
            last = now;
        }
        Err(DAMAGED.into())
    }
    pub fn pending_undo_digest(&self) -> Result<Option<String>> {
        if self.state != "applied" {
            return Ok(None);
        }
        let rec = self.receipt(APPLIED)?;
        if !rec.key.starts_with("part-") {
            return Ok(None);
        }
        Ok(Some(hash(&rec.pack()?)?))
    }
    pub(super) fn restrict_undo(
        &self,
        current: &Record,
        wanted: &mut Record,
        paths: &[String],
    ) -> Result<bool> {
        let mut selected = BTreeSet::new();
        for p in paths {
            require(selected.insert(valid_path(p)?), "DUPLICATE_FILE")?
        }
        require(!selected.is_empty(), "EMPTY_SELECTION")?;
        let mut partial = false;
        for (live, prior) in current.entries.iter().zip(&mut wanted.entries) {
            if live.image.same_content(&prior.image) {
                continue;
            }
            if !selected.remove(&live.path) {
                prior.image = live.image.clone();
                partial = true
            }
        }
        require(selected.is_empty(), "NOT_CHANGED")?;
        // On mixed old and new sizes even a subset must fit a valid record.
        require(
            wanted
                .entries
                .iter()
                .map(|e| e.image.bytes.len())
                .sum::<usize>()
                <= TOTAL,
            "SELECTION_TOO_LARGE",
        )?;
        Ok(partial)
    }
    /// The digest identifies the current, possibly partially restored receipt.
    pub fn undo_selected(&mut self, digest: &str, paths: &[String]) -> Result<()> {
        self.commit(None, Some((digest, paths)))
    }
    /// Historical comparison does not assert that disk still matches. Publishing
    /// or restoring always requires a separate fresh live check under lock.
    pub fn review_images(&self) -> Result<(String, Changes)> {
        let _guard = guard(&self.log)?;
        let (id, _pins) = folder(&self.log)?;
        require(
            id == self.before.log_id
                && hash(&read_record(&self.log.join(BASE))?)? == self.fingerprint,
            DAMAGED,
        )?;
        let state = self.status()?;
        let current = match state {
            "draft" => self.candidate()?,
            "applied" => self.receipt(APPLIED)?,
            "undone" => self.original_receipt(APPLIED)?,
            _ => return Err(RECOVERY.into()),
        };
        let changes = Self::images(&self.before)?
            .into_iter()
            .zip(Self::images(&current)?)
            .filter_map(|((path, old), (_, new))| (old != new).then_some((path, old, new)))
            .collect();
        Ok((hash(&current.pack()?)?, changes))
    }
    /// Verify all selected immutable files without trusting the model or
    /// exposing the backup directory as an arbitrary path read primitive.
    pub fn backup_info(&self) -> Result<(usize, usize, String)> {
        let _gate = guard(&self.log)?;
        let (id, _pins) = folder(&self.log)?;
        let raw = read_record(&self.log.join(BASE))?;
        require(
            id == self.before.log_id && hash(&raw)? == self.fingerprint,
            DAMAGED,
        )?;
        self.status()?;
        Ok((
            self.before.entries.len(),
            raw.len(),
            self.fingerprint.clone(),
        ))
    }
    /// Restore a path, move a selected text file or narrow a checked patch
    /// atomically in the private copy only. A stage operation cannot target root.
    pub fn stage_images(&self, expected: &str, edits: &[(String, Option<String>)]) -> Result<()> {
        let _gate = guard(&self.log)?;
        let mut pins = self.verify()?;
        require(
            self.status()? == "draft" && !edits.is_empty(),
            "NOT_EDITABLE",
        )?;
        self.before.matches()?;
        let before = self.candidate()?;
        require(hash(&before.pack()?)? == expected, STALE)?;
        let mut desired = before.clone();
        let mut seen = BTreeSet::new();
        for (file, value) in edits {
            let path = valid_path(file)?;
            require(seen.insert(path.clone()), "DUPLICATE_FILE")?;
            let entry = desired
                .entries
                .iter_mut()
                .find(|e| e.path == path)
                .ok_or("NOT_SELECTED")?;
            let (attrs, bytes) = if let Some(s) = value {
                record::text(s.as_bytes())?;
                ("stage", s.as_bytes().to_owned())
            } else {
                ("-", vec![])
            };
            entry.image = Snapshot {
                id: String::new(),
                attrs: attrs.into(),
                bytes,
            };
        }
        require(
            desired
                .entries
                .iter()
                .map(|e| e.image.bytes.len())
                .sum::<usize>()
                <= TOTAL,
            "SELECTION_TOO_LARGE",
        )?;
        let tx = sys::Transaction::new().map_err(commit::map)?;
        let mut changed = false;
        for (a, b) in before.entries.iter().zip(&desired.entries) {
            if a.image.same_content(&b.image) {
                continue;
            }
            let (path, parents) = self.selected(&a.path)?;
            pins.extend(parents);
            commit::replace(&tx, &path, &a.image, &b.image, false, &mut pins)?;
            changed = true;
        }
        if changed {
            tx.commit().map_err(commit::map)?
        }
        Ok(())
    }
}
