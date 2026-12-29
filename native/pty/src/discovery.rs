//! Explicitly selected native Linux CLI binaries. Resolve distribution
//! symlinks once. Do not execute npm shims, shell scripts or relative PATHs.
#![forbid(unsafe_code)]
use crate::harness::UNSAFE;
use std::{
    env,
    fs::{self, File, OpenOptions},
    io::Read,
    os::unix::fs::{MetadataExt, OpenOptionsExt},
    path::{Component, Path, PathBuf},
};
pub(crate) fn normal(path: &Path) -> bool {
    path.is_absolute()
        && path
            .to_str()
            .is_some_and(|s| !s.contains(['\n', '\r', '\0', '"']))
        && !path.components().any(|p| matches!(p, Component::ParentDir))
        && path
            .ancestors()
            .all(|p| fs::symlink_metadata(p).is_ok_and(|m| !m.is_symlink()))
}
pub(crate) fn pin(path: &Path) -> Result<File, String> {
    if !normal(path) || !path.is_file() {
        return Err(UNSAFE.into());
    }
    let user = fs::metadata("/proc/self").map_err(|_| UNSAFE)?.uid();
    for dir in path.ancestors().skip(1) {
        let m = fs::symlink_metadata(dir).map_err(|_| UNSAFE)?;
        if !m.is_dir()
            || (m.uid() != user && m.uid() != 0)
            || (m.mode() & 0o022 != 0 && m.mode() & 0o1000 == 0)
        {
            return Err(UNSAFE.into());
        }
    }
    let mut file = OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(path)
        .map_err(|_| UNSAFE)?;
    let m = file.metadata().map_err(|_| UNSAFE)?;
    let mut magic = [0u8; 4];
    if !m.is_file()
        || (m.uid() != 0 && m.uid() != user)
        || m.mode() & 0o6022 != 0
        || m.mode() & 0o111 == 0
        || file.read_exact(&mut magic).is_err()
        || &magic != b"\x7fELF"
    {
        return Err(UNSAFE.into());
    }
    Ok(file)
}
fn native(path: &Path, provider: &str) -> Option<PathBuf> {
    if !path.is_absolute() || path.file_name()? != provider {
        return None;
    }
    let resolved = path.canonicalize().ok()?;
    if pin(&resolved).is_ok() {
        return Some(resolved);
    }
    if provider != "codex" || !resolved.ends_with("@openai/codex/bin/codex.js") {
        return None;
    }
    let package = resolved.parent()?.parent()?;
    let (arch, dist) = match env::consts::ARCH {
        "x86_64" => ("x86_64", "x64"),
        "aarch64" => ("aarch64", "arm64"),
        _ => return None,
    };
    let platform = format!("codex-linux-{dist}");
    let binary = format!("vendor/{arch}-unknown-linux-musl/codex/codex");
    [
        package.to_owned(),
        package.join("node_modules/@openai").join(&platform),
        package.parent()?.join(platform),
    ]
    .into_iter()
    .filter_map(|p| p.join(&binary).canonicalize().ok())
    .find(|p| pin(p).is_ok())
}

pub(crate) fn find(provider: &str) -> Option<PathBuf> {
    if !matches!(provider, "codex" | "claude" | "ollama") {
        return None;
    }
    if provider != "ollama"
        && let Some(path) = env::var_os(format!("AC_{}_EXE", provider.to_ascii_uppercase()))
            .filter(|p| !p.is_empty())
    {
        return native(Path::new(&path), provider);
    }
    let mut paths = vec![];
    if provider == "codex"
        && let Some(p) = env::var_os("CODEX_APP_RUNTIME_CLI_PATH")
    {
        paths.push(PathBuf::from(p));
    }
    if let Some(home) = env::var_os("HOME") {
        paths.push(PathBuf::from(home).join(".local/bin").join(provider))
    }
    if let Some(path) = env::var_os("PATH") {
        paths.extend(
            env::split_paths(&path)
                .filter(|p| p.is_absolute())
                .map(|dir| dir.join(provider)),
        )
    }
    paths.into_iter().find_map(|p| native(&p, provider))
}
