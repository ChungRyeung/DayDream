//! One-shot protocol with explicit authorization and a monotonic deadline.
#![forbid(unsafe_code)]
#[cfg(target_os = "linux")]
use crate::linux::Child;
use crate::protocol::decode;
#[cfg(windows)]
use crate::windows_host::Child;
use std::fs::File;
use std::io::{self, Read, Write};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, TryRecvError};
use std::thread;
use std::time::{Duration, Instant};

const FAILED: u8 = 41;
const UNKNOWN: u8 = 42;
const STOPPED: u8 = 43;
const INCOMPLETE: u8 = 44;
const TIMEOUT: u8 = 45;

fn control(frames: Option<mpsc::Sender<Vec<u8>>>) -> Receiver<bool> {
    let (tx, rx) = mpsc::channel();
    thread::spawn(move || {
        let mut reader = io::stdin().lock();
        let mut command = [0u8];
        if reader.read_exact(&mut command).is_err() || command != [1] {
            return;
        }
        if tx.send(true).is_ok() {
            // Any further input, a lost daemon or explicit EOF cancels work.
            if let Some(tx) = frames {
                crate::protocol::frames(&mut reader, tx);
            } else {
                let _ = reader.read_exact(&mut command);
            }
            let _ = tx.send(false);
        }
    });
    rx
}
fn status(tag: &[u8; 4], value: u32) -> io::Result<()> {
    let mut stdout = io::stdout().lock();
    stdout.write_all(tag)?;
    stdout.write_all(&value.to_le_bytes())?;
    stdout.flush()
}
fn supervise(
    child: &Child,
    deadline: Instant,
    mut pipe: File,
    data: Vec<u8>,
    duplex: bool,
    written: mpsc::Sender<bool>,
) -> Result<u32, u8> {
    if !child.registered() {
        return Err(UNKNOWN);
    }
    let (tx, input) = mpsc::channel();
    let rx = control(duplex.then_some(tx));
    status(b"DDRG", child.pid).map_err(|_| STOPPED)?;
    match rx.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(true) => {}
        Err(RecvTimeoutError::Timeout) => return Err(TIMEOUT),
        _ => return Err(STOPPED),
    }
    let check = || {
        if !matches!(rx.try_recv(), Err(TryRecvError::Empty)) {
            return Err(STOPPED);
        }
        let remaining = deadline.saturating_duration_since(Instant::now());
        if remaining.is_zero() {
            return Err(TIMEOUT);
        }
        Ok(remaining.as_millis().clamp(1, 25) as u32)
    };
    check()?;
    if !child.resume() {
        return Err(UNKNOWN);
    }
    thread::spawn(move || {
        let result = if duplex {
            input
                .into_iter()
                .all(|frame| pipe.write_all(&frame).is_ok())
        } else {
            pipe.write_all(&data).is_ok()
        };
        drop(pipe);
        let _ = written.send(result);
    });
    loop {
        if let Some(code) = child.poll(check()?).map_err(|_| UNKNOWN)? {
            return Ok(code);
        }
    }
}
pub fn run() -> u8 {
    let Ok(mut request) = decode(&mut io::stdin().lock()) else {
        return FAILED;
    };
    let deadline = Instant::now() + request.timeout;
    let Some((child, write)) = Child::suspended(&mut request) else {
        return FAILED;
    };
    let (tx, rx) = mpsc::channel();
    let result = supervise(&child, deadline, write, request.input, request.duplex, tx);
    // Process exit alone is insufficient. Reap even on refusal and on success.
    if !child.stop_and_confirm() {
        return UNKNOWN;
    }
    match result {
        Err(reason) => reason,
        // The server owns its entire stdout. Do not append binary data to
        // JSON-RPC or leak the exit receipt into the last provider message.
        Ok(code) if request.duplex => {
            if code == 0 {
                0
            } else {
                46
            }
        }
        Ok(0) if !matches!(rx.recv_timeout(Duration::from_secs(1)), Ok(true)) => INCOMPLETE,
        Ok(code) => {
            if status(b"ACJW", code).is_ok() {
                0
            } else {
                UNKNOWN
            }
        }
    }
}
