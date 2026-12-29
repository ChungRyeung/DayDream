//! The digest table is compiled into the launcher after collecting the
//! release files. Hash large files by bounded chunks to cap peak memory.
use crate::{Result, VERSION};
use std::{
    collections::HashSet,
    fs::{self, File},
    io::{Read, Write},
    os::windows::fs::MetadataExt,
    path::{Path, PathBuf},
};

pub const NATIVE: &str = "dist/DayDream-Native-windows-x64.exe";
pub const STORAGE: &str = "dist/DayDream-Storage-windows-x64.exe";
#[cfg(not(feature = "native-service"))]
pub const RUNTIME: &str = "runtime/node.exe";
#[cfg(feature = "native-service")]
const BINARIES: [&str; 4] = [
    NATIVE,
    STORAGE,
    "dist/DayDream-Job-windows-x64.exe",
    "dist/DayDream-Pty-windows-x64.exe",
];
const ERR: &str = "PACKAGE_INVALID";
const LIST: &str = include_str!(concat!(env!("OUT_DIR"), "/payload.txt"));
const BLOCK: usize = 2 * 1024 * 1024;
const REPARSE: u32 = 0x400;

fn digest(bytes: &[u8]) -> Result<String> {
    dd_owner::ntfs::digest(bytes).map_err(|_| ERR)
}
fn hash(file: &mut File, size: usize, buf: &mut [u8]) -> Result<String> {
    if size <= BLOCK {
        file.read_exact(&mut buf[..size]).map_err(|_| ERR)?;
        return digest(&buf[..size]);
    }
    let mut chain = String::from("DD9\n");
    let mut n = size;
    while n > 0 {
        let part = &mut buf[..n.min(BLOCK)];
        file.read_exact(part).map_err(|_| ERR)?;
        chain.push_str(&digest(part)?);
        n -= part.len();
    }
    digest(chain.as_bytes())
}
pub fn plain(path: &Path, dir: bool) -> bool {
    fs::symlink_metadata(path).is_ok_and(|s| {
        s.file_attributes() & REPARSE == 0 && if dir { s.is_dir() } else { s.is_file() }
    })
}
pub fn check_folder(folder: &Path) -> Result<()> {
    if !folder.is_absolute() || folder.ancestors().any(|d| !plain(d, true)) {
        return Err("INVALID_DIRECTORY");
    }
    Ok(())
}

