//! Profile lifecycle shared by both launchers. Only a demonstrably empty
//! profile can be initialized without a migration decision.
use crate::{
    Result,
    package::{Release, STORAGE, check_folder},
    system,
};
use std::{env, ffi::OsStr, path::PathBuf, process::Command};

const PROFILE: &str = "M9_PROFILE_UNAVAILABLE";
const BAD: &str = "INVALID_COMMAND";

pub(crate) struct Profile {
    local: PathBuf,
    pub home: PathBuf,
}
impl Profile {
    pub fn new() -> Result<Self> {
        let local = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or(PROFILE)?);
        let home = env::var_os("AC_HOME")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| local.join("ac"));
        if !home.is_absolute() || !local.is_absolute() || home == local {
            return Err(PROFILE);
        }
        Ok(Self { local, home })
    }
    pub fn probe(
        &self,
        release: &Release,
        action: &str,
        expected: Option<&str>,
        show: bool,
    ) -> Result<String> {
        if !matches!(
            action,
            "status" | "inspect" | "prepare" | "verify" | "activate" | "rollback"
        ) {
            return Err(BAD);
        }
        let mut cmd = Command::new(release.root.join(STORAGE));
        cmd.current_dir(&release.root)
            .env("LOCALAPPDATA", &self.local)
            .env("AC_HOME", &self.home)
            .args(["--cutover", action]);
        if let Some(g) = expected {
            cmd.arg(g);
        }
        let out = cmd.output().map_err(|_| PROFILE)?;
        let raw = String::from_utf8(out.stdout).map_err(|_| PROFILE)?;
        if raw.len() > 4096 || raw.trim().lines().count() != 1 {
            return Err(PROFILE);
        }
        if show || !out.status.success() {
            print!("{raw}")
        }
        if !out.status.success() {
            return Err("PROFILE_BLOCKED");
        }
        Ok(raw)
    }
    pub fn ready(&self, release: &Release, interactive: bool) -> Result<String> {
        let mut info = self.probe(release, "status", None, false)?;
        match field(&info, "state")? {
            "empty" => {
                info = self.probe(release, "activate", None, false)?;
            }
            state @ ("legacy" | "prepared") => {
                if !interactive || !system::consent() {
                    return Err("MIGRATION_REQUIRED");
                }
                if state == "legacy" {
                    info = self.probe(release, "prepare", None, false)?;
                }
                let expected = key(&info)?;
                self.probe(release, "verify", Some(expected), false)?;
                info = self.probe(release, "activate", Some(expected), false)?;
            }
            "active" => {}
            _ => return Err(PROFILE),
        }
        if field(&info, "state")? != "active" {
            return Err(PROFILE);
        }
        Ok(key(&info)?.to_owned())
    }
}

// Fixed ASCII protocol emitted by the verified, local storage executable.
// No file contents, credentials, paths or provider input are accepted.
fn field<'a>(s: &'a str, name: &str) -> Result<&'a str> {
    let token = format!("\"{name}\":\"");
    if s.matches(&token).count() != 1 {
        return Err(PROFILE);
    }
    s.split_once(&token)
        .and_then(|(_, v)| v.split_once('"'))
        .map(|x| x.0)
        .ok_or(PROFILE)
}
fn key(s: &str) -> Result<&str> {
    let v = field(s, "generation")?;
    if v.len() == 64 && v.bytes().all(|b| b.is_ascii_hexdigit()) {
        Ok(v)
    } else {
        Err(PROFILE)
    }
}

pub fn directory(arg: &OsStr) -> Result<PathBuf> {
    let path = std::path::absolute(arg).map_err(|_| "INVALID_DIRECTORY")?;
    check_folder(&path)?;
    if path.parent().is_none()
        || path
            .to_str()
            .is_none_or(|s| s.contains(['\r', '\n']) || s.len() > 4096)
    {
        return Err("INVALID_DIRECTORY");
    }
    Ok(path)
}

pub fn status(cmd: &mut Command) -> Result<i32> {
    cmd.status()
        .map_err(|_| "START_FAILED")?
        .code()
        .ok_or("ABNORMAL_EXIT")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn proof_generation_must_be_unambiguous() {
        assert!(key(r#"{"generation":"short"}"#).is_err());
        assert!(key(r#"{"generation":"a","generation":"b"}"#).is_err());
        assert_eq!(
            key(&format!(r#"{{"generation":"{}"}}"#, "d".repeat(64)))
                .unwrap()
                .len(),
            64
        );
    }
}
