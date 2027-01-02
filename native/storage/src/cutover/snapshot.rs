//! One offline consistency window across the database, external backup
//! index and ownership checkpoints. Do not publish until the copies reopen.
use super::{Check, INCOMPLETE, MISSING, Paths, Report, create_db, files::*, records, require};
use crate::{
    session::{inspect, probe_uri},
    sqlite::Database,
};
use std::{
    fs::{self, File},
    io::Read,
    path::Path,
};

const DAMAGED: &str = "M9_SNAPSHOT_DAMAGED";
const BUSY: &str = "M9_PROFILE_BUSY";

pub(super) fn frozen(path: &Path, locks: &mut Vec<File>) -> Check<(Database, String)> {
    let lock = hold(path)?;
    let value = fingerprint(&lock)?;
    locks.push(lock);
    for suffix in ["-wal", "-journal", "-shm"] {
        let side = format!("{}{suffix}", name(path)?);
        if exists(Path::new(&side))? {
            let file = hold(Path::new(&side))?;
            if suffix == "-wal" {
                // Never read an immutable snapshot that omits WAL frames.
                require(
                    file.metadata().map_err(|_| BUSY)?.len() == 0,
                    "M9_WAL_NOT_CHECKPOINTED",
                )?;
            } else if suffix == "-journal" {
                // SQLite can leave a persistent rollback journal with its
                // header invalidated after a clean commit.
                let mut header = Vec::new();
                (&file).take(8).read_to_end(&mut header).map_err(|_| BUSY)?;
                require(header.iter().all(|b| *b == 0), "M9_HOT_JOURNAL")?;
            }
            locks.push(file);
        }
    }
    let db = Database::open(&probe_uri(name(path)?), 1 | 0x40).map_err(|_| DAMAGED)?;
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;").map_err(|_|DAMAGED)?;
    Ok((db, value))
}

pub(super) struct Source {
    canvas: Database,
    registry: Database,
    signature: String,
    pub(super) registry_sum: String,
    _locks: Vec<File>,
}

impl Source {
    pub(super) fn open(paths: &Paths, info: &mut Report) -> Check<Self> {
        let mut locks = vec![
            hold(&paths.home.join("profile.v2"))?,
            hold(&paths.reg.join("initialized"))?,
        ];
        require(
            paths.profile()? == info.profile && read(&paths.reg.join("initialized"))? == "1",
            MISSING,
        )?;
        let (registry, registry_sum) = frozen(&paths.regdb(), &mut locks)?;
        let (canvas, canvas_sum) = frozen(&paths.canvas(), &mut locks)?;
        let profile = info.profile.clone();
        records::check(&canvas, &registry, &paths.home, &profile, info)?;
        let signature = hash(format!("{canvas_sum}\n{registry_sum}").as_bytes())?;
        Ok(Self {
            canvas,
            registry,
            signature,
            registry_sum,
            _locks: locks,
        })
    }
    pub(super) fn prepare(&self, paths: &Paths, report: &mut Report) -> Check<()> {
        report.generation = records::string(&self.canvas, "SELECT lower(hex(randomblob(32)))")?;
        let folder = paths.stage.join(&report.generation);
        fs::create_dir(&folder).map_err(|_| INCOMPLETE)?;
        let _pin = pin(&folder)?;
        let extra = folder.join("backups");
        fs::create_dir(&extra).map_err(|_| INCOMPLETE)?;
        let _extra = pin(&extra)?;
        let index = records::backups(&self.canvas, &paths.home, Some(&extra))?;
        publish(&folder.join("backup-index"), &index)?;
        publish(&folder.join("profile.v2"), &report.profile)?;
        for (db, filename) in [
            (&self.canvas, "canvas.sqlite"),
            (&self.registry, "registry.sqlite"),
        ] {
            let file = folder.join(filename);
            let mut copy = create_db(&file)?;
            db.backup_into(&mut copy).map_err(|_| "M9_SAVE_FAILED")?;
            drop(copy);
            File::options()
                .write(true)
                .open(&file)
                .and_then(|f| f.sync_all())
                .map_err(|_| "M9_SAVE_FAILED")?;
        }
        let stamp = check_snapshot(&folder, paths, &report.profile)?;
        let body = format!(
            "DayDream-M9:1\n{}\n{}\n{}\n{}\n{stamp}",
            paths.location()?,
            report.profile,
            report.generation,
            self.signature
        );
        publish(&paths.stage.join("prepared"), &body)?;
        report.state = "prepared";
        Ok(())
    }
    pub(super) fn verify(&self, paths: &Paths, info: &Report) -> Check<()> {
        let body = read(&paths.stage.join("prepared"))?;
        let fields: Vec<_> = body.split('\n').collect();
        require(
            fields.len() == 6
                && fields[1] == paths.location()?
                && fields[2] == info.profile
                && fields[3] == info.generation,
            INCOMPLETE,
        )?;
        if info.state == "prepared" {
            if self.signature != fields[4] {
                super::reader::resume(paths, info, &self.canvas, &self.registry_sum)?;
            }
            // An external backup could have changed while awaiting approval.
            records::backups(&self.canvas, &paths.home, None)?;
        }
        let dir = paths.stage.join(&info.generation);
        require(
            check_snapshot(&dir, paths, &info.profile)? == fields[5],
            DAMAGED,
        )
    }
}

fn check_snapshot(folder: &Path, paths: &Paths, profile: &str) -> Check<String> {
    let _pin = pin(folder)?;
    let mut locks = Vec::new();
    let (canvas, a) = frozen(&folder.join("canvas.sqlite"), &mut locks)?;
    let (registry, b) = frozen(&folder.join("registry.sqlite"), &mut locks)?;
    require(read(&folder.join("profile.v2"))? == profile, DAMAGED)?;
    inspect(&canvas).map_err(|_| DAMAGED)?;
    records::check(
        &canvas,
        &registry,
        &paths.home,
        profile,
        &mut Report::default(),
    )?;
    let expected = records::backups(&canvas, folder, None)?;
    let mut index = String::new();
    hold(&folder.join("backup-index"))?
        .take(8 * 1024 * 1024 + 1)
        .read_to_string(&mut index)
        .map_err(|_| DAMAGED)?;
    require(expected == index, DAMAGED)?;
    hash(format!("{a}\n{b}\n{}", hash(expected.as_bytes())?).as_bytes())
}
