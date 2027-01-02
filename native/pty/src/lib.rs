//! Length-bounded daemon input and native ConPTY and Linux PTY adapters.
//! No terminal bytes share the daemon's status channel.
#![deny(unsafe_code)]

use std::io::{self, Error, ErrorKind, Read};
mod privacy;
pub use privacy::looks_secret;
#[cfg(target_os = "linux")]
mod discovery;

#[cfg(windows)]
#[allow(unsafe_code)]
mod platform;
#[cfg(target_os = "linux")]
#[path = "linux.rs"]
#[allow(unsafe_code)]
mod platform;
#[cfg(any(windows, target_os = "linux"))]
pub use platform::{Console, Session};
#[cfg(any(windows, target_os = "linux"))]
#[allow(unsafe_code)]
pub mod adviser;

#[cfg(any(windows, target_os = "linux"))]
mod client;
#[cfg(any(windows, target_os = "linux"))]
mod harness;
#[cfg(any(windows, target_os = "linux"))]
pub mod local;
#[cfg(any(windows, target_os = "linux"))]
mod loopback;
#[cfg(any(windows, target_os = "linux"))]
mod probe;
#[cfg(any(windows, target_os = "linux"))]
pub mod quota;
#[cfg(any(windows, target_os = "linux"))]
pub use client::Terminal;
#[cfg(any(windows, target_os = "linux"))]
pub use harness::{Conversation, available, launch, launch_with_effort};
#[cfg(any(windows, target_os = "linux"))]
pub use local::verify_local;

/// Executable, full command, working folder and environment supplied by the
/// trusted daemon. Only the validated parser can create this value.
pub struct Config {
    exe: Vec<u16>,
    command: Vec<u16>,
    cwd: Vec<u16>,
    env: Vec<u16>,
    size: Size,
}

impl Drop for Config {
    fn drop(&mut self) {
        self.env.fill(0);
        self.command.fill(0);
    }
}

/// Dimensions in character cells. Zero-sized panes cannot start or resize.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Size(i16, i16);

fn invalid() -> Error {
    Error::new(ErrorKind::InvalidData, "invalid PTY packet")
}
fn fixed<const N: usize>(r: &mut impl Read) -> io::Result<[u8; N]> {
    let mut b = [0; N];
    r.read_exact(&mut b)?;
    Ok(b)
}
fn field(r: &mut impl Read, max: usize) -> io::Result<Vec<u8>> {
    let n = u32::from_le_bytes(fixed(r)?) as usize;
    if !(1..=max).contains(&n) {
        return Err(invalid());
    }
    let mut b = vec![0; n];
    r.read_exact(&mut b)?;
    Ok(b)
}

fn utf16(r: &mut impl Read, limit: usize) -> io::Result<Vec<u16>> {
    let mut bytes = field(r, limit)?;
    if !bytes.len().is_multiple_of(2) {
        return Err(invalid());
    }
    let units: Vec<_> = bytes
        .as_chunks::<2>()
        .0
        .iter()
        .copied()
        .map(u16::from_le_bytes)
        .collect();
    bytes.fill(0);
    if char::decode_utf16(units.iter().copied()).any(|c| c.is_err()) {
        return Err(invalid());
    }
    Ok(units)
}

fn path(v: &[u16]) -> bool {
    if cfg!(target_os = "linux") && v.starts_with(&[47]) {
        return !v.iter().any(|n| matches!(n, 0 | 10 | 13 | 34));
    }
    v.len() >= 3
        && char::from_u32(v[0] as u32).is_some_and(|c| c.is_ascii_alphabetic())
        && v[1] == b':' as u16
        && matches!(v[2], 47 | 92)
        && !v.iter().any(|n| matches!(n, 0 | 10 | 13 | 34))
}

fn dimensions(r: &mut impl Read) -> io::Result<Size> {
    let columns = i16::from_le_bytes(fixed(r)?);
    let rows = i16::from_le_bytes(fixed(r)?);
    if !(1..=500).contains(&columns) || !(1..=300).contains(&rows) {
        return Err(invalid());
    }
    Ok(Size(columns, rows))
}

