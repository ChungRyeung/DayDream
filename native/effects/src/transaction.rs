//! Stage in a private transaction, persist an intention in the PC daemon,
//! then revalidate under the transaction lock before one explicit commit.
#![forbid(unsafe_code)]
mod workspace;
use super::{
    CHANGED, FAILED, INVALID, Outcome,
    sys::{self, Transaction},
    wire::{Input, check},
};
use dd_owner::ntfs;
use std::{
    fs::File,
    io::{self, Write},
    path::Path,
};
pub use workspace::{Workspace, project_files};

pub(crate) fn temporary(path: &str) -> Outcome<String> {
    let parent = Path::new(path)
        .parent()
        .and_then(Path::to_str)
        .ok_or(INVALID)?;
    Ok(format!(
        "{parent}{}.ac-{}.tmp",
        std::path::MAIN_SEPARATOR,
        sys::nonce()?
    ))
}

fn metadata(s: &str) -> Outcome<(u32, i64, i64, &str)> {
    let parts: Vec<_> = s.split(':').collect();
    let [flags, created, modified, hash] = parts.as_slice() else {
        return Err(INVALID);
    };
    let flags = flags.parse().map_err(|_| INVALID)?;
    let created = created.parse().map_err(|_| INVALID)?;
    let modified = modified.parse().map_err(|_| INVALID)?;
    check(
        ((cfg!(windows) && matches!(flags, 0x20 | 0x2020))
            || (cfg!(target_os = "linux") && flags <= 0o777 && created == 1))
            && created > 0
            && modified >= 0
            && hash.len() == 64
            && hash.bytes().all(|b| b.is_ascii_hexdigit()),
        INVALID,
    )?;
    Ok((flags, created, modified, hash))
}

fn stage(
    tx: &Transaction,
    temp: &str,
    parent: &str,
    bytes: &[u8],
    wanted: &str,
    limit: u32,
) -> Outcome<(String, String)> {
    {
        let mut file = tx.stage(temp)?;
        file.write_all(bytes).map_err(sys::io_err)?;
        file.sync_all().map_err(sys::io_err)?;
    }
    if wanted != "-" {
        let (flags, created, modified, _) = metadata(wanted)?;
        tx.restore(temp, flags, created, modified)?;
    }
    // Bind the Linux transfer to the same staged bytes that appear in the
    // receipt. The retained lock also covers the gap before publication.
    #[cfg(target_os = "linux")]
    tx.lock(temp)?;
    let (planned, observed) = ntfs::inspect(&tx.inspect(temp)?, parent, limit)?;
    check(
        planned.ends_with(&format!(":{}", ntfs::digest(bytes)?)),
        INVALID,
    )?;
    if wanted != "-" {
        let a = metadata(wanted)?;
        let b = metadata(&observed)?;
        check(
            a.0 == b.0 && a.1 == b.1 && (a.2 == 0 || a.2 == b.2) && a.3 == b.3,
            INVALID,
        )?;
    }
    Ok((planned, observed))
}

pub(crate) fn probe(input: &mut Input) -> Outcome<()> {
    for _ in 0..input.count(64)? {
        let path = input.path()?;
        let target = input.line(128)?;
        let (parent, _pins) = ntfs::pin_parent(&path)?;
        let tx = Transaction::new()?;
        stage(&tx, &temporary(&path)?, &parent, &[1], &target, 1)?;
        // Dropping a non-committed transaction abandons every temporary.
    }
    Ok(())
}

pub(crate) fn apply(input: &mut Input, limit: u32) -> Outcome<()> {
    let path = input.path()?;
    let expected = input.line(240)?;
    let encoded = input.line((limit as usize).div_ceil(3) * 4)?;
    let prior = input.line(128)?;
    let target = input.line(128)?;
    let (parent, _pins) = ntfs::pin_parent(&path)?;
    let absent = format!("{parent}:absent");
    let existed = expected != absent;
    let same = |file: &File| -> Outcome<()> {
        let (id, attributes) = ntfs::inspect(file, &parent, limit)?;
        check(
            existed && id == expected && (prior == "-" || attributes == prior),
            CHANGED,
        )?;
        ntfs::streams(&path)
    };
    let tx = Transaction::new()?;
    let temp = temporary(&path)?;
    let (planned, observed, source) = if encoded == "-" {
        check(existed, INVALID)?;
        if target != "-" {
            metadata(&target)?;
        }
        (absent, "-".to_string(), None)
    } else {
        let bytes = sys::decode(&encoded, limit)?;
        let (planned, observed) = stage(&tx, &temp, &parent, &bytes, &target, limit)?;
        (planned, observed, Some(temp.as_str()))
    };
    {
        let original = sys::current(&path, false, false)?;
        if let Some(file) = original.as_ref() {
            same(file)?
        } else {
            check(!existed, CHANGED)?
        }
        let challenge = sys::nonce()?;
        let mut output = io::stdout().lock();
        writeln!(output, "{planned}|{observed}|{challenge}").map_err(|_| FAILED)?;
        output.flush().map_err(|_| FAILED)?;
        check(
            input.line(48).map_err(|_| 37u8)? == format!("COMMIT {challenge}"),
            37,
        )?;
    }
    if existed {
        // Check the exact source again after the shared/exclusive handle gap.
        // The TxF lock remains held after closing this handle.
        let file = tx.lock(&path)?;
        let (id, attrs) = ntfs::inspect(&file, &parent, limit)?;
        check(id == expected && (prior == "-" || attrs == prior), CHANGED)?;
        drop(file);
        ntfs::streams(&path)?;
    }
    tx.publish(&path, source, existed)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(windows)]
    #[test]
    fn only_roundtrippable_attributes_are_accepted() {
        let s = "a".repeat(64);
        assert!(metadata(&format!("32:1:0:{s}")).is_ok());
        assert!(metadata(&format!("8224:1:17:{s}")).is_ok());
        for prefix in ["33:1:1", "32:0:1", "32:1:-1", "128:1:2"] {
            assert!(metadata(&format!("{prefix}:{s}")).is_err());
        }
    }
    #[test]
    fn decode_limits_are_on_original_bytes() {
        assert_eq!(sys::decode("AP8=", 2).unwrap(), [0, 255]);
        assert_eq!(sys::decode("", 1).unwrap(), Vec::<u8>::new());
        assert!(sys::decode("AP8=", 1).is_err());
        assert!(sys::decode("%%==", 100).is_err());
    }
}
