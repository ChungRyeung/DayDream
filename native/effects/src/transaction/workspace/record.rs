//! Length-framed UTF-8 metadata, exact before/after bytes, SHA-256 checksum.
//! No language parser or evaluator is used when opening a saved receipt.
use super::*;
use std::fmt::Write;

#[derive(Clone, PartialEq, Eq)]
pub(super) struct Snapshot {
    pub id: String,
    pub attrs: String,
    pub bytes: Vec<u8>,
}
impl Snapshot {
    pub fn exists(&self) -> bool {
        self.attrs != "-"
    }
    pub fn same_content(&self, other: &Self) -> bool {
        self.exists() == other.exists() && self.bytes == other.bytes
    }
}
#[derive(Clone)]
pub(super) struct Entry {
    pub path: String,
    pub image: Snapshot,
}
#[derive(Clone)]
pub(super) struct Record {
    pub root: PathBuf,
    pub root_id: String,
    pub work_id: String,
    pub log_id: String,
    pub git: String,
    pub key: String,
    pub entries: Vec<Entry>,
}
const HEADER: &[u8] = b"DDTX1\0";

fn push(out: &mut Vec<u8>, b: &[u8]) {
    out.extend_from_slice(&(b.len() as u32).to_le_bytes());
    out.extend_from_slice(b);
}
fn take<'a>(data: &mut &'a [u8], n: usize) -> Result<&'a [u8]> {
    let (left, right) = data.split_at_checked(n).ok_or(DAMAGED)?;
    *data = right;
    Ok(left)
}
fn field<'a>(data: &mut &'a [u8]) -> Result<&'a [u8]> {
    let n = u32::from_le_bytes(take(data, 4)?.try_into().map_err(|_| DAMAGED)?);
    take(data, n as usize)
}
fn string(data: &mut &[u8]) -> Result<String> {
    let s = std::str::from_utf8(field(data)?).map_err(|_| DAMAGED)?;
    require(
        !s.is_empty() && s.len() <= 32768 && !s.chars().any(char::is_control),
        DAMAGED,
    )?;
    Ok(s.into())
}
pub(super) fn text(bytes: &[u8]) -> Result<&str> {
    let value = std::str::from_utf8(bytes).map_err(|_| "UTF8_REQUIRED")?;
    require(
        bytes.len() <= TEXT as usize
            && value.chars().all(|c| {
                (!c.is_control() && !matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
                    || matches!(c, '\t' | '\n' | '\r')
            }),
        "UNSUPPORTED_TEXT",
    )?;
    Ok(value)
}

impl Record {
    pub fn pack(&self) -> Result<Vec<u8>> {
        let mut b = HEADER.to_vec();
        for f in [
            name(&self.root)?,
            &self.root_id,
            &self.log_id,
            &self.work_id,
            &self.git,
            &self.key,
        ] {
            push(&mut b, f.as_bytes());
        }
        for e in &self.entries {
            for f in [&e.path, &e.image.id, &e.image.attrs] {
                push(&mut b, f.as_bytes())
            }
            push(&mut b, &e.image.bytes);
        }
        b.extend_from_slice(hash(&b)?.as_bytes());
        require(b.len() <= JOURNAL_MAX, "SELECTION_TOO_LARGE")?;
        Ok(b)
    }
    pub fn unpack(raw: &[u8]) -> Result<Self> {
        let (mut data, digest) = raw
            .split_at_checked(raw.len().checked_sub(64).ok_or(DAMAGED)?)
            .ok_or(DAMAGED)?;
        require(
            hash(data)?.as_bytes() == digest && take(&mut data, HEADER.len())? == HEADER,
            DAMAGED,
        )?;
        let root = PathBuf::from(string(&mut data)?);
        require(root.is_absolute() && root.parent().is_some(), DAMAGED)?;
        let root_id = string(&mut data)?;
        let log_id = string(&mut data)?;
        let work_id = string(&mut data)?;
        let git = string(&mut data)?;
        let key = string(&mut data)?;
        let mut entries = vec![];
        let mut known = std::collections::BTreeSet::new();
        let mut total = 0;
        while !data.is_empty() {
            require(entries.len() < MAX_FILES, DAMAGED)?;
            let path = valid_path(&string(&mut data)?)?;
            require(known.insert(path.to_lowercase()), DAMAGED)?;
            let id = string(&mut data)?;
            let attrs = string(&mut data)?;
            let bytes = field(&mut data)?.to_owned();
            total += bytes.len();
            require(total <= TOTAL, DAMAGED)?;
            text(&bytes)?;
            if attrs == "-" {
                require(id.ends_with(":absent") && bytes.is_empty(), DAMAGED)?;
            } else {
                require(id.ends_with(&hash(&bytes)?), DAMAGED)?;
                super::super::metadata(&attrs).map_err(|_| DAMAGED)?;
            }
            entries.push(Entry {
                path,
                image: Snapshot { id, attrs, bytes },
            });
        }
        require(!entries.is_empty(), DAMAGED)?;
        Ok(Self {
            root,
            root_id,
            work_id,
            log_id,
            git,
            key,
            entries,
        })
    }
    pub fn matches(&self) -> Result<()> {
        for e in &self.entries {
            let (actual, _pins) = inspect(&self.root.join(&e.path))?;
            require(actual == e.image, CONFLICT)?;
        }
        Ok(())
    }
}

fn lines(out: &mut String, side: char, bytes: &[u8]) -> Result<()> {
    for part in text(bytes)?.split_inclusive('\n') {
        out.push(side);
        let raw = part.strip_suffix('\n').unwrap_or(part);
        out.push_str(&raw.replace('\r', "\\r"));
        out.push('\n');
        if !part.ends_with('\n') {
            out.push_str("\\ No newline at end of file\n")
        }
    }
    Ok(())
}
pub(super) fn diff(out: &mut String, old: &Entry, new: &Entry) -> Result<()> {
    let path = old.path.replace('\\', "/");
    let before = if old.image.exists() {
        format!("a/{path}")
    } else {
        "/dev/null".into()
    };
    let after = if new.image.exists() {
        format!("b/{path}")
    } else {
        "/dev/null".into()
    };
    let left = text(&old.image.bytes)?.lines().count();
    let right = text(&new.image.bytes)?.lines().count();
    writeln!(
        out,
        "--- {before}\n+++ {after}\n@@ -{},{left} +{},{right} @@",
        usize::from(left > 0),
        usize::from(right > 0)
    )
    .map_err(|_| IO)?;
    lines(out, '-', &old.image.bytes)?;
    lines(out, '+', &new.image.bytes)
}
