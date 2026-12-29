//! Linux release root. Only sibling ELF helpers from the same installation
//! can receive a project path, open the profile or start a provider.
use crate::Result;
use sha2::{Digest, Sha256};
use std::{
    env, fs,
    io::{Read, Write},
    os::unix::fs::{MetadataExt, OpenOptionsExt, PermissionsExt},
    path::{Path, PathBuf},
};

pub const NATIVE: &str = "daydream-ui";
pub const STORAGE: &str = "daydream-storage";
const BINS: [&str; 5] = ["daydream", NATIVE, STORAGE, "daydream-job", "daydream-pty"];
const INVALID: &str = "LINUX_PACKAGE_INVALID";
const PRIVATE: &str = "LINUX_PROFILE_NOT_PRIVATE";
const FOLDER: &str = "INVALID_DIRECTORY";
pub struct Release {
    pub root: PathBuf,
}
pub enum Scope {
    Full,
    Board,
    Storage,
}
pub fn plain(p: &Path, dir: bool) -> bool {
    fs::symlink_metadata(p).is_ok_and(|m| if dir { m.is_dir() } else { m.is_file() })
}
pub fn check_folder(p: &Path) -> Result<()> {
    if !p.is_absolute()
        || p.components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
        || !p.ancestors().all(|c| plain(c, true))
    {
        return Err(FOLDER);
    }
    Ok(())
}
fn owner(m: &fs::Metadata) -> bool {
    // SAFETY: geteuid takes no arguments or storage.
    m.uid() == 0 || m.uid() == unsafe { libc::geteuid() }
}

pub fn init() -> Result<()> {
    // SAFETY: launcher entry point, before any other threads, libraries,
    // service listener or children. Private files never inherit group access.
    unsafe {
        libc::umask(0o077);
    }
    let local = dd_client::data_dir().ok_or(PRIVATE)?;
    for p in local.ancestors().collect::<Vec<_>>().into_iter().rev() {
        if !p.try_exists().map_err(|_| PRIVATE)? {
            match fs::create_dir(p) {
                Ok(()) => {}
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
                Err(_) => return Err(PRIVATE),
            }
        }
        if !plain(p, true) {
            return Err(PRIVATE);
        }
    }
    let m = fs::metadata(&local).map_err(|_| PRIVATE)?;
    // SAFETY: geteuid has no preconditions. Environment changes here are
    // limited to the single-threaded process before any library starts.
    unsafe {
        if m.uid() != libc::geteuid() || m.mode() & 0o077 != 0 {
            return Err(PRIVATE);
        }
        env::set_var("LOCALAPPDATA", &local);
        if let Some(home) = env::var_os("HOME") {
            env::set_var("USERPROFILE", home)
        }
    }
    Ok(())
}

fn entries(root: &Path) -> Result<Vec<(PathBuf, String)>> {
    let manifest = root.join("SHA256SUMS");
    let m = fs::symlink_metadata(&manifest).map_err(|_| INVALID)?;
    if !m.is_file() || m.len() > 16384 || !owner(&m) || m.mode() & 0o022 != 0 {
        return Err(INVALID);
    }
    let text = fs::read_to_string(manifest).map_err(|_| INVALID)?;
    let mut records = vec![];
    for row in text.lines() {
        let (hash, name) = row.split_once("  ").ok_or(INVALID)?;
        if hash.len() != 64
            || !hash.bytes().all(|b| b.is_ascii_hexdigit())
            || name.len() > 180
            || name == "SHA256SUMS"
            || !name.split('/').all(|n| {
                !n.is_empty()
                    && !n.starts_with('.')
                    && n.bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"_-.".contains(&c))
            })
            || records.iter().any(|(p, _)| p == Path::new(name))
        {
            return Err(INVALID);
        }
        records.push((PathBuf::from(name), hash.to_owned()))
    }
    if !BINS
        .iter()
        .all(|name| records.iter().any(|(p, _)| p == Path::new(name)))
    {
        return Err(INVALID);
    }
    Ok(records)
}
fn read(root: &Path, name: &Path) -> Result<fs::File> {
    let p = root.join(name);
    check_folder(p.parent().ok_or(INVALID)?)?;
    let f = fs::OpenOptions::new()
        .read(true)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(p)
        .map_err(|_| INVALID)?;
    let m = f.metadata().map_err(|_| INVALID)?;
    if !m.is_file()
        || !owner(&m)
        || m.mode() & 0o6022 != 0
        || m.len() > 384 * 1024 * 1024
        || (BINS.iter().any(|n| name == Path::new(n)) && m.mode() & 0o111 == 0)
    {
        return Err(INVALID);
    }
    Ok(f)
}
impl Release {
    pub fn load() -> Result<Self> {
        let root = env::current_exe()
            .map_err(|_| INVALID)?
            .parent()
            .ok_or(INVALID)?
            .to_owned();
        let m = fs::metadata(&root).map_err(|_| INVALID)?;
        if m.mode() & 0o022 != 0 || !owner(&m) {
            return Err(INVALID);
        }
        Ok(Self { root })
    }
    pub fn verify(&self, _: Scope) -> Result<usize> {
        let records = entries(&self.root)?;
        for (file, hash) in &records {
            let mut f = read(&self.root, file)?;
            let mut sha = Sha256::new();
            let mut buf = [0; 65536];
            loop {
                let n = f.read(&mut buf).map_err(|_| INVALID)?;
                if n == 0 {
                    break;
                }
                sha.update(&buf[..n]);
            }
            if format!("{:x}", sha.finalize()) != *hash {
                return Err("LINUX_PACKAGE_CHANGED");
            }
        }
        Ok(records.len())
    }
    pub fn install(&self, dest: &Path) -> Result<()> {
        let path = std::path::absolute(dest).map_err(|_| FOLDER)?;
        check_folder(path.parent().ok_or(FOLDER)?)?;
        self.verify(Scope::Full)?;
        fs::create_dir(&path).map_err(|_| "FRESH_DIRECTORY_REQUIRED")?;
        let mut files = entries(&self.root)?;
        files.push(("SHA256SUMS".into(), String::new()));
        for (file, _) in files {
            let dst = path.join(&file);
            fs::create_dir_all(dst.parent().ok_or(FOLDER)?).map_err(|_| FOLDER)?;
            let mut src = read(&self.root, &file)?;
            let mut f = fs::File::create_new(dst).map_err(|_| FOLDER)?;
            std::io::copy(&mut src, &mut f).map_err(|_| FOLDER)?;
            if BINS.iter().any(|n| file == Path::new(n)) {
                f.set_permissions(fs::Permissions::from_mode(0o700))
                    .map_err(|_| FOLDER)?
            }
            f.flush().and_then(|_| f.sync_all()).map_err(|_| FOLDER)?;
        }
        Release { root: path }.verify(Scope::Full).map(|_| ())
    }
}
