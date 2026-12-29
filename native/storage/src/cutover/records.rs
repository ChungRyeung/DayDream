//! Validate protected application records and the shared rollback fence.
//! Original v2 rows are retained byte-for-byte, including private content.
use super::{
    Check, Report,
    files::{hash, hold, name},
    require,
};
use crate::{
    Value,
    session::{inspect, scalar},
    sqlite::Database,
};
use std::{collections::BTreeMap, fmt::Write, fs::File, path::Path};
const BROKEN: &str = "M9_INCOMPATIBLE_DATA";
const REG: &str = "M9_OWNERSHIP_MISMATCH";
pub(super) const REG_SCHEMA: [&str; 2] = [
    "CREATE TABLE owners(id TEXT PRIMARY KEY, record TEXT NOT NULL,digest TEXT NOT NULL)",
    "CREATE TABLE checkpoints(owner TEXT,id TEXT,revision INTEGER,digest TEXT,PRIMARY KEY(owner,id))",
];

pub(super) fn string(db: &Database, sql: &str) -> Check<String> {
    let Value::Text(s) = scalar(db, sql).map_err(|_| BROKEN)? else {
        return Err(BROKEN);
    };
    Ok(s)
}
fn number(db: &Database, sql: &str) -> Check<i64> {
    let Value::Integer(n) = scalar(db, sql).map_err(|_| BROKEN)? else {
        return Err(BROKEN);
    };
    Ok(n)
}
fn rows(db: &Database, sql: &str) -> Check<Vec<Vec<Value>>> {
    db.query(sql, &[], 3).map(|s| s.data).map_err(|_| BROKEN)
}
fn clean(db: &Database, sql: &str) -> Check<()> {
    require(
        db.query(sql, &[], 2).map_err(|_| BROKEN)?.data.is_empty(),
        BROKEN,
    )
}

// JSON is already validated and emitted compactly by the v2 writer. Preserve
// escaped strings and number spellings while reproducing hashBody's key order.
fn token<'a>(src: &mut &'a str) -> Check<&'a str> {
    let data = src.as_bytes();
    let n = if data.first() == Some(&b'"') {
        let mut i = 1;
        loop {
            match data.get(i) {
                Some(b'"') => break i + 1,
                Some(b'\\') => i += 2,
                Some(_) => i += 1,
                None => return Err(BROKEN),
            }
        }
    } else {
        src.find([',', ']', '}']).unwrap_or(src.len())
    };
    require(n > 0, BROKEN)?;
    let (s, tail) = src.split_at(n);
    *src = tail;
    Ok(s)
}
fn canonical(src: &mut &str, depth: usize) -> Check<String> {
    require(depth < 128, BROKEN)?;
    let Some(start @ ('[' | '{')) = src.chars().next() else {
        return Ok(token(src)?.into());
    };
    *src = &src[1..];
    let end = if start == '[' { ']' } else { '}' };
    let mut out = String::from(start);
    let mut fields = Vec::new();
    while !src.starts_with(end) {
        let key = if start == '{' {
            let key = token(src)?;
            *src = src.strip_prefix(':').ok_or(BROKEN)?;
            key
        } else {
            ""
        };
        fields.push((key, canonical(src, depth + 1)?));
        if src.starts_with(end) {
            break;
        }
        *src = src.strip_prefix(',').ok_or(BROKEN)?;
    }
    *src = &src[1..];
    if start == '{' {
        fields.sort_by(|a, b| a.0.encode_utf16().cmp(b.0.encode_utf16()));
    }
    for (i, (k, v)) in fields.into_iter().enumerate() {
        if i != 0 {
            out.push(',');
        }
        if !k.is_empty() {
            out.push_str(k);
            out.push(':');
        }
        out.push_str(&v);
    }
    out.push(end);
    Ok(out)
}
fn digest(mut raw: &str) -> Check<String> {
    let ordered = canonical(&mut raw, 0)?;
    require(raw.is_empty(), BROKEN)?;
    hash(ordered.as_bytes())
}

