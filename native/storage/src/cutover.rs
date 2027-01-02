//! Offline engine handoff. No user content or paths appear on stdout.
//! V2 SQLite data and the shared ownership registry stay at their original
//! paths, so neither Windows profile bindings nor existing checkpoints move.
pub(crate) mod files;
mod profile;
mod reader;
mod records;
mod snapshot;
pub use profile::Profile;
#[cfg(test)]
mod tests;
#[cfg(test)]
use std::fs::File;

use crate::{session::SCHEMA, sqlite::Database};
use files::*;
use std::{
    env, fs,
    path::{Path, PathBuf},
};
type Check<T> = Result<T, &'static str>;
const UNSAFE: &str = "M9_PROFILE_UNSAFE";
const INCOMPLETE: &str = "M9_CUTOVER_INCOMPLETE";
const MISSING: &str = "M9_PROFILE_MISSING";

fn require(ok: bool, code: &'static str) -> Check<()> {
    if ok { Ok(()) } else { Err(code) }
}
fn hex(s: &str, n: usize) -> bool {
    s.len() == n && s.bytes().all(|b| matches!(b,b'0'..=b'9'|b'a'..=b'f'))
}

#[derive(Default, Debug)]
struct Report {
    state: &'static str,
    profile: String,
    generation: String,
    runs: i64,
    requests: i64,
    receipts: i64,
    pending: i64,
    busy: i64,
    outbox: i64,
    reader_pending: bool,
}
impl Report {
    fn settled(&self) -> Check<()> {
        require(self.pending == 0, "M9_RECOVERY_REQUIRED")?;
        require(self.busy == 0, "M9_RUNS_ACTIVE")
    }
}