impl Config {
    /// Read one bounded startup request without invoking the target. All fields
    /// use UTF-16LE. A malformed field is fatal to this private session.
    pub fn read(r: &mut impl Read) -> io::Result<Self> {
        let mut exe = utf16(r, 65534)?;
        let mut command = utf16(r, 65532)?;
        let mut cwd = utf16(r, 65534)?;
        let env = utf16(r, 1024 * 1024)?;
        let size = dimensions(r)?;
        let linux = cfg!(target_os = "linux") && exe.starts_with(&[47]);
        let valid_command = if linux {
            cwd.starts_with(&[47]) && command.first() == Some(&(b'[' as u16))
        } else {
            String::from_utf16_lossy(&exe)
                .to_ascii_lowercase()
                .ends_with(".exe")
                && command.first() == Some(&34)
                && command[1..].starts_with(&exe)
                && command.get(exe.len() + 1) == Some(&34)
        };
        if !path(&exe)
            || !path(&cwd)
            || !valid_command
            || command.contains(&0)
            || !env.ends_with(&[0, 0])
            || env[..env.len() - 1].windows(2).any(|pair| pair == [0, 0])
        {
            return Err(invalid());
        }
        exe.push(0);
        cwd.push(0);
        command.push(0);
        Ok(Self {
            exe,
            command,
            cwd,
            env,
            size,
        })
    }
}

/// Session commands. The launch acknowledgement is accepted exactly once.
#[derive(Debug, PartialEq, Eq)]
pub enum Command {
    Write(Vec<u8>),
    Resize(Size),
    Close,
    Start,
}

impl Command {
    /// Parse one frame. No allocation above 64 KiB is allowed.
    ///
    /// ```
    /// use dd_pty::Command;
    /// assert_eq!(Command::read(&mut &[3][..]).unwrap(), Command::Close);
    /// assert!(Command::read(&mut &[1, 1, 0, 1, 0][..]).is_err());
    /// ```
    pub fn read(r: &mut impl Read) -> io::Result<Self> {
        match fixed::<1>(r)?[0] {
            1 => Ok(Self::Write(field(r, 65536)?)),
            2 => Ok(Self::Resize(dimensions(r)?)),
            3 => Ok(Self::Close),
            4 => Ok(Self::Start),
            _ => Err(invalid()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn launch(env: &str) -> Vec<u8> {
        let mut packet = vec![];
        for item in [
            r"C:\한 글\cli.EXE",
            "\"C:\\한 글\\cli.EXE\" \"x\"",
            r"C:\work",
            env,
        ] {
            let bytes: Vec<_> = item.encode_utf16().flat_map(u16::to_le_bytes).collect();
            packet.extend((bytes.len() as u32).to_le_bytes());
            packet.extend(bytes);
        }
        packet.extend([100, 0, 24, 0]);
        packet
    }
    #[test]
    fn only_full_launch() {
        let data = launch("A=한글\0B=😀\0\0");
        for n in 0..data.len() {
            assert!(Config::read(&mut &data[..n]).is_err());
        }
        assert!(Config::read(&mut &data[..]).is_ok());
        assert!(Config::read(&mut &launch("\0\0")[..]).is_ok());
        assert!(Config::read(&mut &launch("A=B\0\0C=D\0\0")[..]).is_err());
        assert!(Config::read(&mut &launch("A=B\0")[..]).is_err());
        let mut bad = data;
        bad[4] = 0;
        bad[5] = 0xd8;
        assert!(Config::read(&mut &bad[..]).is_err());
    }
    #[test]
    fn packet_boundaries() {
        assert_eq!(Command::read(&mut &[4][..]).unwrap(), Command::Start);
        for bytes in [
            &[0][..],
            &[5],
            &[1, 0, 0, 0, 0],
            &[1, 255, 255, 255, 255],
            &[2, 0, 0, 1, 0],
            &[2, 1, 0, 45, 1],
            &[2, 245, 1, 1, 0],
        ] {
            assert!(Command::read(&mut &bytes[..]).is_err());
        }
        assert_eq!(
            Command::read(&mut &[2, 244, 1, 44, 1][..]).unwrap(),
            Command::Resize(Size(500, 300))
        );
        assert_eq!(
            Command::read(&mut &[1, 3, 0, 0, 0, 3, 2, 1][..]).unwrap(),
            Command::Write(vec![3, 2, 1])
        );
    }
}