struct Receipt {
    version: i64,
    digest: String,
}
fn registry(db: &Database, owner: &str, receipts: &BTreeMap<String, Receipt>) -> Check<()> {
    require(
        string(db, "PRAGMA quick_check")? == "ok"
            && matches!(number(db, "PRAGMA user_version")?, 0 | 7),
        REG,
    )?;
    let tables = rows(
        db,
        "SELECT sql FROM sqlite_schema WHERE substr(name,1,7)!='sqlite_'",
    )?;
    require(
        tables.len() == 2
            && REG_SCHEMA
                .iter()
                .all(|s| tables.contains(&vec![Value::Text(s.to_string())])),
        REG,
    )?;
    for row in rows(
        db,
        "SELECT id,record,digest,json_extract(record,'$.owner'),json_extract(record,'$.receipt') FROM owners",
    )? {
        let [
            Value::Text(id),
            Value::Text(data),
            Value::Text(sha),
            Value::Text(who),
            Value::Text(receipt),
        ] = &row[..]
        else {
            return Err(REG);
        };
        require(id == receipt && &digest(data)? == sha, REG)?;
        require(who != owner, "M9_RECOVERY_REQUIRED")?;
    }
    for row in db
        .query(
            "SELECT id,revision,digest FROM checkpoints WHERE owner=?",
            &[Value::Text(owner.to_owned())],
            3,
        )
        .map_err(|_| REG)?
        .data
    {
        let [Value::Text(id), Value::Integer(min), Value::Text(sha)] = &row[..] else {
            return Err(REG);
        };
        let prior = receipts.get(id).ok_or(REG)?;
        require(
            *min > 0 && (prior.version > *min || (prior.version == *min && &prior.digest == sha)),
            REG,
        )?;
    }
    Ok(())
}

