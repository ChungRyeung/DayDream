//! Private DDJ6 stream, whose last field is the target's stdin, never the daemon's.
#![forbid(unsafe_code)]
use std::io::{self, Read};
use std::time::Duration;

pub struct Request {
    pub duplex: bool,
    pub exe: Vec<u16>,
    pub command: Vec<u16>,
    pub cwd: Vec<u16>,
    pub env: Vec<u16>,
    pub input: Vec<u8>,
    pub timeout: Duration,
}

fn ensure(ok: bool) -> io::Result<()> {
    if ok {
        Ok(())
    } else {
        Err(io::ErrorKind::InvalidData.into())
    }
}
fn number(r: &mut impl Read) -> io::Result<u32> {
    let mut b = [0; 4];
    r.read_exact(&mut b)?;
    Ok(u32::from_le_bytes(b))
}
fn field(r: &mut impl Read, max: u32) -> io::Result<Vec<u8>> {
    let n = number(r)?;
    ensure(n <= max)?;
    let mut b = vec![0; n as usize];
    r.read_exact(&mut b)?;
    Ok(b)
}
fn wide(r: &mut impl Read, max: u32) -> io::Result<Vec<u16>> {
    let bytes = field(r, max)?;
    let (words, rem) = bytes.as_chunks::<2>();
    ensure(rem.is_empty())?;
    Ok(words.iter().copied().map(u16::from_le_bytes).collect())
}
fn terminated(r: &mut impl Read) -> io::Result<Vec<u16>> {
    let mut text = wide(r, 65534)?;
    ensure(!text.is_empty() && !text.contains(&0))?;
    text.push(0);
    Ok(text)
}
fn absolute(path: &[u16]) -> bool {
    #[cfg(target_os = "linux")]
    if path.starts_with(&[47]) {
        return true;
    }
    matches!(path, [65..=90 | 97..=122, 58, 47 | 92, ..] | [92, 92, ..])
}
fn valid_env(bytes: &[u16]) -> bool {
    if bytes == [0, 0] {
        return true;
    }
    let Some(items) = bytes.strip_suffix(&[0, 0]) else {
        return false;
    };
    items
        .split(|&x| x == 0)
        .all(|item| item.first() != Some(&61) && item.contains(&61))
}
pub fn decode(r: &mut impl Read) -> io::Result<Request> {
    let tag = number(r)?;
    let duplex = tag == u32::from_le_bytes(*b"DDX6");
    ensure(duplex || tag == u32::from_le_bytes(*b"DDJ6"))?;
    let ms = number(r)?;
    ensure((1..=i32::MAX as u32).contains(&ms))?;
    let exe = terminated(r)?;
    let command = terminated(r)?;
    let cwd = terminated(r)?;
    ensure(absolute(&cwd) && absolute(&exe))?;
    let env = wide(r, 1024 * 1024)?;
    ensure(valid_env(&env))?;
    let input = field(r, if duplex { 0 } else { 16 * 1024 * 1024 })?;
    Ok(Request {
        duplex,
        exe,
        command,
        cwd,
        env,
        input,
        timeout: Duration::from_millis(ms.into()),
    })
}

// DDX6 frames can follow the registration acknowledgement. A zero frame
// closes just the child's stdin. EOF on the separate control pipe cancels
// even a server that ignores EOF or is no longer reading its own stdin.
pub fn frames(r: &mut impl Read, tx: std::sync::mpsc::Sender<Vec<u8>>) {
    let mut left = 16 * 1024 * 1024;
    while let Ok(data) = field(r, left.min(4 * 1024 * 1024)) {
        if data.is_empty() {
            drop(tx);
            let _ = r.read_exact(&mut [0]);
            return;
        }
        left -= data.len() as u32;
        if tx.send(data).is_err() {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn packet(env: &str) -> Vec<u8> {
        let mut v = b"DDJ6".to_vec();
        v.extend(250_u32.to_le_bytes());
        for text in [r"C:\test.exe", r#""C:\test.exe" 가"#, r"C:\한글", env] {
            let bytes: Vec<_> = text.encode_utf16().flat_map(u16::to_le_bytes).collect();
            v.extend((bytes.len() as u32).to_le_bytes());
            v.extend(bytes);
        }
        v.extend(3_u32.to_le_bytes());
        v.extend([0, 10, 255]);
        v
    }
    #[test]
    fn lengths_and_terminal_byte_are_exact() {
        let mut data = packet("A=B\0C=D\0\0");
        for n in 0..data.len() {
            assert!(decode(&mut &data[..n]).is_err());
        }
        data.push(1);
        let mut read = &data[..];
        let req = decode(&mut read).unwrap();
        assert_eq!(req.input, [0, 10, 255]);
        assert_eq!(read, [1]);
        assert_eq!(req.timeout.as_millis(), 250);
        assert_eq!(req.exe.last(), Some(&0));
        assert_eq!(req.command.last(), Some(&0));
        assert_eq!(req.cwd.last(), Some(&0));
        assert!(valid_env(&req.env));
    }
    #[test]
    fn reject_invalid_command_and_unterminated_environment() {
        for env in [
            "",
            "\0",
            "KEY=VALUE\0",
            "NO_EQUALS\0\0",
            "=value\0\0",
            "A=B\0\0C=D\0\0",
        ] {
            assert!(decode(&mut &packet(env)[..]).is_err());
        }
        let orig = packet("\0\0");
        for (offset, value) in [
            (0, 0u32),
            (4, u32::MAX),
            (4, 0),
            (8, 1),
            (8, 65536),
            (12, 0),
        ] {
            let mut bad = orig.clone();
            bad[offset..offset + 4].copy_from_slice(&value.to_le_bytes());
            assert!(decode(&mut &bad[..]).is_err());
        }
    }
}