#[derive(Clone, Copy)]
pub enum Scope {
    Board,
    Storage,
    Full,
}
pub struct Release {
    pub root: PathBuf,
}
impl Release {
    pub fn load() -> Result<Self> {
        let exe = std::env::current_exe().map_err(|_| ERR)?;
        let root = exe.parent().ok_or(ERR)?.to_owned();
        check_folder(&root)?;
        if LIST.lines().next() != Some(VERSION) {
            return Err("BUILD_RELEASE_PACKAGE_FIRST");
        }
        Ok(Self { root })
    }
    pub fn verify(&self, scope: Scope) -> Result<usize> {
        let mut buffer = vec![0u8; BLOCK];
        let mut names = HashSet::new();
        for line in LIST.lines().skip(1) {
            let (info, name) = line.split_once("  ").ok_or(ERR)?;
            if name.contains(['\\', ':', '\0'])
                || name.split('/').any(|part| {
                    part.is_empty() || matches!(part, "." | "..") || part.ends_with([' ', '.'])
                })
            {
                return Err(ERR);
            }
            if !match scope {
                Scope::Board => name == NATIVE,
                Scope::Storage => name == STORAGE,
                Scope::Full => true,
            } {
                continue;
            }
            let (expected, len) = info.split_once(' ').ok_or(ERR)?;
            let size = len.parse::<usize>().map_err(|_| ERR)?;
            let path = self.root.join(name);
            check_folder(path.parent().ok_or(ERR)?)?;
            if size > 128 * 1024 * 1024 || !plain(&path, false) || !names.insert(name) {
                return Err(ERR);
            }
            let mut file = File::open(&path).map_err(|_| ERR)?;
            if file.metadata().map_err(|_| ERR)?.len() != size as u64
                || hash(&mut file, size, &mut buffer)? != expected
            {
                return Err(ERR);
            }
        }
        if names.is_empty() {
            return Err(ERR);
        }
        if matches!(scope, Scope::Full) {
            #[cfg(feature = "native-service")]
            {
                self.tree("dist", &names)?;
                if !BINARIES.iter().all(|name| names.contains(name))
                    || self
                        .root
                        .join("runtime/node.exe")
                        .try_exists()
                        .map_err(|_| ERR)?
                    || self
                        .root
                        .join("node_modules")
                        .try_exists()
                        .map_err(|_| ERR)?
                {
                    return Err(ERR);
                }
            }
            #[cfg(not(feature = "native-service"))]
            {
                // Reject injected preload files, shadowed packages and links before
                // the compatibility adapter resolves any code.
                for tree in [
                    "dist",
                    "cli",
                    "daemon",
                    "web",
                    "runtime",
                    "shared",
                    "node_modules",
                    "tools",
                ] {
                    self.tree(tree, &names)?;
                }
                for required in [
                    NATIVE,
                    STORAGE,
                    RUNTIME,
                    "cli/main.ts",
                    "package.json",
                    "release.json",
                ] {
                    if !names.contains(required) {
                        return Err(ERR);
                    }
                }
            }
        }
        Ok(names.len())
    }
    fn tree(&self, folder: &str, names: &HashSet<&str>) -> Result<()> {
        let dir = self.root.join(folder);
        if !plain(&dir, true) || folder.len() > 480 {
            return Err(ERR);
        }
        for entry in fs::read_dir(dir).map_err(|_| ERR)? {
            let e = entry.map_err(|_| ERR)?;
            let name = format!("{folder}/{}", e.file_name().to_str().ok_or(ERR)?);
            if plain(&e.path(), true) {
                self.tree(&name, names)?
            } else if !names.contains(name.as_str()) {
                return Err(ERR);
            }
        }
        Ok(())
    }

    // Install to an unused directory only. Never read a profile, select a
    // previous installation, replace a launcher or modify PATH.
    pub fn install(&self, to: &Path) -> Result<()> {
        const FAILED: &str = "INSTALL_FAILED";
        self.verify(Scope::Full)?;
        check_folder(to.parent().ok_or(FAILED)?)?;
        if to.starts_with(&self.root)
            || to.file_name().is_none()
            || to.try_exists().map_err(|_| FAILED)?
        {
            return Err("NEW_DIRECTORY_REQUIRED");
        }
        fs::create_dir(to).map_err(|_| FAILED)?;
        let copy = |name: &str, source: PathBuf| -> Result<()> {
            let target = to.join(name);
            let parent = target.parent().ok_or(FAILED)?;
            fs::create_dir_all(parent).map_err(|_| FAILED)?;
            check_folder(parent)?;
            let mut out = File::create_new(target).map_err(|_| FAILED)?;
            let mut input = File::open(source).map_err(|_| FAILED)?;
            std::io::copy(&mut input, &mut out).map_err(|_| FAILED)?;
            out.flush().and_then(|_| out.sync_all()).map_err(|_| FAILED)
        };
        for line in LIST.lines().skip(1) {
            let (_, name) = line.split_once("  ").ok_or(ERR)?;
            copy(name, self.root.join(name))?;
        }
        Release {
            root: to.to_owned(),
        }
        .verify(Scope::Full)?;
        copy("DayDream.exe", std::env::current_exe().map_err(|_| FAILED)?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn verifies_a_release_digest_with_bounded_memory() {
        let mut buf = vec![0u8; BLOCK];
        let exe = std::env::current_exe().unwrap();
        let mut f = File::open(&exe).unwrap();
        let input = fs::read(exe).unwrap();
        let actual = hash(&mut f, input.len(), &mut buf).unwrap();
        let expected = if input.len() <= BLOCK {
            digest(&input).unwrap()
        } else {
            digest(
                format!(
                    "DD9\n{}",
                    input
                        .chunks(BLOCK)
                        .map(|c| digest(c).unwrap())
                        .collect::<String>()
                )
                .as_bytes(),
            )
            .unwrap()
        };
        assert_eq!(actual, expected);
    }
}
