//! Line annotations belong to a specific read-only image and check attempt.
//! They are not prompts, files, or votes. Only a PC action changes status.
use super::*;
use serde_json::json;
#[derive(Serialize, Deserialize)]
struct Annotation {
    id: String,
    stamp: String,
    hash: String,
    attempt: String,
    path: String,
    side: String,
    line: usize,
    text: String,
    at: u64,
    resolved: bool,
    updated: u64,
}
pub(super) fn command(r: &Run, op: &str, fields: &[&str]) -> Result<String> {
    let [stamp, path, rest @ ..] = fields else {
        return Err(NO.into());
    };
    let (actual, hash, files) = changes(r)?;
    if *stamp != actual {
        return Err(STALE.into());
    }
    let (_, before, after) = files.iter().find(|row| row.0 == *path).ok_or(STALE)?;
    let location = r.folder().join("line-notes.json");
    let mut notes: Vec<Annotation> = if location.try_exists().map_err(|_| STALE)? {
        read_json(&location)?
    } else {
        vec![]
    };
    let attempt = r
        .flow()
        .nodes
        .iter()
        .find(|n| n.kind == "Check")
        .map(|n| r.attempt(&n.id))
        .transpose()?
        .unwrap_or("");
    let select = |side: &str| match side {
        "before" => Ok(before.as_deref()),
        "after" => Ok(after.as_deref()),
        _ => Err(NO),
    };
    match (op, rest) {
        ("lines", [side]) => {
            let text = select(side)?.unwrap_or_default();
            let mut lines = String::new();
            for (i, line) in text.lines().enumerate() {
                writeln!(lines, "{:>4}  {}", i + 1, line).map_err(|_| LIMIT)?;
                if lines.len() > 590_000 {
                    return Err(LIMIT.into());
                }
            }
            let rows = notes.iter().filter(|n| n.path == *path).collect::<Vec<_>>();
            return Ok(
                json!({"attempt":attempt,"hash":hash,"text":lines,"notes":rows}).to_string(),
            );
        }
        ("annotate", [side, line, text]) => {
            sessions::require_open(r)?;
            let line: usize = line.parse().map_err(|_| NO)?;
            if notes.len() >= 180
                || text.len() > 1500
                || text.trim().is_empty()
                || text.contains('\0')
                || dd_pty::looks_secret(text)
                || line == 0
                || line > select(side)?.ok_or(NO)?.lines().count()
            {
                return Err("REVIEW_NOTE".into());
            }
            notes.push(Annotation {
                id: nonce()?,
                stamp: actual,
                hash,
                attempt: attempt.to_string(),
                path: path.to_string(),
                side: side.to_string(),
                line,
                text: text.trim().into(),
                at: epoch(),
                resolved: false,
                updated: epoch(),
            });
        }
        ("line-state", [key, mode @ ("resolve" | "reopen")]) => {
            sessions::require_open(r)?;
            let n = notes
                .iter_mut()
                .find(|n| n.id == *key && n.path == *path)
                .ok_or(STALE)?;
            if n.resolved == (*mode == "resolve") {
                return Err(STALE.into());
            }
            n.resolved = *mode == "resolve";
            n.updated = epoch();
        }
        _ => return Err(NO.into()),
    }
    save(&location, &notes)?;
    Ok("OK".into())
}
