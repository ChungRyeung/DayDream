//! Freeze offline SQLite sources with NTFS deny-write/delete handles. A live
//! legacy process already has a writer open, so the acquisition fails without
//! creating a WAL, checkpointing a DB, or touching its instance lock.
use super::{Check, require};
use dd_owner::ntfs;
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    os::windows::{
        fs::{MetadataExt, OpenOptionsExt},
        process::CommandExt,
    },
    path::{Path, PathBuf},
    process::{Command, Stdio},
};
const SIGNATURE: &str = "Agent Canvas private profile v1\n";
const BAD: &str = "M9_PROFILE_UNSAFE";

pub fn exists(path: &Path) -> Check<bool> {
    match fs::symlink_metadata(path) {
        Ok(m) => {
            require(m.file_attributes() & 0x400 == 0, BAD)?;
            Ok(true)
        }
        Err(e) if e.kind() == io::ErrorKind::NotFound => Ok(false),
        Err(_) => Err(BAD),
    }
}

pub fn name(path: &Path) -> Check<&str> {
    path.to_str().ok_or(BAD)
}
pub fn validate(path: &Path) -> Check<()> {
    let s = name(path)?;
    require(
        s.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
            && s.get(1..3) == Some(":\\")
            && !s.chars().any(char::is_control)
            && s[3..]
                .split('\\')
                .all(|p| !p.is_empty() && !p.contains([':', '/', '"']) && !p.ends_with([' ', '.'])),
        BAD,
    )?;
    for entry in path.ancestors() {
        exists(entry)?;
    }
    Ok(())
}

pub fn pin(path: &Path) -> Check<(String, Vec<File>)> {
    ntfs::pin_parent(name(&path.join("anchor"))?).map_err(|_| BAD)
}

pub fn private(path: &Path, initialize: bool) -> Check<()> {
    // Same owner-only ACL and marker as daemon/profile.ts. Never change an
    // existing non-empty ACL. The PowerShell program is fixed, not interpolated.
    const PROGRAM: &str = r#"
$ErrorActionPreference='Stop'
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$id=[Security.Principal.SecurityIdentifier]
$dir=[IO.DirectoryInfo]::new($env:AC_PROFILE_PATH)
for ($p=$dir; $null -ne $p; $p=$p.Parent) {
  if ($p.Exists -and ($p.Attributes -band [IO.FileAttributes]::ReparsePoint)) { throw 'link' }
}
if ($dir.Exists -and $dir.GetAccessControl().GetOwner($id) -ne $sid) { throw 'owner' }
if ($env:AC_INIT -eq '1' -and (!$dir.Exists -or $dir.GetFileSystemInfos().Length -eq 0)) {
  $acl=[Security.AccessControl.DirectorySecurity]::new()
  $acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid,'FullControl','ContainerInherit, ObjectInherit','None','Allow'))
  if ($dir.Exists) { $dir.SetAccessControl($acl) } else { $dir.Create($acl) }
}
$dir.Refresh()
$acl=$dir.GetAccessControl()
$rules=$acl.GetAccessRules($true,$true,$id)
if (!$acl.AreAccessRulesProtected -or $acl.GetOwner($id) -ne $sid -or
    $rules.Count -ne 1 -or $rules[0].IdentityReference -ne $sid -or
    $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl' -or
    [int]$rules[0].InheritanceFlags -ne 3 -or [int]$rules[0].PropagationFlags -ne 0) { throw 'acl' }