pub(super) fn check(
    db: &Database,
    reg: &Database,
    home: &Path,
    profile: &str,
    report: &mut Report,
) -> Check<()> {
    inspect(db).map_err(|code| match code {
        1100 => "M9_INVALID_OBJECT",
        1101 => "M9_INVALID_READER",
        1102 => "M9_INVALID_REQUEST",
        1103 => "M9_INVALID_RUN",
        1104 => "M9_INVALID_EVENT",
        1105 => "M9_INVALID_RECEIPT",
        1106 => "M9_INVALID_CLAIM",
        1107 => "M9_INVALID_CURSOR",
        1001 => "M9_SCHEMA_UNSUPPORTED",
        _ => "M9_READ_FAILED",
    })?;
    require(
        profile == string(db, "SELECT id FROM profile")?,
        "M9_ID_MISMATCH",
    )?;
    report.runs = number(db, "SELECT count(*) FROM runs")?;
    report.requests = number(db, "SELECT count(*) FROM requests")?;
    report.receipts = number(
        db,
        "SELECT count(*) FROM objects WHERE kind IN ('receipt','file-receipt','file-group')",
    )?;
    report.outbox = number(
        db,
        "SELECT coalesce(sum(json_array_length(data)),0) FROM objects WHERE kind='pc-web-outbox'",
    )?;
    report.pending=number(db,"SELECT count(*) FROM objects WHERE kind IN ('receipt','file-receipt','file-group') AND (
        json_extract(data,'$.state') IN ('preparing','pending','partial','applying','undoing','recovery_required')
        OR json_extract(data,'$.postTest')='running' OR json_extract(data,'$.request') IS NOT NULL
        OR json_extract(data,'$.pending') IS NOT NULL OR json_extract(data,'$.lease') IS NOT NULL
        OR json_extract(data,'$.undo.state')='running')")?;
    report.busy=number(db,"SELECT count(*) FROM runs WHERE json_extract(data,'$.state') IN (
        'queued','running','paused','waiting_hook_approval','waiting_handoff','waiting_tool_approval',
        'cancelling','preparing','applying','undoing','recovery_required','waiting_approval','reject_pending')")?;
    report.reader_pending = number(
        db,
        "SELECT count(*) FROM objects WHERE kind='profile-compatibility' AND key='reader'",
    )? == 0;
    if report.reader_pending {
        // Legacy v2 defaulted to reader 1 (tools/selection.mjs). Never
        // downgrade a protected operation, missing receipt or future reader.
        require(
            report.state != "active" && report.receipts == 0 && report.outbox == 0,
            "M9_READER_REQUIRED",
        )?;
        clean(
            db,
            "SELECT 1 FROM requests WHERE json_extract(data,'$.action') NOT IN
           ('flow-run','live-control','run','cancel','answer','retry','resume','pause') LIMIT 1",
        )
        .map_err(|_| "M9_READER_REQUIRED")?;
        clean(
            db,
            "SELECT 1 FROM runs WHERE json_extract(data,'$.receiptId') IS NOT NULL
           OR json_extract(data,'$.receiptState') IS NOT NULL LIMIT 1",
        )
        .map_err(|_| "M9_READER_REQUIRED")?;
    }
    clean(db,"SELECT 1 FROM objects o WHERE kind='receipt' AND json_extract(o.data,'$.applyRequest') IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM requests r WHERE r.owner='pc' AND r.key=json_extract(o.data,'$.applyRequest')
        AND json_extract(r.data,'$.action')='apply' AND json_extract(r.data,'$.runId')=json_extract(o.data,'$.runId')
        AND coalesce(json_extract(r.data,'$.result.id'),o.key)=o.key) LIMIT 1").map_err(|_|"M9_CLAIM_MISMATCH")?;
    clean(db,"SELECT 1 FROM objects a WHERE a.kind IN ('file-receipt','file-backup') AND NOT EXISTS (
        SELECT 1 FROM objects b WHERE a.key=b.key AND b.kind IN ('file-backup','file-receipt') AND b.kind!=a.kind) LIMIT 1").map_err(|_|"M9_FILE_BACKUP_MISMATCH")?;
    let mut records = BTreeMap::new();
    let mut after = 0;
    loop {
        let page=db.query("SELECT rowid,kind,key,data,digest,CASE WHEN kind IN ('receipt','file-receipt','file-group') THEN json_extract(data,'$.version') END FROM objects WHERE rowid>? ORDER BY rowid LIMIT 16",&[Value::Integer(after)],3).map_err(|_|"M9_OBJECT_READ_FAILED")?.data;
        if page.is_empty() {
            break;
        }
        for row in page {
            let [
                Value::Integer(i),
                Value::Text(kind),
                Value::Text(id),
                Value::Text(data),
                Value::Text(sha),
                version,
            ] = &row[..]
            else {
                return Err(BROKEN);
            };
            after = *i;
            require(&hash(data.as_bytes())? == sha, "M9_OBJECT_DIGEST")?;
            if matches!(kind.as_str(), "receipt" | "file-receipt" | "file-group") {
                let Value::Integer(n) = version else {
                    return Err(BROKEN);
                };
                require(*n > 0, BROKEN)?;
                let key = if kind == "file-group" {
                    format!("batch-{id}")
                } else {
                    id.to_owned()
                };
                let receipt = Receipt {
                    version: *n,
                    digest: digest(data)?,
                };
                require(records.insert(key, receipt).is_none(), BROKEN)?;
            }
        }
    }
    let dir = name(home)?.to_lowercase().replace('\\', "\\\\");
    let owner = hash(format!(r#"["{profile}","{dir}"]"#).as_bytes())?;
    registry(reg, &owner, &records)
}

pub(super) fn backups(db: &Database, home: &Path, dest: Option<&Path>) -> Check<String> {
    use std::io::{Read, Write as _};
    let mut index = String::new();
    let mut pins = None;
    for row in rows(db,"SELECT key,json_extract(data,'$.backupHash') FROM objects WHERE kind='receipt'
        AND json_extract(data,'$.backupExpiredAt') IS NULL AND (json_extract(data,'$.state')!='aborted_before_write'
        OR json_extract(data,'$.backupHash') IS NOT NULL) ORDER BY key")? {
        let [Value::Text(id),Value::Text(sha)]=&row[..] else{return Err("M9_BACKUP_MISSING")};
        require(id.len()==36 && id.bytes().all(|b|b.is_ascii_hexdigit()||b==b'-'),BROKEN)?;
        let path=home.join("backups");
        if pins.is_none(){pins=Some(super::files::pin(&path)?.1);}
        let file=format!("{id}.json");
        let mut bytes=Vec::new();
        hold(&path.join(&file))?.take(8*1024*1024+1).read_to_end(&mut bytes).map_err(|_|BROKEN)?;
        require(&hash(&bytes)?==sha,"M9_BACKUP_DAMAGED")?;
        if let Some(folder)=dest{
            let mut out=File::create_new(folder.join(&file)).map_err(|_|"M9_SAVE_FAILED")?;
            out.write_all(&bytes).and_then(|()|out.sync_all()).map_err(|_|"M9_SAVE_FAILED")?;
        }
        writeln!(index,"{file} {sha}").map_err(|_|BROKEN)?;
    }
    Ok(index)
}

#[test]
fn order_matches_legacy_json_stringify() {
    let mut raw = r#"{"b":[{"z":1,"a":true},null],"a":"x\""}"#;
    assert_eq!(
        canonical(&mut raw, 0).unwrap(),
        r#"{"a":"x\"","b":[{"a":true,"z":1},null]}"#
    );
    assert!(raw.is_empty());
}
