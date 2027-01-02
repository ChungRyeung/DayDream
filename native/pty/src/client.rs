//! Rust client for a single private PTY job. A separate channel carries
//! registration and exit evidence. Provider output cannot forge either.
#![forbid(unsafe_code)]
use crate::harness::{Launch, pin};
use std::{
    io::{Read, Write},
    path::Path,
    process::{Child, ChildStdin, Command, Stdio},
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, Receiver, TryRecvError},
    },
    thread,
    time::{Duration, Instant},
};

static LOST: AtomicBool = AtomicBool::new(false);
const GONE: &str = "PTY_CLOSED";
const ERROR: &str = "PTY_PROTOCOL";

pub(crate) fn healthy() -> Result<(), String> {
    if LOST.load(Ordering::Acquire) {
        return Err("PTY_LOST".into());
    }
    Ok(())
}
pub(crate) fn quarantine() -> String {
    LOST.store(true, Ordering::Release);
    "PTY_LOST".to_owned()
}
pub(crate) fn command(exe: &Path) -> Result<Command, String> {
    #[cfg(windows)]
    {
        use std::{env, os::windows::process::CommandExt};
        let root = env::var_os("SystemRoot").ok_or("UNSUPPORTED_HOST")?;
        let system = Path::new(&root).join("System32");
        let mut cmd = Command::new(exe);
        cmd.creation_flags(0x08000000)
            .current_dir(&system)
            .env_clear()
            .env("SystemRoot", &root)
            .env("WINDIR", &root)
            .env("PATH", &system)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        Ok(cmd)
    }
    #[cfg(target_os = "linux")]
    {
        let mut cmd = Command::new(exe);
        cmd.current_dir("/")
            .env_clear()
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        Ok(cmd)
    }
}

enum Update {
    Output(Vec<u8>),
    End,
    Started(u32),
    Ready,
    Status(Vec<u8>),
    Bad,
}

fn receive(child: &mut Child) -> Receiver<Update> {
    // At most 1 MiB can be in transit. Backpressure pauses the console rather
    // than silently dropping bytes or accumulating an unbounded transcript.
    let (out, rx) = mpsc::sync_channel(64);
    let status = out.clone();
    let mut console = child.stdout.take().unwrap();
    let mut control = child.stderr.take().unwrap();
    thread::spawn(move || {
        let mut buf = [0; 16384];
        loop {
            match console.read(&mut buf) {
                Ok(0) => {
                    let _ = out.send(Update::End);
                    break;
                }
                Ok(n) => {
                    if out.send(Update::Output(buf[..n].to_vec())).is_err() {
                        break;
                    }
                }
                Err(_) => {
                    let _ = out.send(Update::Bad);
                    break;
                }
            }
        }
    });
    thread::spawn(move || {
        let mut ack = [0; 8];
        let mut ready = [0; 4];
        let mut code = Vec::new();
        if control.read_exact(&mut ack).is_err() || &ack[..4] != b"ACP1" {
            let _ = status.send(Update::Bad);
            return;
        }
        let pid = u32::from_le_bytes(ack[4..].try_into().unwrap());
        if status.send(Update::Started(pid)).is_err() {
            return;
        }
        if control.read_exact(&mut ready).is_err() || ready != *b"RUN!" {
            let _ = status.send(Update::Bad);
            return;
        }
        if status.send(Update::Ready).is_err() {
            return;
        }
        if control.take(5).read_to_end(&mut code).is_err() || code.len() > 4 {
            let _ = status.send(Update::Bad);
            return;
        }
        let _ = status.send(Update::Status(code));
    });
    rx
}

/// One real, job-enrolled interactive terminal. Output is consumed once per
/// poll. Only the resource owner can write, resize or stop it.
pub struct Terminal {
    child: Child,
    stdin: Option<ChildStdin>,
    pid: u32,
    rx: Receiver<Update>,
    bytes: Vec<u8>,
    eof: bool,
    code: Option<Vec<u8>>,
    finished: Option<i32>,
    failed: Option<String>,
}

