//! A pre-protection v2 profile needs precisely one additional reader record.
//! Write only after the full backup and ownership intent are durable. A crash
//! between COMMIT and final activation is reconciled by logical row equality.
use super::{Check, Paths, Report, files::*, records, require, snapshot::frozen};
use crate::{Value, session::inspect, sqlite::Database};
use std::path::PathBuf;
const CHANGED: &str = "M9_SOURCE_CHANGED";
const FAIL: &str = "M9_READER_IMPORT_FAILED";
const DATA: &str = r#"{"protection":1}"#;

fn journal(p: &Paths, r: &Report) -> PathBuf {
    p.stage.join(format!("{}.reader", r.generation))
}
pub(super) fn intent(p: &Paths, r: &Report, sum: &str) -> Check<()> {
    let file = journal(p, r);
    if !exists(&file)? {
        publish(&file, sum)?;
    }
    require(read(&file)? == sum, CHANGED)
}

fn compare(live: &Database, old: &Database, inserted: bool) -> Check<()> {
    inspect(live).map_err(|_| CHANGED)?;
    inspect(old).map_err(|_| CHANGED)?;
    for table in [
        "profile",
        "objects",
        "runs",
        "events",
        "patches",
        "requests",
        "sqlite_sequence",
    ] {
        let filter = if table == "objects" {
            "WHERE kind IS NOT 'profile-compatibility'"
        } else {
            ""
        };
        let sql = format!("SELECT rowid,* FROM {table} {filter} ORDER BY rowid LIMIT 8 OFFSET ?");
        let mut offset = 0;
        loop {
            let args = [Value::Integer(offset)];
            let before = old.query(&sql, &args, 3).map_err(|_| CHANGED)?.data;
            let after = live.query(&sql, &args, 3).map_err(|_| CHANGED)?.data;
            require(before == after, CHANGED)?;
            if before.len() < 8 {
                break;
            }
            offset += 8;
        }
    }
    let query = "SELECT key,data,digest FROM objects WHERE kind='profile-compatibility'";
    require(
        old.query(query, &[], 2)
            .map_err(|_| CHANGED)?
            .data
            .is_empty(),
        CHANGED,
    )?;
    let expected = if inserted {
        vec![vec![
            Value::Text("reader".into()),
            Value::Text(DATA.into()),
            Value::Text(hash(DATA.as_bytes())?),
        ]]
    } else {
        vec![]
    };
    require(
        live.query(query, &[], 3).map_err(|_| CHANGED)?.data == expected,
        CHANGED,
    )
}

pub(super) fn resume(p: &Paths, r: &Report, db: &Database, sum: &str) -> Check<()> {
    require(
        !r.reader_pending
            && exists(&p.witness)?
            && exists(&journal(p, r))?
            && read(&journal(p, r))? == sum,
        CHANGED,
    )?;
    let mut locks = Vec::new();
    let (old, _) = frozen(
        &p.stage.join(&r.generation).join("canvas.sqlite"),
        &mut locks,
    )?;
    compare(db, &old, true)
}

pub(super) fn import(p: &Paths, r: &Report) -> Check<()> {
    let mut locks = Vec::new();
    let (reg, sum) = frozen(&p.regdb(), &mut locks)?;
    let _pin = pin(&p.stage.join(&r.generation))?;
    let (old, _) = frozen(
        &p.stage.join(&r.generation).join("canvas.sqlite"),
        &mut locks,
    )?;
    require(read(&journal(p, r))? == sum, CHANGED)?;
    require(p.root_status()?.generation == r.generation, CHANGED)?;
    let db = Database::open(name(&p.canvas())?, 2).map_err(|_| FAIL)?;
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; BEGIN IMMEDIATE;")
        .map_err(|_| FAIL)?;
    let mut check = Report::default();
    records::check(&db, &reg, &p.home, &r.profile, &mut check)?;
    require(check.reader_pending, CHANGED)?;
    compare(&db, &old, false)?;
    db.query(
        "INSERT INTO objects(kind,key,data,digest) VALUES ('profile-compatibility','reader',?,?)",
        &[
            Value::Text(DATA.into()),
            Value::Text(hash(DATA.as_bytes())?),
        ],
        4,
    )
    .map_err(|_| FAIL)?;
    compare(&db, &old, true)?;
    db.exec("COMMIT").map_err(|_| FAIL)?;
    Ok(())
}