struct Paths {
    home: PathBuf,
    reg: PathBuf,
    stage: PathBuf,
    witness: PathBuf,
}
impl Paths {
    fn locate() -> Check<Self> {
        #[cfg(windows)]
        let local = PathBuf::from(env::var_os("LOCALAPPDATA").ok_or(UNSAFE)?);
        #[cfg(target_os = "linux")]
        let local = crate::local_data()?;
        let home = env::var_os("AC_HOME")
            .filter(|x| !x.is_empty())
            .map(PathBuf::from)
            .unwrap_or_else(|| local.join("ac"));
        Self::new(home, local.join("AgentCanvas-ownership"))
    }
    fn new(home: PathBuf, reg: PathBuf) -> Check<Self> {
        let clean = |path: &Path| -> Check<PathBuf> {
            #[cfg(target_os = "linux")]
            let target = path.to_owned();
            #[cfg(windows)]
            let target = PathBuf::from(name(path)?.replace('/', "\\").trim_end_matches('\\'));
            validate(&target)?;
            Ok(target)
        };
        let home = clean(&home)?;
        let reg = clean(&reg)?;
        let a = PathBuf::from(path_key(&home)?);
        let b = PathBuf::from(path_key(&reg)?);
        require(!a.starts_with(&b) && !b.starts_with(&a), UNSAFE)?;
        let key = hash(name(&a)?.as_bytes())?;
        let stage = home.join(".daydream-m9");
        let witness = reg.join(".daydream-m9").join(format!("{key}.active"));
        Ok(Self {
            home,
            reg,
            stage,
            witness,
        })
    }
    fn regdb(&self) -> PathBuf {
        self.reg.join("registry.sqlite")
    }
    fn canvas(&self) -> PathBuf {
        self.home.join("canvas.sqlite")
    }
    fn profile(&self) -> Check<String> {
        let id = read(&self.home.join("profile.v2"))?;
        require(hex(&id, 32), MISSING)?;
        Ok(id)
    }
    fn witness_dir(&self) -> Check<&Path> {
        self.witness.parent().ok_or(UNSAFE)
    }
    fn location(&self) -> Check<String> {
        let home = pin(&self.home)?.0;
        let reg = pin(&self.reg)?.0;
        hash(
            format!(
                "{}\n{}\n{home}\n{reg}",
                path_key(&self.home)?,
                path_key(&self.reg)?
            )
            .as_bytes(),
        )
    }
    fn root_status(&self) -> Check<Report> {
        let mut report = Report::default();
        let stage = exists(&self.stage)?;
        let witness = exists(self.witness_dir()?)? && exists(&self.witness)?;
        let prepared = stage && exists(&self.stage.join("prepared"))?;
        let active = stage && exists(&self.stage.join("active"))?;
        if active || prepared || witness {
            require(prepared, INCOMPLETE)?;
            let body = read(&self.stage.join("prepared"))?;
            let fields: Vec<_> = body.split('\n').collect();
            require(
                fields.len() == 6
                    && fields[0] == "DayDream-M9:1"
                    && fields[1] == self.location()?
                    && fields[2] == self.profile()?
                    && fields[3..].iter().all(|s| hex(s, 64)),
                INCOMPLETE,
            )?;
            report.profile = fields[2].to_owned();
            report.generation = fields[3].to_owned();
            require(
                exists(&self.canvas())?
                    && exists(&self.regdb())?
                    && read(&self.reg.join("initialized"))? == "1"
                    && exists(&self.stage.join(&report.generation))?,
                MISSING,
            )?;
            if witness {
                require(read(&self.witness)? == body, INCOMPLETE)?;
            }
            if active {
                require(
                    witness && read(&self.stage.join("active"))? == body,
                    INCOMPLETE,
                )?;
                report.state = "active";
            } else {
                // A durable witness can be completed only by revalidating an
                // unchanged prepared snapshot. It can never be rolled back.
                report.state = "prepared";
            }
        } else if exists(&self.canvas())? {
            report.state = "legacy";
            report.profile = self.profile()?;
        } else {
            if exists(&self.home)? {
                for entry in fs::read_dir(&self.home).map_err(|_| UNSAFE)? {
                    let file = entry.map_err(|_| UNSAFE)?.file_name();
                    require(file == ".ac-owner" || file == "instance.sqlite", MISSING)?;
                }
            }
            report.state = "empty";
        }
        Ok(report)
    }
    fn initial(&self) -> Check<()> {
        require(
            !exists(&self.canvas())? && !exists(&self.home.join("profile.v2"))?,
            INCOMPLETE,
        )?;
        // Creation never reuses a pre-existing main file or orphaned WAL.
        let db = create_db(&self.canvas())?;
        db.exec(SCHEMA).map_err(|_| INCOMPLETE)?;
        let profile = records::string(&db, "SELECT id FROM profile")?;
        drop(db);
        publish(&self.home.join("profile.v1"), "ac-v2\n")?;
        publish(&self.home.join("profile.v2"), &profile)
    }
    fn registry(&self) -> Check<()> {
        let init = self.reg.join("initialized");
        if !exists(&self.regdb())? {
            require(
                !exists(&init)? && !exists(&self.reg.join(".daydream-m9"))?,
                MISSING,
            )?;
            let db = create_db(&self.regdb())?;
            let [a, b] = records::REG_SCHEMA;
            db.exec(&format!(
                "BEGIN IMMEDIATE; {a};{b}; PRAGMA user_version=7; COMMIT;"
            ))
            .map_err(|_| INCOMPLETE)?;
            drop(db);
            publish(&init, "1")?;
        }
        Ok(())
    }
}

fn create_db(path: &Path) -> Check<Database> {
    let file = name(path)?;
    for key in ["-wal", "-shm", "-journal"] {
        require(!exists(Path::new(&format!("{file}{key}")))?, INCOMPLETE)?;
    }
    new_file(path).map_err(|_| "M9_DATABASE_CREATE_FAILED")?;
    Database::open(file, 2).map_err(|_| "M9_DATABASE_OPEN_FAILED")
}

