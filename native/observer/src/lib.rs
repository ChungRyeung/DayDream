//! Local reducer for v1 studio output. No transport, input, lease or action capability.
//! A snapshot starts replay at block zero. Each page is a decoded byte slice, not text.
//! See daemon/{workflow-tty,studio}.ts and web/studio.js (terminalReader).
#![forbid(unsafe_code)]

pub mod stream;

use dd_terminal::Terminal;
use std::num::NonZeroU64;

pub const PANES: usize = 8;
pub const BATCH: usize = 4;
const PAGE_BYTES: usize = 128 * 1024;
const PAGE_BLOCKS: u64 = 256;
const BLOCK_BYTES: u64 = 32 * 1024;

macro_rules! ids {
    ($($id:ident),+) => {$(
        #[derive(Clone, Debug, Eq, PartialEq, Hash)]
        pub struct $id(pub String);
    )+};
}
ids!(RunId, NodeId, RoleId, AttemptId, CallId, SessionId);

/// Trusted local mapping. Node is the canvas ID; role is the v1 workflow role ID.
/// Never infer either from a provider name, displayed title, or pane position.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Binding {
    pub run: RunId,
    pub node: NodeId,
    pub role: RoleId,
    pub attempt: AttemptId,
    pub call: CallId,
    pub session: SessionId,
    /// Local reader epoch, not the server lease or approval generation.
    pub epoch: NonZeroU64,
}

/// Correlation record created before a read. Only session and after go on the wire.
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Read {
    target: Binding,
    after: u64,
    serial: u64,
}

impl Read {
    pub fn target(&self) -> &Binding {
        &self.target
    }
    pub fn after(&self) -> u64 {
        self.after
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum State {
    Starting,
    Running,
    Exited,
    Failed,
}

/// Adapter must decode the v1 base64 data without splitting or converting to UTF-8.
pub struct Frame<'a> {
    pub role: &'a RoleId,
    pub call: &'a CallId,
    pub cursor: u64,
    pub state: State,
    pub data: &'a [u8],
    pub more: bool,
    pub skipped: bool,
}

pub enum Reply<'a> {
    Frame(Frame<'a>),
    Expired,
}

#[derive(Debug, Eq, PartialEq)]
pub enum ResultKind {
    /// Old epoch, cancelled read or already consumed page.
    Ignored,
    Expired,
    /// The replay threshold was crossed by this page after synchronous VT parsing.
    Parsed {
        replay_finished: bool,
    },
}

#[derive(Debug, Eq, PartialEq)]
pub enum Error {
    UnknownPane,
    DuplicateSession,
    StaleSnapshot,
    MismatchedReply,
    InvalidPage,
}

pub struct Pane {
    target: Binding,
    terminal: Terminal,
    cursor: u64,
    replay_through: Option<u64>,
    state: State,
    expired: bool,
    interrupted: bool,
    truncated: bool,
    drain: bool,
    pending: Option<u64>,
}

impl Pane {
    pub fn target(&self) -> &Binding {
        &self.target
    }
    pub fn terminal(&self) -> &Terminal {
        &self.terminal
    }
    pub fn cursor(&self) -> u64 {
        self.cursor
    }
    pub fn state(&self) -> State {
        self.state
    }
    pub fn expired(&self) -> bool {
        self.expired
    }
    pub fn interrupted(&self) -> bool {
        self.interrupted
    }
    /// Sticky until a new snapshot. Finishing replay cannot restore missing bytes.
    pub fn truncated(&self) -> bool {
        self.truncated
    }
    pub fn replaying(&self) -> bool {
        self.replay_through.is_some()
    }
    pub fn needs_read(&self) -> bool {
        !self.expired && (matches!(self.state, State::Starting | State::Running) || self.drain)
    }

