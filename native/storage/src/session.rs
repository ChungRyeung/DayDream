//! One private pipe per file. No socket, inherited provider environment, or
//! public SQL endpoint. Uncommitted transactions close on EOF or invalid input.
use super::{BAD, MAX_FRAME, Request, Result, Rows, Value, sqlite::Database};
use std::{
    fs::OpenOptions,
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

const PRESERVE: i32 = 1001;
pub(crate) const SCHEMA:&str = "BEGIN IMMEDIATE;
 CREATE TABLE runs(id TEXT PRIMARY KEY, data TEXT NOT NULL);
 CREATE TABLE events(globalId INTEGER PRIMARY KEY AUTOINCREMENT, runId TEXT REFERENCES runs(id),
 seq INTEGER, data TEXT NOT NULL, UNIQUE(runId,seq));
 CREATE TABLE requests(owner TEXT, key TEXT, data TEXT NOT NULL, PRIMARY KEY(owner,key));
 CREATE TABLE patches(runId TEXT PRIMARY KEY REFERENCES runs(id), patch TEXT NOT NULL);
 CREATE TABLE objects(kind TEXT, key TEXT, data TEXT NOT NULL, digest TEXT NOT NULL, PRIMARY KEY(kind,key));
 CREATE TABLE profile(id TEXT PRIMARY KEY);
 INSERT INTO profile VALUES (lower(hex(randomblob(16))));
 PRAGMA application_id=0x41435632; PRAGMA user_version=2; COMMIT;";

pub(crate) fn scalar(db: &Database, sql: &str) -> Result<Value> {
    db.query(sql, &[], 2)?
        .data
        .pop()
        .and_then(|mut r| r.pop())
        .ok_or(PRESERVE)
}
fn guard(ok: bool) -> Result<()> {
    if ok { Ok(()) } else { Err(PRESERVE) }
}
// A clean WAL-mode database normally creates -wal and -shm even for a
// read-only connection. Immutable reads avoid those writes. Never ignore
// an actual WAL or hot journal, which can contain the newest claim.
pub(crate) fn probe_uri(path: &str) -> String {
    use std::fmt::Write as _;
    let mut uri = String::from(if path.starts_with('/') {
        "file://"
    } else {
        "file:///"
    });
    for b in path.bytes() {
        match b {
            b'\\' | b'/' => uri.push('/'),
            b':' | b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'.' | b'-' | b'_' => {
                uri.push(b as char)
            }
            _ => write!(&mut uri, "%{b:02X}").unwrap(),
        }
    }
    uri.push_str("?mode=ro&immutable=1");
    uri
}
fn normalized(s: &str) -> String {
    s.split_ascii_whitespace()
        .collect::<String>()
        .to_ascii_lowercase()
}
// The original reader owns the schema. Reject future versions, added triggers,
// views, extension data and inconsistent receipts before enabling WAL writes.
pub(crate) fn inspect(db: &Database) -> Result<()> {
    guard(scalar(db, "PRAGMA quick_check")? == Value::Text("ok".into()))?;
    guard(scalar(db, "PRAGMA application_id")? == Value::Integer(0x41435632))?;
    guard(scalar(db, "PRAGMA user_version")? == Value::Integer(2))?;
    let mut expected: Vec<_> = SCHEMA
        .split(';')
        .map(str::trim)
        .filter(|s| s.starts_with("CREATE TABLE "))
        .map(normalized)
        .collect();
    let mut found = vec![];
    for row in db
        .query(
            "SELECT sql FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'",
            &[],
            3,
        )?
        .data
    {
        let [Value::Text(sql)] = &row[..] else {
            return Err(PRESERVE);
        };
        found.push(normalized(sql));
    }
    expected.sort();
    found.sort();
    guard(found == expected)?;
    guard(scalar(db, "SELECT count(*) FROM profile")? == Value::Integer(1))?;
    guard(
        db.query("PRAGMA foreign_key_check", &[], 2)?
            .data
            .is_empty(),
    )?;
    for (index,sql) in [
        "SELECT 1 FROM objects WHERE NOT json_valid(data) OR length(digest) IS NOT 64 LIMIT 1",
        "SELECT 1 FROM objects WHERE kind='profile-compatibility' AND
         (key IS NOT 'reader' OR json_type(data,'$.protection') IS NOT 'integer' OR json_extract(data,'$.protection') IS NOT 1) LIMIT 1",
        "SELECT 1 FROM requests WHERE owner IS NOT 'pc' OR NOT json_valid(data) OR key IS NOT json_extract(data,'$.key')
         OR length(json_extract(data,'$.bodyHash')) IS NOT 64 OR json_type(data,'$.action') IS NOT 'text' LIMIT 1",
        "SELECT 1 FROM runs WHERE NOT json_valid(data) OR id IS NOT json_extract(data,'$.id') LIMIT 1",
        "SELECT 1 FROM events WHERE NOT json_valid(data) OR runId IS NOT json_extract(data,'$.runId')
         OR seq IS NOT json_extract(data,'$.seq') LIMIT 1",
        "SELECT 1 FROM objects WHERE kind IN ('receipt','file-receipt','file-group')
         AND (key IS NOT json_extract(data,'$.id') OR (kind!='file-group' AND json_type(data,'$.version') IS NOT 'integer')) LIMIT 1",
        "SELECT 1 FROM requests WHERE json_extract(data,'$.action')='apply'
         AND json_extract(data,'$.target') IS NOT json_extract(data,'$.runId') LIMIT 1",
        "SELECT 1 FROM runs r WHERE NOT EXISTS (SELECT 1 FROM events e
         WHERE e.runId=r.id AND e.seq=json_extract(r.data,'$.stateVersion')) LIMIT 1",
    ].iter().enumerate() {
        if !db.query(sql,&[],2)?.data.is_empty(){return Err(1100+index as i32);}
    }
    Ok(())
}
fn transfer_file(name: &str, suffix: &str) -> bool {
    name.strip_prefix("transfer-")
        .and_then(|s| s.strip_suffix(suffix))
        .is_some_and(|key| {
            key.len() == 36
                && key.bytes().enumerate().all(|(i, b)| {
                    if matches!(i, 8 | 13 | 18 | 23) {
                        b == b'-'
                    } else {
                        matches!(b,b'0'..=b'9'|b'a'..=b'f')
                    }
                })
        })
}
fn no_sidecars(path: &str, suffixes: &[&str]) -> bool {
    suffixes.iter().all(|s| matches!(std::fs::symlink_metadata(format!("{path}{s}")),Err(e) if e.kind()==io::ErrorKind::NotFound))
}
struct Session {
    db: Database,
    mode: u8,
    file: PathBuf,
}
impl Session {
    fn open(first: Request) -> Result<Self> {
        let mode = first.op;
        let path = Path::new(&first.sql);
        let name = path.file_name().and_then(|s| s.to_str()).ok_or(BAD)?;
        guard(path.is_absolute() && first.values.is_empty())?;
        match (mode, name) {
            (10, "registry.sqlite") | (11, "instance.sqlite") | (12, "registry.sqlite") => {}
            (10 | 13 | 14 | 15 | 17, "canvas.sqlite") => {}
            (16, _)
                if transfer_file(name, "-source.sqlite") || transfer_file(name, "-next.sqlite") =>
            {
                guard(no_sidecars(&first.sql, &["-wal", "-shm", "-journal"]))?;
            }
            _ => return Err(BAD),
        }
        if mode == 13 {
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(path)
                .map_err(|_| 14)?;
        }
        let flags = match mode {
            10 | 15 | 16 => 1,
            11 | 12 => 6,
            _ => 2,
        };
        let db = if flags == 1 && no_sidecars(&first.sql, &["-wal", "-journal"]) {
            Database::open(&probe_uri(&first.sql), flags | 0x40)?
        } else {
            Database::open(&first.sql, flags)?
        };
        db.exec("PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY;")?;
        if flags == 1 {
            db.exec("PRAGMA query_only=ON;")?
        }
        if mode == 16 || (matches!(mode, 10 | 14 | 17) && name == "canvas.sqlite") {
            inspect(&db).map_err(|_| PRESERVE)?;
        }
        if mode == 13 || mode == 14 {
            let mode_result = db.query("PRAGMA journal_mode=WAL", &[], 6)?;
            guard(
                mode_result.data.first().and_then(|r| r.first())
                    == Some(&Value::Text("wal".into())),
            )?;
            db.exec("PRAGMA synchronous=FULL;")?;
            if mode == 13 {
                db.exec(SCHEMA)?
            }
        }
        Ok(Self {
            db,
            mode,
            file: path.to_path_buf(),
        })
    }
    // The writable transfer connection has two operations. It cannot execute
    // general SQL or vacuum into an arbitrary path, URI, or existing file.
    fn transfer(&self, req: Request) -> Result<Rows> {
        if req.op == 2 && req.sql == "PRAGMA journal_mode=DELETE" && req.values.is_empty() {
            return self.db.query(&req.sql, &[], 6);
        }
        let [Value::Text(dest)] = &req.values[..] else {
            return Err(BAD);
        };
        let name = Path::new(dest)
            .file_name()
            .and_then(|s| s.to_str())
            .ok_or(BAD)?;
        guard(
            req.op == 4
                && req.sql == "VACUUM INTO ?"
                && transfer_file(name, "-source.sqlite")
                && self.file.with_file_name(name).to_str() == Some(dest)
                && no_sidecars(dest, &["-wal", "-shm", "-journal"])
                && self
                    .db
                    .query("PRAGMA journal_mode", &[], 6)?
                    .data
                    .first()
                    .and_then(|row| row.first())
                    == Some(&Value::Text("delete".into())),
        )?;
        let mut opts = OpenOptions::new();
        #[cfg(windows)]
        std::os::windows::fs::OpenOptionsExt::share_mode(&mut opts, 3);
        let _reserved = opts
            .write(true)
            .create_new(true)
            .open(dest)
            .map_err(|_| 14)?;
        self.db.query(&req.sql, &req.values, 6)
    }
    fn control(&self, sql: &str) -> Result<()> {
        if self.mode == 10 && matches!(sql, "BEGIN" | "ROLLBACK" | "COMMIT") {
            return self.db.exec(sql);
        }
        if matches!(self.mode, 10 | 15 | 16 | 17) {
            return Err(8);
        }
        for s in sql.split(';').map(str::trim).filter(|s| !s.is_empty()) {
            if matches!(
                s,
                "BEGIN EXCLUSIVE" | "BEGIN IMMEDIATE" | "BEGIN" | "ROLLBACK" | "COMMIT"
            ) {
                continue;
            }
            if self.mode == 12
                && (matches!(
                    s,
                    "PRAGMA busy_timeout=2500"
                        | "PRAGMA synchronous=FULL"
                        | "PRAGMA user_version=7"
                ) || s.starts_with("CREATE TABLE IF NOT EXISTS owners(")
                    || s.starts_with("CREATE TABLE IF NOT EXISTS checkpoints("))
            {
                continue;
            }
            if s.strip_prefix("PRAGMA max_page_count=")
                .and_then(|n| n.parse::<u32>().ok())
                .is_some()
            {
                continue;
            }
            return Err(BAD);
        }
        self.db.exec(sql)
    }
    fn call(&self, req: Request) -> Result<Rows> {
        let sql = req.sql.trim();
        if self.mode == 17 {
            return self.transfer(req);
        }
        if self.mode == 15
            && !(req.op == 2 && matches!(sql, "PRAGMA user_version" | "PRAGMA application_id"))
        {
            return Err(8);
        }
        match req.op {
            1 if req.values.is_empty() => {
                self.control(sql)?;
                Ok(Rows::default())
            }
            2 | 3 if sql.starts_with("SELECT ") || sql.starts_with("PRAGMA ") => {
                self.db.query(sql, &req.values, req.op)
            }
            4 if self.mode == 10 => Err(8),
            4 if (self.mode == 12 || self.mode == 13 || self.mode == 14)
                && ["INSERT ", "UPDATE ", "DELETE "]
                    .iter()
                    .any(|p| sql.starts_with(p)) =>
            {
                self.db.query(sql, &req.values, 4)
            }
            _ => Err(BAD),
        }
    }
}
fn read(input: &mut impl Read) -> io::Result<Vec<u8>> {
    let mut header = [0; 4];
    input.read_exact(&mut header)?;
    let size = u32::from_le_bytes(header) as usize;
    if !(5..=MAX_FRAME).contains(&size) {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let mut buf = vec![0; size];
    input.read_exact(&mut buf)?;
    Ok(buf)
}
fn parse(buf: &[u8]) -> io::Result<Request> {
    Request::parse(buf).map_err(|_| io::ErrorKind::InvalidData.into())
}
fn send(out: &mut impl Write, data: Result<Vec<u8>>, tx: bool) -> io::Result<()> {
    let body = data.unwrap_or_else(|code| {
        let mut bytes = code.to_le_bytes().to_vec();
        bytes.push(tx as u8);
        bytes
    });
    out.write_all(&(body.len() as u32).to_le_bytes())?;
    out.write_all(&body)?;
    out.flush()
}
/// Run one bounded stream until close or producer EOF. Errors are numeric
/// SQLite codes only. No profile data, paths or SQL are logged.
pub fn serve() -> io::Result<()> {
    let mut input = io::stdin().lock();
    let mut out = io::stdout().lock();
    let session = match Session::open(parse(&read(&mut input)?)?) {
        Ok(s) => s,
        Err(n) => return send(&mut out, Err(n), false),
    };
    send(&mut out, session.db.response(Rows::default()), false)?;
    while let Ok(frame) = read(&mut input) {
        if frame[0] == 6 && matches!(session.mode, 13 | 14) {
            let reply =
                dd_engine::session_decision(&frame[1..]).ok_or(io::ErrorKind::InvalidData)?;
            send(&mut out, Ok(reply), false)?;
            continue;
        }
        let req = parse(&frame)?;
        if req.op == 5 {
            drop(session);
            return send(&mut out, Rows::default().encode(false, 0, 0), false);
        }
        let data = session.call(req).and_then(|rows| session.db.response(rows));
        send(&mut out, data, session.db.transaction())?;
    }
    Ok(())
}
