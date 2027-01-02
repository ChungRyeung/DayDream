//! Small per-profile UI preferences. Never read a workspace configuration as UI state.
#![forbid(unsafe_code)]
use std::{
    fs,
    io::Write,
    path::PathBuf,
    sync::{
        LazyLock,
        atomic::{AtomicBool, Ordering},
    },
};
const LIMIT: usize = 65536;
fn path(key: &str, create: bool) -> Option<PathBuf> {
    if !matches!(
        key,
        "theme" | "language" | "terminals" | "panel" | "layouts"
    ) {
        return None;
    }
    // Do not put UI files into an uninitialized profile. Its cutover
    // deliberately rejects foreign contents on first activation.
    #[cfg(target_os = "linux")]
    let root = dd_client::data_dir()?;
    #[cfg(not(target_os = "linux"))]
    let root = dd_client::home().ok()?;
    let folder = root.join("desktop-ui");
    if create && !folder.exists() {
        fs::create_dir_all(&folder).ok()?
    }
    if fs::canonicalize(&folder).ok()? != fs::canonicalize(root).ok()?.join("desktop-ui") {
        return None;
    }
    Some(folder.join(format!("{key}.txt")))
}
pub fn load(key: &str) -> Option<String> {
    let file = path(key, false)?;
    let meta = file.symlink_metadata().ok()?;
    if !meta.is_file() || meta.len() > LIMIT as u64 {
        return None;
    }
    fs::read_to_string(file).ok()
}
pub fn save(key: &str, value: &str) {
    if value.len() > LIMIT {
        return;
    }
    let Some(to) = path(key, true) else { return };
    let tmp = to.with_extension(format!("{}.tmp", std::process::id()));
    if let Ok(mut f) = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(&tmp)
    {
        let ok = f.write_all(value.as_bytes()).is_ok();
        drop(f);
        if !ok || fs::rename(&tmp, to).is_err() {
            let _ = fs::remove_file(tmp);
        }
    }
}
static EN: LazyLock<AtomicBool> =
    LazyLock::new(|| AtomicBool::new(load("language").as_deref() == Some("en")));
static LIGHT: LazyLock<AtomicBool> =
    LazyLock::new(|| AtomicBool::new(load("theme").as_deref() == Some("light")));
pub fn english() -> bool {
    EN.load(Ordering::Relaxed)
}
pub fn light() -> bool {
    LIGHT.load(Ordering::Relaxed)
}
pub fn set_english(v: bool) {
    EN.store(v, Ordering::Relaxed);
    save("language", if v { "en" } else { "ko" })
}
pub fn set_light(v: bool) {
    LIGHT.store(v, Ordering::Relaxed);
    save("theme", if v { "light" } else { "dark" })
}
static LABELS: LazyLock<std::collections::HashMap<&'static str, &'static str>> =
    LazyLock::new(|| {
        include_str!("labels.txt")
            .lines()
            .filter_map(|line| line.split_once('|'))
            .collect()
    });
/// Only UI labels, never the input field, terminal or approved diff.
pub fn label(s: &str) -> &str {
    if !english() || s.is_ascii() {
        return s;
    }
    LABELS.get(s).copied().unwrap_or(s)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn ui_strings_are_data_only() {
        assert_eq!(LABELS["캔버스"], "Canvas");
        assert!(path("../outside", true).is_none());
        assert!(
            LABELS
                .values()
                .all(|s| !s.contains(['\t', '\r', '\n', '\0']))
        );
    }
}