"#;
    let system = PathBuf::from(std::env::var_os("SystemRoot").ok_or(BAD)?);
    require(system.is_absolute(), BAD)?;
    let mut child = Command::new(system.join(r"System32\WindowsPowerShell\v1.0\powershell.exe"))
        .args([
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            PROGRAM,
        ])
        .env_clear()
        .env("SystemRoot", &system)
        .env("WINDIR", &system)
        .env("AC_PROFILE_PATH", path)
        .env("AC_INIT", if initialize { "1" } else { "0" })
        .current_dir(&system)
        .creation_flags(0x08000000)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| BAD)?;
    let start = std::time::Instant::now();
    loop {
        if let Some(status) = child.try_wait().map_err(|_| BAD)? {
            require(status.success(), BAD)?;
            break;
        }
        if start.elapsed().as_secs() >= 15 {
            let _ = child.kill();
            let _ = child.wait();
            return Err(BAD);
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    let marker = path.join(".ac-owner");
    if initialize && fs::read_dir(path).map_err(|_| BAD)?.next().is_none() {
        publish(&marker, SIGNATURE)?;
    }
    require(read(&marker)? == SIGNATURE, BAD)
}

pub fn check_layout(path: &Path) -> Check<()> {
    for entry in fs::read_dir(path).map_err(|_| BAD)? {
        let entry = entry.map_err(|_| BAD)?;
        let file = entry.path();
        require(exists(&file)?, BAD)?;
        let key = name(&file)?
            .rsplit('\\')
            .next()
            .ok_or(BAD)?
            .to_ascii_lowercase();
        if key.starts_with("profile.v") && key != "profile.v1" && key != "profile.v2" {
            return Err("M9_READER_REQUIRED");
        }
        if key.starts_with("transfer-") && key.ends_with(".json") {
            let Some((prefix, _)) = key.rsplit_once('-') else {
                return Err(BAD);
            };
            require(
                exists(&path.join(format!("{prefix}-confirmed.json")))?,
                "M9_RECOVERY_REQUIRED",
            )?;
        }
    }
    Ok(())
}

pub fn hold(path: &Path) -> Check<File> {
    let f = OpenOptions::new()
        .read(true)
        .custom_flags(0x0020_0000)
        .share_mode(1)
        .open(path)
        .map_err(|e| {
            if matches!(e.raw_os_error(), Some(32 | 33)) {
                "M9_PROFILE_BUSY"
            } else {
                BAD
            }
        })?;
    let info = ntfs::info(&f).map_err(|_| BAD)?;
    require(
        info.nNumberOfLinks == 1 && info.dwFileAttributes & 0x410 == 0,
        BAD,
    )?;
    Ok(f)
}

pub fn read(path: &Path) -> Check<String> {
    let mut text = String::new();
    hold(path)?
        .take(4097)
        .read_to_string(&mut text)
        .map_err(|_| BAD)?;
    require(text.len() <= 4096, BAD)?;
    Ok(text)
}

pub fn hash(data: &[u8]) -> Check<String> {
    ntfs::digest(data).map_err(|_| "M9_DATA_TOO_LARGE")
}

// A length-bound list of per-chunk hashes limits memory independently of
// profile size. This is an internal fingerprint, not a raw file SHA-256.
pub fn fingerprint(mut file: &File) -> Check<String> {
    let size = file.metadata().map_err(|_| BAD)?.len();
    let mut body = format!("m9-v1:{size}:");
    let mut rest = size;
    let mut buf = vec![0; size.min(1024 * 1024) as usize];
    while rest > 0 {
        let n = rest.min(buf.len() as u64) as usize;
        file.read_exact(&mut buf[..n]).map_err(|_| BAD)?;
        body.push_str(&hash(&buf[..n])?);
        rest -= n as u64;
    }
    hash(body.as_bytes())
}

pub fn publish(path: &Path, body: &str) -> Check<()> {
    let mut f = File::create_new(path).map_err(|e| match e.kind() {
        std::io::ErrorKind::AlreadyExists => "M9_STAGE_EXISTS",
        std::io::ErrorKind::PermissionDenied => "M9_STAGE_ACCESS_DENIED",
        _ => "M9_SAVE_FAILED",
    })?;
    f.write_all(body.as_bytes())
        .and_then(|()| f.sync_all())
        .map_err(|_| "M9_SAVE_FAILED")
}

pub fn session(path: &Path) -> Check<File> {
    let file = OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .custom_flags(0x0020_0000)
        .share_mode(0)
        .open(path)
        .map_err(|_| "M9_PROFILE_BUSY")?;
    let meta = ntfs::info(&file).map_err(|_| BAD)?;
    require(
        meta.nNumberOfLinks == 1 && meta.dwFileAttributes & 0x410 == 0,
        BAD,
    )?;
    Ok(file)
}

pub fn folder(path: &Path) -> Check<Vec<File>> {
    if !exists(path)? {
        fs::create_dir(path).map_err(|_| BAD)?;
    }
    Ok(pin(path)?.1)
}