    fn append(&mut self, f: Frame<'_>) -> Result<ResultKind, Error> {
        if self.target.call != *f.call || self.target.role != *f.role {
            return Err(Error::MismatchedReply);
        }
        // v1 cursors count blocks, not bytes. The first retained block is
        // unknown after a gap, so a skipped page may advance more than 256.
        let Some(blocks) = f.cursor.checked_sub(self.cursor) else {
            return Err(Error::InvalidPage);
        };
        let bytes = f.data.len() as u64;
        if f.data.len() > PAGE_BYTES
            || (blocks == 0) != f.data.is_empty()
            || (blocks == 0 && (f.more || f.skipped))
            || (f.skipped && blocks < 2)
            || (!f.skipped && (blocks > PAGE_BLOCKS || bytes < blocks))
            || bytes > (blocks - u64::from(f.skipped)).min(PAGE_BLOCKS) * BLOCK_BYTES
        {
            return Err(Error::InvalidPage);
        }

        if f.skipped {
            self.truncated = true;
            self.terminal.reset();
        }
        self.terminal.feed(f.data);
        self.cursor = f.cursor;
        self.state = f.state;
        // The old reader drains through one empty read after exit.
        self.drain = !f.data.is_empty();
        if !f.more {
            self.interrupted = false;
        }
        let replay_finished = self.replay_through.is_some_and(|end| self.cursor >= end);
        if replay_finished {
            self.replay_through = None;
        }
        Ok(ResultKind::Parsed { replay_finished })
    }
}

#[derive(Default)]
pub struct Observer {
    panes: [Option<Pane>; PANES],
    next: usize,
    serial: u64,
}

impl Observer {
    pub fn pane(&self, index: usize) -> Option<&Pane> {
        self.panes.get(index)?.as_ref()
    }

    /// Install a newer binding and replay from zero to the snapshot watermark.
    /// An adapter increments the local epoch on every pane reassignment.
    pub fn snapshot(
        &mut self,
        index: usize,
        target: Binding,
        cols: u16,
        rows: u16,
        through: u64,
    ) -> Result<(), Error> {
        if index >= PANES {
            return Err(Error::UnknownPane);
        }
        if self
            .pane(index)
            .is_some_and(|p| target.epoch <= p.target.epoch)
        {
            return Err(Error::StaleSnapshot);
        }
        if self.panes.iter().enumerate().any(|(i, p)| {
            i != index
                && p.as_ref()
                    .is_some_and(|p| p.target.session == target.session)
        }) {
            return Err(Error::DuplicateSession);
        }
        self.panes[index] = Some(Pane {
            target,
            terminal: Terminal::new(cols, rows),
            cursor: 0,
            replay_through: (through != 0).then_some(through),
            state: State::Starting,
            expired: false,
            interrupted: false,
            truncated: false,
            drain: false,
            pending: None,
        });
        Ok(())
    }

    /// Local detach. A late notification cannot remove a newer binding.
    pub fn forget(&mut self, target: &Binding) {
        if let Some(slot) = self
            .panes
            .iter_mut()
            .find(|p| p.as_ref().is_some_and(|p| p.target == *target))
        {
            *slot = None;
        }
    }

    /// Rotate fairly through up to eight panes. A transport may keep two
    /// batches in flight; no pane receives another request while waiting.
    pub fn next_batch(&mut self) -> Vec<Read> {
        let mut batch = Vec::with_capacity(BATCH);
        for _ in 0..PANES {
            let i = self.next;
            self.next = (i + 1) % PANES;
            let Some(p) = &mut self.panes[i] else {
                continue;
            };
            if p.pending.is_some() || !p.needs_read() {
                continue;
            }
            self.serial = self.serial.wrapping_add(1);
            p.pending = Some(self.serial);
            batch.push(Read {
                target: p.target.clone(),
                after: p.cursor,
                serial: self.serial,
            });
            if batch.len() == BATCH {
                break;
            }
        }
        batch
    }

    fn take(&mut self, read: &Read) -> Option<&mut Pane> {
        let pane = self.panes.iter_mut().flatten().find(|p| {
            p.pending == Some(read.serial) && p.target == read.target && p.cursor == read.after
        })?;
        pane.pending = None;
        Some(pane)
    }

    /// Invalidate the previous request without losing the acknowledged cursor.
    pub fn interrupt(&mut self, read: &Read) {
        if let Some(pane) = self.take(read) {
            pane.interrupted = true;
        }
    }

    /// Match the echoed v1 id and after to the original read before consuming it.
    pub fn receive(
        &mut self,
        read: &Read,
        session: &SessionId,
        after: u64,
        reply: Reply<'_>,
    ) -> Result<ResultKind, Error> {
        let Some(pane) = self.take(read) else {
            return Ok(ResultKind::Ignored);
        };
        let result = if session != &read.target.session || after != read.after {
            Err(Error::MismatchedReply)
        } else {
            match reply {
                Reply::Expired => {
                    pane.expired = true;
                    pane.state = State::Failed;
                    pane.interrupted = false;
                    Ok(ResultKind::Expired)
                }
                Reply::Frame(frame) => pane.append(frame),
            }
        };
        if result.is_err() {
            pane.interrupted = true;
        }
        result
    }
}
