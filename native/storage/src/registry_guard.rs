//! Serialize native file transactions with all pre-existing ownership
//! writers. No rows or database version fields are created or updated.
#![forbid(unsafe_code)]
use crate::{Value, session::scalar, sqlite::Database};
use std::{fs::File, io::Read, path::Path};

const BLOCKED: &str = "OWNERSHIP_UNCONFIRMED";
const BUSY: &str = "PROJECT_LOCKED";

/// Holding a lease pins the registry and excludes other SQLite writers.
/// The connection is closed without commit when the guard is dropped.
pub struct RegistryLease {
    _db: Database,
    _pins: Vec<File>,
}

fn acquire(path: &str) -> Result<RegistryLease, &'static str> {
    use dd_owner::ntfs;
    #[cfg(windows)]
    use std::os::windows::fs::OpenOptionsExt;
    let folder = Path::new(path).parent().ok_or(BLOCKED)?;
    if Path::new(path)
        .file_name()
        .is_none_or(|x| x != "registry.sqlite")
    {
        return Err(BLOCKED);
    }
    let (_parent, mut pins) = ntfs::pin_parent(path).map_err(|_| BLOCKED)?;
    // Open without FILE_SHARE_DELETE and without following a link.
    let pin = |name: &Path| -> Result<File, &'static str> {
        #[cfg(target_os = "linux")]
        let file = crate::cutover::files::secure_open(name, false).map_err(|_| BLOCKED)?;
        #[cfg(windows)]
        let file = File::options()
            .read(true)
            .share_mode(3)
            .custom_flags(0x0020_0000)
            .open(name)
            .map_err(|_| BLOCKED)?;
        let attrs = ntfs::info(&file).map_err(|_| BLOCKED)?;
        if attrs.dwFileAttributes & 0x410 != 0 || attrs.nNumberOfLinks != 1 {
            return Err(BLOCKED);
        }
        Ok(file)
    };
    let sentinel = pin(&folder.join("initialized"))?;
    let mut bytes = Vec::new();
    (&sentinel)
        .take(2)
        .read_to_end(&mut bytes)
        .map_err(|_| BLOCKED)?;
    if bytes != b"1" {
        return Err(BLOCKED);
    }
    pins.push(sentinel);
    pins.push(pin(Path::new(path))?);
    #[cfg(target_os = "linux")]
    pins.last().ok_or(BLOCKED)?.try_lock().map_err(|_| BUSY)?;
    let db = Database::open(path, 2).map_err(|_| BLOCKED)?;
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA temp_store=MEMORY; BEGIN IMMEDIATE;")
        .map_err(|_| BUSY)?;
    if !db.transaction()
        || !matches!(
            scalar(&db, "PRAGMA user_version"),
            Ok(Value::Integer(0 | 7))
        )
        || scalar(&db, "PRAGMA quick_check") != Ok(Value::Text("ok".into()))
    {
        return Err(BLOCKED);
    }
    let tables = db
        .query(
            "SELECT sql FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'",
            &[],
            3,
        )
        .map_err(|_| BLOCKED)?
        .data;
    if tables.len()!=2|| ![
        "CREATE TABLE owners(id TEXT PRIMARY KEY, record TEXT NOT NULL,digest TEXT NOT NULL)",
        "CREATE TABLE checkpoints(owner TEXT,id TEXT,revision INTEGER,digest TEXT,PRIMARY KEY(owner,id))"
    ].iter().all(|s|tables.contains(&vec![Value::Text(s.to_string())])) {return Err(BLOCKED)}
    // A pending legacy operation cannot be proven independent of the
    // selection with the new native receipt alone. Defer to recovery.
    if scalar(&db, "SELECT count(*) FROM owners") != Ok(Value::Integer(0)) {
        return Err(BUSY);
    }
    Ok(RegistryLease {
        _db: db,
        _pins: pins,
    })
}

/// Require an existing v0/v7 registry with no outstanding legacy project claim.
pub fn claim_registry(path: &str) -> Result<RegistryLease, String> {
    acquire(path).map_err(Into::into)
}
