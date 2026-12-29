//! Preserve v2 repository fingerprints across runtimes. The adapter supplies
//! Git's read-only plumbing results and the UTF-16 sorted relative paths.
//! Reopen each parent by its own name and pin it until the digest is final.
use crate::{Result, V};
#[cfg(any(windows, target_os = "linux"))]
use crate::{list, require, text};
#[cfg(any(windows, target_os = "linux"))]
fn quote(value: &str) -> Result<String> {
    require(!value.chars().any(char::is_control), "UNSAFE_PATH")?;
    Ok(format!(
        "\"{}\"",
        value.replace('\\', "\\\\").replace('"', "\\\"")
    ))
}
#[cfg(any(windows, target_os = "linux"))]
pub fn capture(v: &V) -> Result<V> {
    use dd_owner::ntfs;
    use std::{collections::HashSet, path::Path};
    const BAD: &str = "UNSAFE_PATH";
    let git = text(v, "git")?;
    require(
        git == "null" || (git.starts_with('{') && git.ends_with('}')),
        "REPOSITORY_CHANGED",
    )?;
    let root = Path::new(text(v, "root")?);
    let mut dirs = vec![root.to_owned()];
    let mut seen = HashSet::from([root.to_owned()]);
    let mut files = Vec::new();
    for p in list(v, "selected")? {
        let name = p.text().ok_or(BAD)?;
        require(
            !name.contains(['\\', ':'])
                && name
                    .split('/')
                    .all(|part| !part.is_empty() && !part.ends_with([' ', '.'])),
            BAD,
        )?;
        let file = root.join(name.replace('/', std::path::MAIN_SEPARATOR_STR));
        let parent = file.parent().ok_or(BAD)?;
        if seen.insert(parent.to_owned()) {
            dirs.push(parent.to_owned());
        }
        files.push(quote(name)?);
    }
    let mut ids = Vec::new();
    let mut pins = Vec::new();
    for dir in dirs {
        let path = dir.join("__identity__");
        let (id, handles) = ntfs::pin_parent(path.to_str().ok_or(BAD)?).map_err(|_| BAD)?;
        let (dev, ino) = id.split_once(':').ok_or(BAD)?;
        pins.push(handles);
        ids.push(format!(
            "[{},\"{dev}\",\"{ino}\"]",
            quote(dir.to_str().ok_or(BAD)?)?
        ));
    }
    let serialized = format!("[[{}],[{}],{git}]", ids.join(","), files.join(","));
    ntfs::digest(serialized.as_bytes())
        .map(V::from)
        .map_err(|_| "REPOSITORY_CHANGED")
}
#[cfg(not(any(windows, target_os = "linux")))]
pub fn capture(_: &V) -> Result<V> {
    Err("UNSAFE_PATH")
}
