//! Linux installation identity. An administrator-owned Ollama in the
//! standard system directories is accepted; user installations require a
//! digest explicitly set in DayDream's process environment.
use super::Product;
use sha2::{Digest, Sha256};
use std::{fs::File, io::Read, os::unix::fs::MetadataExt, path::Path, sync::Mutex};
pub(super) fn matches_product(product: Product, path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|s| s.to_str()) else {
        return false;
    };
    match product {
        Product::Ollama => name == "ollama",
        Product::Studio => matches!(
            name,
            "lm-studio" | "lmstudio" | "llmster" | "LM Studio" | "lm-studio-bin"
        ),
        Product::Link => name == "lms",
    }
}
fn system_ollama(path: &Path) -> bool {
    matches!(
        path.to_str(),
        Some("/usr/bin/ollama" | "/usr/local/bin/ollama")
    ) && path.ancestors().all(|part| {
        part.symlink_metadata()
            .is_ok_and(|m| !m.is_symlink() && m.uid() == 0 && m.mode() & 0o022 == 0)
    })
}
type Stamp = (u64, u64, i64, i64, u64);
fn stamp(file: &File) -> Option<Stamp> {
    let m = file.metadata().ok()?;
    if !m.is_file() || m.len() > 1 << 30 || m.mode() & 0o111 == 0 || m.mode() & 0o6022 != 0 {
        return None;
    }
    Some((m.dev(), m.ino(), m.ctime(), m.ctime_nsec(), m.len()))
}
fn fingerprint(file: &File, key: Stamp) -> Option<String> {
    // Recheck the pinned inode and its ctime before reusing the digest.
    static LAST: Mutex<Option<(Stamp, String)>> = Mutex::new(None);
    if let Some((_, hash)) = LAST
        .lock()
        .ok()?
        .as_ref()
        .filter(|(stamp, _)| *stamp == key)
    {
        return Some(hash.clone());
    }
    let mut h = Sha256::new();
    let mut buf = [0; 64 * 1024];
    let mut reader = file.take(key.4 + 1);
    let mut read = 0;
    loop {
        let size = reader.read(&mut buf).ok()?;
        if size == 0 {
            break;
        }
        h.update(&buf[..size]);
        read += size as u64;
    }
    if read != key.4 || stamp(file)? != key {
        return None;
    }
    let result = format!("{:x}", h.finalize());
    *LAST.lock().ok()? = Some((key, result.clone()));
    Some(result)
}
pub(super) fn trusted(
    product: Product,
    path: &Path,
    expected: Option<(u64, u64)>,
) -> Option<String> {
    if !matches_product(product, path) || path.to_str()?.chars().any(char::is_control) {
        return None;
    }
    let (_, pins) = super::files::pin_parent(path.to_str()?).ok()?;
    let file = super::files::pinned_file(path.to_str()?, &pins, false).ok()?;
    let key = stamp(&file)?;
    if expected.is_some_and(|id| id != (key.0, key.1)) {
        return None;
    }
    let var = match product {
        Product::Ollama => "DD_OLLAMA_SHA256",
        Product::Studio => "DD_LMSTUDIO_SHA256",
        Product::Link => "DD_LMS_SHA256",
    };
    let hash = fingerprint(&file, key)?;
    match std::env::var_os(var) {
        Some(pin) if hash.eq_ignore_ascii_case(pin.to_str()?) => Some(hash),
        None if product == Product::Ollama && system_ollama(path) => Some(hash),
        _ => None,
    }
}
