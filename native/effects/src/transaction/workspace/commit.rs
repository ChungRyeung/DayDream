//! Prepare one TxF transaction for every selected change and the receipt.
//! A crash before commit leaves only an intent. The receipt is never created
//! independently of publication, so reconciliation does not guess or retry.
use super::super::{metadata, stage, temporary};
use super::*;
use crate::sys::Transaction;

pub(super) fn map(code: u8) -> String {
    match code {
        31 => "PROJECT_LOCKED",
        32 => CONFLICT,
        33 if cfg!(target_os = "linux") => "FILESYSTEM_TRANSACTION_UNAVAILABLE",
        33 => "NTFS_TRANSACTION_UNAVAILABLE",
        34 => "UNSUPPORTED_METADATA",
        35 => RECOVERY,
        38 => "DISK_FULL",
        _ => IO,
    }
    .into()
}
pub(super) fn replace(
    tx: &Transaction,
    target: &Path,
    current: &Snapshot,
    wanted: &Snapshot,
    undo: bool,
    pins: &mut Vec<File>,
) -> Result<Snapshot> {
    replace_bounded(tx, target, current, wanted, undo, pins, TEXT)
}
pub(super) fn replace_bounded(
    tx: &Transaction,
    target: &Path,
    current: &Snapshot,
    wanted: &Snapshot,
    undo: bool,
    pins: &mut Vec<File>,
    limit: u32,
) -> Result<Snapshot> {
    let path = name(target)?;
    let (parent, parents) = ntfs::pin_parent(path).map_err(map)?;
    pins.extend(parents);
    let temp = temporary(path).map_err(map)?;
    let next = if wanted.exists() {
        let restore = if undo {
            wanted.attrs.clone()
        } else if current.exists() {
            let (flags, created, _, acl) = metadata(&current.attrs).map_err(map)?;
            format!("{flags}:{created}:0:{acl}")
        } else {
            "-".into()
        };
        let (id, attrs) = stage(tx, &temp, &parent, &wanted.bytes, &restore, limit).map_err(map)?;
        Snapshot {
            id,
            attrs,
            bytes: wanted.bytes.clone(),
        }
    } else {
        Snapshot {
            id: format!("{parent}:absent"),
            attrs: "-".into(),
            bytes: vec![],
        }
    };
    // The old handle remains transactionally locked across the rename.
    if current.exists() {
        let f = tx.lock(path).map_err(map)?;
        let (id, attrs) = ntfs::inspect(&f, &parent, limit).map_err(map)?;
        require(id == current.id && attrs == current.attrs, CONFLICT)?;
        drop(f);
        ntfs::streams(path).map_err(map)?;
    } else {
        require(current.id == format!("{parent}:absent"), CONFLICT)?;
    }
    tx.move_staged(
        path,
        wanted.exists().then_some(temp.as_str()),
        current.exists(),
    )
    .map_err(map)?;
    if !current.exists() && next.exists() {
        // NTFS can tunnel the creation timestamp of a recently removed name
        // into a rename. Reconcile inside TxF, before sealing the receipt.
        let inspect = || ntfs::inspect(&tx.inspect(path)?, &parent, limit);
        let (id, attrs) = inspect().map_err(map)?;
        require(id == next.id, CONFLICT)?;
        if attrs != next.attrs {
            let (flags, created, modified, _) = metadata(&next.attrs).map_err(map)?;
            tx.restore(path, flags, created, modified).map_err(map)?;
            let observed = inspect().map_err(map)?;
            require(observed.0 == next.id && observed.1 == next.attrs, CONFLICT)?;
        }
    }
    Ok(next)
}
impl Workspace {
    pub(super) fn commit(
        &mut self,
        approval: Option<&str>,
        subset: Option<(&str, &[String])>,
    ) -> Result<()> {
        let _gate = guard(&self.log)?;
        let mut pins = self.verify()?;
        self.state = self.status()?;
        let (current, mut wanted, intent, mut receipt, mut final_state) =
            if let Some(digest) = approval {
                require(self.state == "draft", "APPROVAL_CONSUMED")?;
                let candidate = self.candidate()?;
                require(hash(&candidate.pack()?)? == digest, STALE)?;
                (self.before.clone(), candidate, START, APPLIED, "applied")
            } else {
                require(self.state == "applied", "UNDO_UNAVAILABLE")?;
                (
                    self.receipt(APPLIED)?,
                    self.before.clone(),
                    UNDO,
                    UNDONE,
                    "undone",
                )
            };
        let partial_name;
        if let Some((digest, paths)) = subset {
            require(
                approval.is_none() && hash(&current.pack()?)? == digest,
                STALE,
            )?;
            if self.restrict_undo(&current, &mut wanted, paths)? {
                partial_name = format!("part-{digest}.dd");
                receipt = &partial_name;
                final_state = "applied";
            }
        }
        let _claim = disk::lease()?;
        current.matches()?;
        let tx = Transaction::new().map_err(map)?;
        #[cfg(target_os = "linux")]
        tx.bind(&current.root, &self.log).map_err(map)?;
        let mut after = current.clone();
        after.key = format!("{receipt}:{}", self.fingerprint);
        let mut changed = false;
        for (a, b) in after.entries.iter_mut().zip(&wanted.entries) {
            let path = current.root.join(&a.path);
            if a.image.same_content(&b.image) {
                let (actual, holds) = inspect(&path)?;
                require(actual == a.image, CONFLICT)?;
                pins.extend(holds);
                continue;
            }
            changed = true;
            a.image = replace(
                &tx,
                &path,
                &a.image,
                &b.image,
                approval.is_none(),
                &mut pins,
            )?;
        }
        require(changed, "NO_CHANGES")?;
        let raw = after.pack()?;
        // Keep the filename shorter than the existing TxF temporary names.
        // The record itself binds the full parent digest, including on reload.
        let published = if let Some(digest) = receipt.strip_prefix("part-") {
            self.log.join(format!("part-{}.dd", &digest[..24]))
        } else {
            self.log.join(receipt)
        };
        let target = name(&published)?;
        let tmp = temporary(target).map_err(map)?;
        let parent = ntfs::pin_parent(target).map_err(map)?;
        let (id, _) = stage(&tx, &tmp, &parent.0, &raw, "-", JOURNAL_MAX as u32).map_err(map)?;
        require(id.ends_with(&hash(&raw)?), DAMAGED)?;
        tx.move_staged(target, Some(&tmp), false).map_err(map)?;
        // Recheck repository, backup and directory IDs immediately before
        // the one-way operation. Previously collected handles are still held.
        let _last = self.verify()?;
        if receipt.starts_with("part-") {
            // A partial undo is self-describing. This immutable, hash-linked
            // record and the changed project files land in one transaction.
            // On interruption the last committed link remains authoritative.
            require(
                hash(&self.receipt(APPLIED)?.pack()?)? == hash(&current.pack()?)?,
                STALE,
            )?;
            tx.commit().map_err(|_| RECOVERY)?;
            require(self.receipt(APPLIED)?.key == after.key, RECOVERY)?;
            return after.matches().map_err(|_| RECOVERY.into());
        }
        let key = hash(&raw)?;
        self.state = "recovery_required";
        journal(&self.log.join(intent), key.as_bytes())?;
        require(
            read_record(&self.log.join(intent))? == key.as_bytes(),
            RECOVERY,
        )?;
        tx.commit().map_err(|_| RECOVERY)?;
        require(self.status()? == final_state, RECOVERY)?;
        after.matches().map_err(|_| RECOVERY)?;
        self.state = final_state;
        Ok(())
    }
}
