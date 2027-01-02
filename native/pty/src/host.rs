//! Single-use binary protocol. Standard input carries trusted configuration
//! followed by commands. Standard error carries status, never console data.
use dd_pty::{Command, Config, Console, Session};
use std::{
    fs::File,
    io::{self, Read, Write},
    sync::{
        Arc,
        atomic::{AtomicU8, AtomicUsize, Ordering::SeqCst},
        mpsc::{self, Receiver, SyncSender},
    },
    thread,
    time::Duration,
};

const FAILED: u8 = 41; // No child was created.
const LOST: u8 = 42; // Do not reuse the slot without a verified job drain.
const STOPPED: u8 = 43;
const IO_FAILED: u8 = 44; // Output or protocol error with confirmed job drain.
const CLOSING: u8 = 45;

#[derive(Default)]
struct State {
    reason: AtomicU8,
    bytes: AtomicUsize,
}
impl State {
    fn stop(&self, reason: u8) {
        let _ = self.reason.compare_exchange(0, reason, SeqCst, SeqCst);
    }
    fn active(&self) -> bool {
        self.reason.load(SeqCst) == 0
    }
}

fn weight(cmd: &Command) -> usize {
    match cmd {
        Command::Write(b) => b.len(),
        _ => 4,
    }
}

// EOF and cancellation stay observable even when the child never reads
// its input. Refuse excess input instead of blocking this control thread.
fn commands(state: Arc<State>, ack: SyncSender<()>, tx: SyncSender<Command>) {
    let mut reader = io::stdin().lock();
    let mut start = Some(ack);
    while state.active() {
        let result = Command::read(&mut reader);
        match result {
            Err(e) if e.kind() == io::ErrorKind::UnexpectedEof => return state.stop(STOPPED),
            Ok(Command::Close) => return state.stop(STOPPED),
            Ok(Command::Start) => {
                if !start.take().is_some_and(|send| send.send(()).is_ok()) {
                    return state.stop(IO_FAILED);
                }
            }
            Ok(cmd) if start.is_none() => {
                let count = weight(&cmd);
                if state.bytes.fetch_add(count, SeqCst) + count > 1024 * 1024
                    || tx.try_send(cmd).is_err()
                {
                    return state.stop(IO_FAILED);
                }
            }
            _ => return state.stop(IO_FAILED),
        }
    }
}
fn input(state: Arc<State>, rx: Receiver<Command>, mut pipe: File, console: Arc<Console>) {
    while let Ok(cmd) = rx.recv() {
        state.bytes.fetch_sub(weight(&cmd), SeqCst);
        if !state.active() {
            return;
        }
        let result = match cmd {
            Command::Write(data) => pipe.write_all(&data),
            Command::Resize(size) => console.resize(size),
            _ => return state.stop(IO_FAILED),
        };
        if result.is_err() {
            return state.stop(IO_FAILED);
        }
    }
}

fn drain(mut reader: File) -> io::Result<()> {
    let mut output = io::stdout().lock();
    let mut bytes = [0; 16384];
    loop {
        let n = match reader.read(&mut bytes) {
            #[cfg(target_os = "linux")]
            Err(e) if e.raw_os_error() == Some(libc::EIO) => return Ok(()),
            Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
            other => other?,
        };
        if n == 0 {
            return Ok(());
        }
        output.write_all(&bytes[..n])?;
        output.flush()?;
    }
}
fn status(bytes: &[u8]) -> io::Result<()> {
    let mut channel = io::stderr().lock();
    channel.write_all(bytes)?;
    channel.flush()
}

fn run_root(state: &Arc<State>, session: &mut Session, writer: File) -> io::Result<Option<u32>> {
    let pid = session.enrolled_pid()?;
    let mut header = *b"ACP1\0\0\0\0";
    header[4..].copy_from_slice(&pid.to_le_bytes());
    status(&header)?;
    let (ack, permit) = mpsc::sync_channel(1);
    let (tx, rx) = mpsc::sync_channel(4096);
    let receiver = state.clone();
    thread::spawn(move || commands(receiver, ack, tx));
    if permit.recv_timeout(Duration::from_secs(15)).is_err() {
        state.stop(IO_FAILED);
    }
    if !state.active() {
        return Ok(None);
    }
    session.resume()?;
    status(b"RUN!")?;
    let output = state.clone();
    let console = session.console();
    thread::spawn(move || input(output, rx, writer, console));
    while state.active() {
        if let Some(code) = session.poll()? {
            return Ok(Some(code));
        }
    }
    Ok(None)
}

fn host((mut session, writer, reader): (Session, File, File)) -> u8 {
    let state = Arc::new(State::default());
    let (done, drained) = mpsc::sync_channel(1);
    let reading = state.clone();
    thread::spawn(move || {
        let ok = drain(reader).is_ok();
        if !ok {
            reading.stop(IO_FAILED);
        }
        let _ = done.send(ok);
    });
    let result = run_root(&state, &mut session, writer);
    let reason = state.reason.swap(CLOSING, SeqCst);
    if session.finish().is_err() {
        return LOST;
    }
    if !matches!(drained.recv_timeout(Duration::from_secs(4)), Ok(true)) {
        return IO_FAILED;
    }
    match (reason, result) {
        (STOPPED, _) => STOPPED,
        (0, Ok(Some(code))) if status(&code.to_le_bytes()).is_ok() => 0,
        _ => IO_FAILED,
    }
}

pub fn run() -> u8 {
    let request = Config::read(&mut io::stdin().lock());
    request.and_then(Session::open).map_or(FAILED, host)
}