fn execute(paths: &Paths, action: &str, expected: Option<&str>) -> Check<Report> {
    require(
        matches!(
            action,
            "inspect" | "status" | "prepare" | "verify" | "activate" | "rollback"
        ),
        "M9_BAD_COMMAND",
    )?;
    let initial = paths.root_status()?;
    if action == "status" || (initial.state == "empty" && action == "inspect") {
        return Ok(initial);
    }
    let creating = initial.state == "empty" && action == "activate";
    require(initial.state != "empty" || creating, MISSING)?;
    private(&paths.home, creating)?;
    private(&paths.reg, creating)?;
    let _home = pin(&paths.home)?;
    let _registry = pin(&paths.reg)?;
    check_layout(&paths.home)?;
    check_layout(&paths.reg)?;
    let mutate = matches!(action, "prepare" | "activate" | "rollback");
    let _stage = if mutate {
        Some(folder(&paths.stage)?)
    } else {
        None
    };
    let _single = if mutate {
        Some(session(&paths.stage.join("gate"))?)
    } else {
        None
    };
    let lock = paths.home.join("instance.sqlite");
    let _lock = if creating && !exists(&lock)? {
        Some(session(&lock)?)
    } else if exists(&lock)? {
        Some(hold(&lock)?)
    } else {
        return Err(MISSING);
    };
    if creating {
        paths.registry()?;
        paths.initial()?;
    }
    let mut info = paths.root_status()?;
    if let Some(key) = expected {
        require(
            hex(key, 64) && key == info.generation,
            "M9_CONFIRMATION_STALE",
        )?;
    }
    if action == "rollback" {
        require(
            info.state == "prepared" && !exists(&paths.witness)?,
            "M9_ROLLBACK_UNSAFE",
        )?;
        // No target DB has been overwritten. Retain the complete backup.
        let old = paths.stage.join("prepared");
        let dropped = paths.stage.join(format!("{}.abandoned", info.generation));
        require(!exists(&dropped)?, INCOMPLETE)?;
        fs::rename(old, dropped).map_err(|_| INCOMPLETE)?;
        info.state = "rolled_back";
        return Ok(info);
    }
    if action == "activate" && !creating {
        require(info.state == "prepared", "M9_PREPARE_REQUIRED")?;
    }
    let mut source = snapshot::Source::open(paths, &mut info)?;
    if action == "inspect" {
        return Ok(info);
    }
    if info.state == "legacy" {
        require(action == "prepare" || creating, "M9_PREPARE_REQUIRED")?;
        info.settled()?;
        source.prepare(paths, &mut info)?;
    }
    source.verify(paths, &info)?;
    if action == "activate" {
        info.settled()?;
        let _pin = folder(paths.witness_dir()?)?;
        let body = read(&paths.stage.join("prepared"))?;
        if !exists(&paths.witness)? {
            publish(&paths.witness, &body)?;
        }
        require(read(&paths.witness)? == body, INCOMPLETE)?;
        if info.reader_pending {
            reader::intent(paths, &info, &source.registry_sum)?;
            drop(source);
            reader::import(paths, &info)?;
            source = snapshot::Source::open(paths, &mut info)?;
            require(!info.reader_pending, "M9_READER_REQUIRED")?;
            source.verify(paths, &info)?;
        }
        publish(&paths.stage.join("active"), &body)?;
        drop(source);
        require(paths.root_status()?.state == "active", INCOMPLETE)?;
        info.state = "active";
    }
    Ok(info)
}

/// Local-only machine protocol, never include source paths, tokens or user rows.
pub fn command(args: &[String]) -> bool {
    let result = Paths::locate().and_then(|paths| match args {
        [action] => execute(&paths, action, None),
        [action, expected] => execute(&paths, action, Some(expected)),
        _ => Err("M9_BAD_COMMAND"),
    });
    match result {
        Ok(r) => {
            println!(
                r#"{{"state":"{}","generation":"{}","profile":"{}","runs":{},"requests":{},"receipts":{},"pending":{},"busy":{},"outbox":{}}}"#,
                r.state,
                r.generation,
                r.profile,
                r.runs,
                r.requests,
                r.receipts,
                r.pending,
                r.busy,
                r.outbox
            );
            true
        }
        Err(code) => {
            println!(r#"{{"state":"blocked","error":"{code}"}}"#);
            false
        }
    }
}
