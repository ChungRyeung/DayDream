//! Hold the original instance DB until the last workflow and terminal stop.
//! Legacy records are read-only. Never open a fresh profile as a repair.
use super::{Check, Database, INCOMPLETE, Paths, name, pin, private, require};
use crate::{Value, session::inspect};
use std::fs::File;
pub struct Profile {
    db: Database,
    _lock: Database,
    _pins: Vec<File>,
    paths: Paths,
    generation: String,
}
impl Profile {
    pub fn acquire() -> Check<Self> {
        let paths = Paths::locate()?;
        private(&paths.home, false)?;
        private(&paths.reg, false)?;
        let mut pins = pin(&paths.home)?.1;
        pins.extend(pin(&paths.reg)?.1);
        let first = paths.root_status()?;
        require(first.state == "active", INCOMPLETE)?;
        // Keep the Linux flock for the profile lifetime, across SQLite opens and closes.
        #[cfg(target_os = "linux")]
        {
            let instance = paths.home.join("instance.sqlite");
            require(super::files::exists(&instance)?, INCOMPLETE)?;
            pins.push(super::files::session(&instance).map_err(|_| "PROFILE_BUSY")?);
        }
        let lock = Database::open(name(&paths.home.join("instance.sqlite"))?, 2)
            .map_err(|_| INCOMPLETE)?;
        lock.exec("PRAGMA trusted_schema=OFF; BEGIN EXCLUSIVE;")
            .map_err(|_| "PROFILE_BUSY")?;
        let last = paths.root_status()?;
        require(
            last.generation == first.generation && last.state == "active",
            INCOMPLETE,
        )?;
        let db = Database::open(name(&paths.canvas())?, 1).map_err(|_| INCOMPLETE)?;
        db.exec("PRAGMA trusted_schema=OFF;PRAGMA query_only=ON;")
            .map_err(|_| INCOMPLETE)?;
        inspect(&db).map_err(|_| INCOMPLETE)?;
        let id = super::records::string(&db, "SELECT id FROM profile")?;
        require(id == first.profile, INCOMPLETE)?;
        Ok(Self {
            db,
            _lock: lock,
            _pins: pins,
            paths,
            generation: first.generation,
        })
    }
    pub fn generation(&self) -> &str {
        &self.generation
    }
    pub fn valid(&self) -> bool {
        self.paths
            .root_status()
            .is_ok_and(|v| v.generation == self.generation && v.state == "active")
    }
    pub fn history(&self) -> Check<String> {
        let rows=self.db.query("SELECT id, json_extract(data,'$.state'), coalesce(json_extract(data,'$.createdAt'),'') FROM runs ORDER BY rowid DESC LIMIT 200",&[],3).map_err(|_|INCOMPLETE)?;
        let mut out = String::new();
        for row in rows.data {
            if let [Value::Text(id), Value::Text(state), Value::Text(at)] = &row[..] {
                let s = format!("{id}  {state}  {at}");
                out.extend(s.chars().filter(|c| !c.is_control()).take(180));
                out.push('\n');
            }
        }
        Ok(out)
    }
    pub fn legacy_run(&self, id: &str) -> Check<String> {
        let rows=self.db.query("SELECT data FROM runs WHERE id=? AND json_extract(data,'$.id')=id AND length(data)<=4194304",&[Value::Text(id.to_string())],1).map_err(|_|INCOMPLETE)?;
        match rows.data.as_slice() {
            [row] => match row.as_slice() {
                [Value::Text(raw)] => Ok(raw.clone()),
                _ => Err(INCOMPLETE),
            },
            _ => Err("LEGACY_RUN_NOT_FOUND"),
        }
    }
    pub fn records(&self, kind: &str) -> Check<Vec<(String, String)>> {
        if !matches!(
            kind,
            "personal-bot"
                | "bot-item"
                | "session-pin"
                | "flow-fragment"
                | "flow-fragment-version"
                | "session-point"
                | "host-session"
                | "project-workspace"
                | "bot-rule"
                | "automation-v1"
                | "receipt"
                | "file-receipt"
                | "file-group"
                | "remote-device"
                | "session"
                | "role-resources"
                | "shared-setting"
                | "flow"
                | "flow-version"
                | "subflow-version"
                | "usage"
                | "measured-usage-v1"
        ) {
            return Err("INVALID_KIND");
        }
        let rows = self
            .db
            .query(
                "SELECT key,data,digest FROM objects WHERE kind=? ORDER BY rowid DESC LIMIT 200",
                &[Value::Text(kind.to_owned())],
                3,
            )
            .map_err(|_| INCOMPLETE)?;
        let mut out = vec![];
        for row in rows.data {
            let [Value::Text(key), Value::Text(raw), Value::Text(hash)] = &row[..] else {
                return Err(INCOMPLETE);
            };
            require(
                &dd_owner::ntfs::digest(raw.as_bytes()).map_err(|_| INCOMPLETE)? == hash,
                INCOMPLETE,
            )?;
            out.push((key.clone(), raw.clone()))
        }
        Ok(out)
    }
}