impl Terminal {
    pub(crate) fn open(
        helper: &Path,
        spec: &Launch,
        guard: impl FnOnce() -> Result<(), String>,
    ) -> Result<Self, String> {
        healthy()?;
        let _helper = pin(helper)?;
        let _target = pin(&spec.exe)?;
        let mut config = spec.packet(None)?;
        let mut child = command(helper)?.spawn().map_err(|_| "PTY_START_FAILED")?;
        let mut stdin = child.stdin.take().unwrap();
        let rx = receive(&mut child);
        let sent = stdin.write_all(&config);
        config.fill(0);
        let mut t = Self {
            child,
            stdin: Some(stdin),
            pid: 0,
            rx,
            bytes: vec![],
            eof: false,
            code: None,
            finished: None,
            failed: None,
        };
        sent.map_err(|_| "PTY_START_FAILED")?;
        let deadline = Instant::now() + Duration::from_secs(15);
        let mut check = Some(guard);
        loop {
            let msg =
                t.rx.recv_timeout(deadline.saturating_duration_since(Instant::now()))
                    .map_err(|_| "PTY_START_TIMEOUT")?;
            match msg {
                Update::Started(pid) if pid > 0 && t.pid == 0 => {
                    t.pid = pid;
                    // Reconfirm isolation and provider ownership while the
                    // helper still holds the target thread suspended.
                    check.take().ok_or(ERROR)?()?;
                    t.write(&[4])?;
                }
                Update::Ready if t.pid != 0 => return Ok(t),
                Update::Output(b) if t.bytes.len() + b.len() <= 1024 * 1024 => t.bytes.extend(b),
                Update::End => t.eof = true,
                _ => return Err("PTY_START_FAILED".into()),
            }
        }
    }
    /// Process identifier enrolled in this helper's kill-on-close job.
    pub fn pid(&self) -> u32 {
        self.pid
    }
    fn write(&mut self, data: &[u8]) -> Result<(), String> {
        if self.finished.is_some() || self.failed.is_some() || self.code.is_some() {
            return Err(GONE.into());
        }
        self.stdin
            .as_mut()
            .ok_or(GONE)?
            .write_all(data)
            .map_err(|_| GONE.into())
    }
    /// One PC input frame. No Enter, clipboard or approval is inserted.
    pub fn input(&mut self, text: &str) -> Result<(), String> {
        if !(1..=65536).contains(&text.len()) {
            return Err("PTY_INVALID_INPUT".into());
        }
        let mut frame = Vec::with_capacity(text.len() + 5);
        frame.push(1);
        frame.extend((text.len() as u32).to_le_bytes());
        frame.extend(text.as_bytes());
        let result = self.write(&frame);
        frame.fill(0);
        result
    }
    /// Resize the underlying pseudoconsole in character cells.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<(), String> {
        if !(1..=500).contains(&cols) || !(1..=300).contains(&rows) {
            return Err("PTY_INVALID_SIZE".into());
        }
        let [a, b] = cols.to_le_bytes();
        let [c, d] = rows.to_le_bytes();
        self.write(&[2, a, b, c, d])
    }
    /// Non-blocking. The exit code is only exposed after all console data
    /// has drained and the private helper reported the job was empty.
    pub fn poll(&mut self) -> Result<(String, Option<i32>), String> {
        if let Some(e) = &self.failed {
            return Err(e.clone());
        }
        if self.finished.is_none() {
            for _ in 0..64 {
                if self.bytes.len() >= 256 * 1024 {
                    break;
                }
                match self.rx.try_recv() {
                    Ok(Update::Output(b)) => self.bytes.extend(b),
                    Ok(Update::End) => self.eof = true,
                    Ok(Update::Status(c)) => self.code = Some(c),
                    Ok(_) => {
                        self.cancel();
                        return Err(ERROR.into());
                    }
                    Err(TryRecvError::Empty) => break,
                    Err(TryRecvError::Disconnected) => {
                        let exit = self.child.try_wait().map_err(|_| quarantine())?;
                        if let Some(exit) = exit {
                            self.stdin.take();
                            self.finished = match (exit.code(), self.code.as_deref()) {
                                (Some(0), Some([a, b, c, d])) if self.eof => {
                                    Some(i32::from_le_bytes([*a, *b, *c, *d]))
                                }
                                (Some(43), _) => Some(130),
                                (Some(41 | 44), _) => {
                                    self.failed = Some(ERROR.into());
                                    return Err(ERROR.into());
                                }
                                _ => {
                                    self.failed = Some(quarantine());
                                    return Err(quarantine());
                                }
                            }
                        }
                        break;
                    }
                }
            }
        }
        Ok((
            take_text(&mut self.bytes, self.eof || self.finished.is_some()),
            self.finished,
        ))
    }
    /// Stop the session and its descendants. Never grant another slot when
    /// the helper fails to provide the private job-drain receipt.
    pub fn cancel(&mut self) {
        if self.finished.is_some() || self.failed.is_some() {
            return;
        }
        if let Some(mut pipe) = self.stdin.take() {
            let _ = pipe.write_all(&[3]);
        }
        let deadline = Instant::now() + Duration::from_secs(8);
        loop {
            for _ in 0..64 {
                if self.rx.try_recv().is_err() {
                    break;
                }
            }
            match self.child.try_wait() {
                Ok(Some(exit)) if matches!(exit.code(), Some(0 | 41 | 43 | 44)) => {
                    self.finished = Some(130);
                    return;
                }
                Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(5)),
                _ => {
                    let _ = self.child.kill();
                    let _ = self.child.wait();
                    self.failed = Some(quarantine());
                    return;
                }
            }
        }
    }
}
impl Drop for Terminal {
    fn drop(&mut self) {
        self.cancel();
        self.bytes.fill(0)
    }
}

fn take_text(bytes: &mut Vec<u8>, end: bool) -> String {
    let mut result = String::new();
    let mut index = 0;
    loop {
        let tail = &bytes[index..];
        match std::str::from_utf8(tail) {
            Ok(s) => {
                result.push_str(s);
                bytes.clear();
                return result;
            }
            Err(e) => {
                let n = e.valid_up_to();
                result.push_str(std::str::from_utf8(&tail[..n]).unwrap());
                index += n;
                if let Some(len) = e.error_len() {
                    result.push('\u{fffd}');
                    index += len;
                } else if end {
                    result.push('\u{fffd}');
                    bytes.clear();
                    return result;
                } else {
                    bytes.drain(..index);
                    return result;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn split_utf8_keeps_ansi_and_combining_input() {
        let s = "\x1b[31m한글🙂\x1b[0m";
        for cut in 0..=s.len() {
            let mut b = s.as_bytes()[..cut].to_vec();
            let first = take_text(&mut b, false);
            b.extend(&s.as_bytes()[cut..]);
            assert_eq!(first + &take_text(&mut b, true), s);
        }
        let mut b = vec![255, b'x', 240];
        assert_eq!(take_text(&mut b, false), "�x");
        assert_eq!(take_text(&mut b, true), "�");
    }
}
