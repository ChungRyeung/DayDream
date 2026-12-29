//! The launch screen only lists bounded source names. Content is read
//! solely when the selected preview is requested. No project file is written.
#![forbid(unsafe_code)]
use super::Result;
use std::{
    fs,
    io::Read,
    path::{Path, PathBuf},
};

pub const BAD: &str = "직접 접근할 수 있는 로컬 프로젝트 폴더를 선택하세요. 링크, 네트워크 경로와 드라이브 루트는 지원하지 않습니다.";
pub const HIDDEN: &str = "표시할 수 없는 파일입니다. 새로고침 후 일반 텍스트 파일을 선택하세요.";
#[derive(Default)]
pub struct Project {
    pub dir: String,
    pub files: Vec<String>,
    pub limited: bool,
}
fn regular(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        if m.file_attributes() & (0x400 | 0x1000 | 0x40000 | 0x400000) != 0 {
            return false;
        }
    }
    !m.is_symlink()
}
pub fn plain(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok_and(|m| regular(&m) && source_file(&m))
}
fn source_file(m: &fs::Metadata) -> bool {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        m.is_file() && m.nlink() == 1
    }
    #[cfg(not(target_os = "linux"))]
    {
        m.is_file()
    }
}

/// Read or exclusively create a file beneath a descriptor-pinned parent.
#[cfg(target_os = "linux")]
pub(super) fn open_local(path: &Path, create: bool) -> Result<fs::File> {
    use dd_owner::ntfs;
    let name = path.to_str().ok_or(HIDDEN)?;
    let (_, pins) = ntfs::pin_parent(name).map_err(|_| HIDDEN)?;
    ntfs::pinned_file(name, &pins, create).map_err(|_| HIDDEN)
}
pub fn directory(path: &Path) -> bool {
    let Some(s) = path.to_str() else { return false };
    if !path.is_absolute()
        || path.parent().is_none()
        || s.encode_utf16().count() > 2048
        || (cfg!(target_os = "linux") && s.contains(['\\', ':']))
        || s.chars().any(char::is_control)
    {
        return false;
    }
    #[cfg(windows)]
    if !s.as_bytes()[0].is_ascii_alphabetic()
        || s.as_bytes().get(1) != Some(&b':')
        || s[2..].contains(':')
        || s[2..].split(['\\', '/']).any(|p| p.ends_with(['.', ' ']))
    {
        return false;
    }
    if path
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return false;
    }
    // Check from root to leaf to avoid walking through a junction.
    path.ancestors()
        .collect::<Vec<_>>()
        .iter()
        .rev()
        .all(|p| fs::symlink_metadata(p).is_ok_and(|m| regular(&m) && m.is_dir()))
}
// Keep the local selector consistent with PC project admission. Private
// databases, saved drafts and ownership files must never become project input.
fn protects(root: &Path, private: &Path) -> bool {
    let key = |path: &Path| {
        let canon = fs::canonicalize(path).unwrap_or_else(|_| path.to_owned());
        #[cfg(target_os = "linux")]
        {
            canon
        }
        #[cfg(not(target_os = "linux"))]
        PathBuf::from(
            canon
                .to_string_lossy()
                .trim_start_matches(r"\\?\")
                .to_lowercase(),
        )
    };
    let a = key(root);
    let b = key(private);
    a.starts_with(&b) || b.starts_with(a)
}
fn source(path: &Path) -> bool {
    let Some(name) = path.file_name().and_then(|n| n.to_str()) else {
        return false;
    };
    let lower = name.to_lowercase();
    if [
        "secret",
        "passwd",
        "password",
        "token",
        "credential",
        "privatekey",
        "id_rsa",
        "keyfile",
        "auth.json",
    ]
    .iter()
    .any(|v| lower.contains(v))
    {
        return false;
    }
    matches!(
        lower.rsplit('.').next(),
        Some(
            "js" | "ts"
                | "jsx"
                | "tsx"
                | "mts"
                | "mjs"
                | "cjs"
                | "rs"
                | "py"
                | "go"
                | "cs"
                | "java"
                | "rb"
                | "php"
                | "kt"
                | "swift"
                | "cpp"
                | "c"
                | "h"
                | "hpp"
                | "md"
                | "html"
                | "css"
                | "scss"
                | "vue"
                | "svelte"
                | "toml"
                | "json"
                | "txt"
                | "dart"
                | "sql"
                | "yaml"
                | "yml"
        )
    )
}
impl Project {
    pub(super) fn validate_targets(&self, names: &[String]) -> Result<()> {
        let mut seen = std::collections::BTreeSet::new();
        for name in names {
            let path = Path::new(&self.dir).join(name);
            if name.len() > 512
                || !seen.insert(name.to_lowercase())
                || name.contains(['\\', ':'])
                || name.chars().any(char::is_control)
                || name.split('/').any(|p| {
                    p.is_empty()
                        || p.starts_with('.')
                        || p.ends_with(['.', ' '])
                        || matches!(
                            p.to_lowercase().as_str(),
                            "target"
                                | "node_modules"
                                | "build"
                                | "vendor"
                                | "dist"
                                | "venv"
                                | "__pycache__"
                        )
                })
                || !source(&path)
                || !path.parent().is_some_and(directory)
                || !matches!(fs::symlink_metadata(&path),Err(e) if e.kind()==std::io::ErrorKind::NotFound)
            {
                return Err("기존 폴더 안의 비어 있는 소스 경로를 중복 없이 지정하세요.");
            }
        }
        Ok(())
    }
    pub fn open(dir: &str) -> Result<Self> {
        let root = Path::new(dir);
        if !directory(root) || dir.len() > 4096 {
            return Err(BAD);
        }
        #[cfg(target_os = "linux")]
        let canonical = fs::canonicalize(root).map_err(|_| BAD)?;
        #[cfg(target_os = "linux")]
        let (root, dir, local) = (
            canonical.as_path(),
            canonical.to_str().ok_or(BAD)?,
            Some(dd_client::data_dir().ok_or(BAD)?),
        );
        #[cfg(not(target_os = "linux"))]
        let local = std::env::var_os("LOCALAPPDATA").map(PathBuf::from);
        if let Some(local) = local {
            let home = dd_client::home().map_err(|_| BAD)?;
            if [
                home,
                #[cfg(target_os = "linux")]
                local.join("desktop-ui"),
                local.join("AgentCanvas-ownership"),
                local.join("DayDream-Drafts"),
            ]
            .iter()
            .any(|p| protects(root, p))
            {
                return Err(
                    "개인 프로필·소유권 기록·저장한 초안과 겹치지 않는 프로젝트를 선택하세요.",
                );
            }
        }
        let mut folders = vec![(root.to_owned(), 0)];
        let mut files = vec![];
        let mut count = 0;
        let mut limited = false;
        'outer: while let Some((path, depth)) = folders.pop() {
            if !directory(&path) {
                limited = true;
                continue;
            }
            let Ok(entries) = fs::read_dir(&path) else {
                if depth == 0 {
                    return Err(BAD);
                }
                limited = true;
                continue;
            };
            for e in entries.flatten() {
                count += 1;
                if count > 8000 || files.len() >= 480 {
                    limited = true;
                    break 'outer;
                }
                let Ok(name) = e.file_name().into_string() else {
                    continue;
                };
                if name.starts_with('.')
                    || (cfg!(target_os = "linux") && name.contains(['\\', ':']))
                    || name.chars().any(char::is_control)
                    || matches!(
                        name.as_str(),
                        "target"
                            | "node_modules"
                            | "build"
                            | "vendor"
                            | "dist"
                            | "venv"
                            | "__pycache__"
                    )
                {
                    continue;
                }
                let p = e.path();
                let Ok(m) = fs::symlink_metadata(&p) else {
                    continue;
                };
                if !regular(&m) {
                    continue;
                }
                if m.is_dir() {
                    if depth >= 8 {
                        limited = true
                    } else {
                        folders.push((p, depth + 1))
                    }
                } else if source_file(&m)
                    && source(&p)
                    && let Some(rel) = p.strip_prefix(root).ok().and_then(Path::to_str)
                    && rel.len() <= 512
                {
                    files.push(rel.replace('\\', "/"))
                }
            }
        }
        files.sort();
        Ok(Self {
            dir: dir.into(),
            files,
            limited,
        })
    }
    pub fn resolve(&self, name: &str) -> Result<PathBuf> {
        if self
            .files
            .binary_search_by(|s| s.as_str().cmp(name))
            .is_err()
        {
            return Err(HIDDEN);
        }
        let path = Path::new(&self.dir).join(name);
        if !path.parent().is_some_and(directory) || !plain(&path) {
            return Err(HIDDEN);
        }
        Ok(path)
    }
    pub fn preview(&self, name: &str) -> Result<String> {
        let path = self.resolve(name)?;
        #[cfg(target_os = "linux")]
        let f = open_local(&path, false)?;
        #[cfg(not(target_os = "linux"))]
        let f = {
            let mut options = fs::OpenOptions::new();
            options.read(true);
            #[cfg(windows)]
            {
                use std::os::windows::fs::OpenOptionsExt;
                options.custom_flags(0x00200000); // FILE_FLAG_OPEN_REPARSE_POINT
            }
            options.open(&path).map_err(|_| HIDDEN)?
        };
        let m = f.metadata().map_err(|_| HIDDEN)?;
        if !regular(&m) || !source_file(&m) {
            return Err(HIDDEN);
        }
        let mut buf = Vec::new();
        f.take(32768).read_to_end(&mut buf).map_err(|_| HIDDEN)?;
        if buf.contains(&0) {
            return Err(HIDDEN);
        }
        let contents = String::from_utf8_lossy(&buf).replace('\r', "");
        Ok(format!(
            "{name}  ·  {} bytes{}\n\n{}",
            m.len(),
            if m.len() > 32768 {
                "  ·  처음 32 KiB"
            } else {
                ""
            },
            contents
        ))
    }
}
