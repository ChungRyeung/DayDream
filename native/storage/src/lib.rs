//! Private one-connection SQLite session for the M7 host.
//! Client calls are serialized; parameters and column values have explicit types.
#![deny(unsafe_code)]
#[cfg(any(windows, target_os = "linux"))]
mod session;
#[cfg(any(windows, target_os = "linux"))]
#[allow(unsafe_code)]
mod sqlite;
#[cfg(any(windows, target_os = "linux"))]
pub use session::serve;
#[cfg(any(windows, target_os = "linux"))]
mod cutover;
#[cfg(any(windows, target_os = "linux"))]
pub use cutover::Profile;
#[cfg(any(windows, target_os = "linux"))]
pub use cutover::command;
#[cfg(any(windows, target_os = "linux"))]
mod registry_guard;
#[cfg(any(windows, target_os = "linux"))]
pub use registry_guard::{RegistryLease, claim_registry};

/// Isolate the ownership registry from the project and the working directory.
#[cfg(target_os = "linux")]
pub fn local_data() -> std::result::Result<std::path::PathBuf, &'static str> {
    use std::{env, path::PathBuf};
    let absolute = |key| {
        env::var_os(key)
            .map(PathBuf::from)
            .filter(|p| p.is_absolute())
    };
    absolute("LOCALAPPDATA")
        .or_else(|| absolute("XDG_DATA_HOME").map(|p| p.join("daydream")))
        .or_else(|| absolute("HOME").map(|p| p.join(".local/share/daydream")))
        .ok_or("M9_PROFILE_UNSAFE")
}

type Result<T> = std::result::Result<T, i32>;
const MAX_FRAME: usize = 128 * 1024 * 1024;
const BAD: i32 = 21;
const TOO_BIG: i32 = 18;

#[derive(Debug, PartialEq)]
enum Value {
    Null,
    Integer(i64),
    Text(String),
}
#[derive(Default)]
struct Rows {
    names: Vec<String>,
    data: Vec<Vec<Value>>,
    size: usize,
}
impl Rows {
    fn push(&mut self, row: Vec<Value>) -> Result<()> {
        for value in &row {
            self.size += match value {
                Value::Null => 1,
                Value::Integer(_) => 9,
                Value::Text(s) => 5 + s.len(),
            };
        }
        if self.size > MAX_FRAME || self.data.len() >= 1_000_000 {
            return Err(TOO_BIG);
        }
        self.data.push(row);
        Ok(())
    }
    fn encode(self, tx: bool, changes: i32, id: i64) -> Result<Vec<u8>> {
        let mut out = Vec::with_capacity(self.size + 32);
        out.extend(0i32.to_le_bytes());
        out.push(tx as u8);
        out.extend(changes.to_le_bytes());
        out.extend(id.to_le_bytes());
        out.extend((self.names.len() as u32).to_le_bytes());
        out.extend((self.data.len() as u32).to_le_bytes());
        fn text(out: &mut Vec<u8>, data: &str) {
            out.extend((data.len() as u32).to_le_bytes());
            out.extend(data.as_bytes());
        }
        for name in self.names {
            text(&mut out, &name)
        }
        for value in self.data.into_iter().flatten() {
            match value {
                Value::Null => out.push(0),
                Value::Integer(n) => {
                    out.push(1);
                    out.extend(n.to_le_bytes());
                }
                Value::Text(s) => {
                    out.push(2);
                    text(&mut out, &s);
                }
            }
        }
        if out.len() > MAX_FRAME {
            return Err(TOO_BIG);
        }
        Ok(out)
    }
}

fn take<'a>(data: &mut &'a [u8], n: usize) -> Result<&'a [u8]> {
    let (head, tail) = data.split_at_checked(n).ok_or(BAD)?;
    *data = tail;
    Ok(head)
}
fn string(data: &mut &[u8]) -> Result<String> {
    let n = u32::from_le_bytes(take(data, 4)?.try_into().unwrap()) as usize;
    let bytes = take(data, n)?;
    if bytes.contains(&0) {
        return Err(BAD);
    }
    String::from_utf8(bytes.to_vec()).map_err(|_| BAD)
}

#[derive(Debug)]
struct Request {
    op: u8,
    sql: String,
    values: Vec<Value>,
}
impl Request {
    fn parse(mut data: &[u8]) -> Result<Self> {
        let op = take(&mut data, 1)?[0];
        let sql = string(&mut data)?;
        if sql.len() > 65536 {
            return Err(BAD);
        }
        let mut values = vec![];
        while !data.is_empty() {
            if values.len() >= 32 {
                return Err(BAD);
            }
            values.push(match take(&mut data, 1)?[0] {
                0 => Value::Null,
                1 => Value::Integer(i64::from_le_bytes(take(&mut data, 8)?.try_into().unwrap())),
                2 => Value::Text(string(&mut data)?),
                _ => return Err(BAD),
            });
        }
        Ok(Self { op, sql, values })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn malformed_frames_are_rejected_before_sqlite() {
        let mut data = vec![3, 1, 0, 0, 0, b'A', 2, 4, 0, 0, 0, 240, 159, 154, 128];
        for i in 0..data.len() {
            if i != 6 {
                assert!(Request::parse(&data[..i]).is_err())
            }
        }
        assert_eq!(
            Request::parse(&data).unwrap().values[0],
            Value::Text("🚀".into())
        );
        data.extend([0; 32]);
        assert!(Request::parse(&data).is_err());
        assert!(Request::parse(&[3, 1, 0, 0, 0, 0]).is_err());
    }
    #[test]
    fn row_types_include_null_and_negative_integers() {
        let mut rows = Rows {
            names: vec!["a".into(), "b".into(), "c".into()],
            ..Rows::default()
        };
        rows.push(vec![
            Value::Null,
            Value::Integer(-5),
            Value::Text("한글".into()),
        ])
        .unwrap();
        let b = rows.encode(true, 1, 2).unwrap();
        assert_eq!(b[4], 1);
        assert_eq!(b.len(), 25 + 15 + 1 + 9 + 11);
    }
}
