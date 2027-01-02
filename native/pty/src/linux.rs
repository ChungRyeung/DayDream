//! The PTY master feeds only the terminal channel. Startup and exit evidence
//! travel separately between this dedicated helper and the native host.
use crate::{Config, Size};
use dd_job::linux::Child;
use std::{
    fs::{self, File},
    io,
    os::fd::{AsRawFd, FromRawFd},
    ptr,
    sync::Arc,
};

pub(crate) fn physical_bytes() -> Option<u64> {
    let mem = fs::read_to_string("/proc/meminfo").ok()?;
    let host = mem
        .lines()
        .find_map(|l| l.strip_prefix("MemTotal:"))?
        .split_whitespace()
        .next()?
        .parse::<u64>()
        .ok()?
        .checked_mul(1024)?;
    let limit = fs::read_to_string("/sys/fs/cgroup/memory.max")
        .ok()
        .and_then(|m| m.trim().parse::<u64>().ok())
        .unwrap_or(host);
    Some(limit.min(host))
}

fn dimensions(Size(cols, rows): Size) -> libc::winsize {
    libc::winsize {
        ws_row: rows as u16,
        ws_col: cols as u16,
        ws_xpixel: 0,
        ws_ypixel: 0,
    }
}

pub struct Console(File);
impl Console {
    pub fn resize(&self, size: Size) -> io::Result<()> {
        let value = dimensions(size);
        // SAFETY: we retain the PTY master and pass a valid winsize structure.
        if unsafe { libc::ioctl(self.0.as_raw_fd(), libc::TIOCSWINSZ, &value) } < 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(())
    }
}
pub struct Session {
    process: Child,
    console: Arc<Console>,
}
impl Session {
    /// Entry point for the dedicated daydream-pty binary only.
    pub fn open(config: Config) -> io::Result<(Self, File, File)> {
        let (mut m, mut s) = (-1, -1);
        let size = dimensions(config.size);
        // SAFETY: on success openpty has initialized both distinct descriptors.
        // Do not request the optional unbounded name output.
        let (master, slave) = unsafe {
            if libc::openpty(&mut m, &mut s, ptr::null_mut(), ptr::null(), &size) != 0 {
                return Err(io::Error::last_os_error());
            }
            (File::from_raw_fd(m), File::from_raw_fd(s))
        };
        for fd in [m, s] {
            // SAFETY: owned descriptors stay live through this scope. The new
            // client may inherit only the three standard PTY slave duplicates.
            if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } < 0 {
                return Err(io::Error::last_os_error());
            }
        }
        let input = master.try_clone()?;
        let output = master.try_clone()?;
        // SAFETY: neither the controller nor any monitor thread is started
        // until this single-session helper returns from open().
        let process = unsafe {
            Child::tty(
                &config.exe,
                &config.command,
                &config.cwd,
                &config.env,
                &slave,
            )
        }?;
        Ok((
            Self {
                process,
                console: Arc::new(Console(master)),
            },
            input,
            output,
        ))
    }
    pub fn console(&self) -> Arc<Console> {
        self.console.clone()
    }
    pub fn enrolled_pid(&self) -> io::Result<u32> {
        self.process
            .registered()
            .then_some(self.process.pid)
            .ok_or(io::ErrorKind::NotConnected.into())
    }
    pub fn resume(&mut self) -> io::Result<()> {
        self.process
            .resume()
            .then_some(())
            .ok_or(io::ErrorKind::NotConnected.into())
    }
    pub fn poll(&self) -> io::Result<Option<u32>> {
        self.process.poll(15)
    }
    pub fn finish(self) -> io::Result<()> {
        self.process
            .stop_and_confirm()
            .then_some(())
            .ok_or(io::ErrorKind::Other.into())
    }
}
