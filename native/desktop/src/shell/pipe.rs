//! A single bounded channel from the daemon's inherited stdin to this HWND.
//! Wakeups carry no pointers. An EOF or protocol error clears the window.
use super::*;
use dd_observer::stream::{Change, HELLO, MAX_PACKET, READY, decode};
use std::io::{self, BufRead, Write};
use std::sync::mpsc::{Receiver, sync_channel};
thread_local! {
    static LOCAL:RefCell<Option<std::sync::mpsc::SyncSender<String>>>=const{RefCell::new(None)};
}
use windows::Win32::Foundation::E_FAIL;

pub(super) const DATA: u32 = WM_APP + 47;
pub(super) struct Channel {
    rx: Receiver<Option<String>>,
    ready: bool,
    diagnostic: bool,
    pub(super) failed: bool,
}

pub(super) fn emit(line: &str) -> bool {
    if let Some(ok) = LOCAL.with(|tx| {
        tx.borrow()
            .as_ref()
            .map(|tx| tx.try_send(line.into()).is_ok())
    }) {
        return ok;
    }
    let mut out = io::stdout().lock();
    writeln!(out, "{line}").and_then(|_| out.flush()).is_ok()
}
pub(super) fn pick(index: usize) -> bool {
    emit(&format!("PICK\t{index}"))
}

fn packet(input: &mut impl BufRead) -> Option<String> {
    let mut line = Vec::new();
    let bounded = std::io::Read::take(input, MAX_PACKET as u64 + 1);
    let mut reader = bounded;
    reader.read_until(b'\n', &mut line).ok()?;
    if line.pop() != Some(b'\n') {
        return None;
    }
    String::from_utf8(line).ok()
}

pub(super) fn connect(hwnd: HWND, diagnostic: bool) -> Result<Channel> {
    let (tx, rx) = sync_channel(4);
    let handle = hwnd.0 as usize;
    if crate::standalone::active() {
        let (front, back) = sync_channel(if crate::standalone::native_core() {
            128
        } else {
            8
        });
        LOCAL.with(|slot| slot.replace(Some(front)));
        std::thread::Builder::new()
            .name("local-workbench".into())
            .spawn(move || {
                let deliver = |value| {
                    // SAFETY: the reader posts an integer wake only while this
                    // parent HWND is consuming the corresponding local queue.
                    tx.send(value).is_ok()
                        && unsafe {
                            PostMessageW(Some(HWND(handle as _)), DATA, WPARAM(0), LPARAM(0))
                        }
                        .is_ok()
                };
                crate::standalone::run(back, &|s| deliver(Some(s)));
                deliver(None);
            })
            .map_err(|_| Error::new(E_FAIL, "Local workbench unavailable"))?;
        return Ok(Channel {
            rx,
            ready: false,
            diagnostic: false,
            failed: false,
        });
    }
    std::thread::Builder::new()
        .name("native-reader".into())
        .spawn(move || {
            let mut input = io::stdin().lock();
            loop {
                let msg = packet(&mut input);
                let done = msg.is_none();
                if tx.send(msg).is_err() {
                    break;
                }
                // SAFETY: an integer message only wakes our own message loop.
                // The window owner drops the receiver before the process exits.
                if unsafe { PostMessageW(Some(HWND(handle as _)), DATA, WPARAM(0), LPARAM(0)) }
                    .is_err()
                    || done
                {
                    break;
                }
            }
        })
        .map_err(|_| Error::new(E_FAIL, "Reader unavailable"))?;
    Ok(Channel {
        rx,
        ready: false,
        diagnostic,
        failed: false,
    })
}

impl Window {
    pub(super) fn stream_message(&mut self, hwnd: HWND) {
        let Some(pipe) = self.pipe.as_mut() else {
            return;
        };
        let Ok(message) = pipe.rx.try_recv() else {
            return;
        };
        let mut end = false;
        let previous = self.view.outline_index();
        let ok = match message {
            None => {
                end = true;
                pipe.ready
            }
            Some(line) if !pipe.ready => {
                pipe.ready = if self.desk.is_some() {
                    line == "H\t3" && emit("READY\t3")
                } else {
                    line == HELLO && emit(READY)
                };
                pipe.ready
            }
            Some(line)
                if self.desk.is_some()
                    && (line.starts_with("RESET\t")
                        || line.starts_with("LAYOUT\t")
                        || line.starts_with("VIS\t")
                        || line.starts_with("FORM\t")
                        || line.starts_with("STATE\t")
                        || line.starts_with("ACK\t")) =>
            {
                self.desk_message(hwnd, &line).is_some()
            }
            Some(line)
                if pipe.diagnostic
                    && (line.starts_with("Q\t")
                        || line.starts_with("K\t")
                        || line.starts_with("N\t")) =>
            {
                self.diagnostic(hwnd, &line).is_some()
            }
            Some(line) => match self.view.ingest(&line) {
                Ok(change) => {
                    if change != Change::Ignored {
                        // Never steal keyboard focus or feed received selections back.
                        if matches!(change, Change::Graph | Change::Sessions | Change::Select(_)) {
                            self.outline.refresh(
                                &self.view,
                                previous,
                                !matches!(change, Change::Select(_)),
                            );
                        }
                        self.redraw(hwnd);
                    }
                    true
                }
                Err(_) => false,
            },
        };
        if !ok || end {
            self.end_stream(hwnd, !ok)
        }
    }
    pub(super) fn end_stream(&mut self, hwnd: HWND, failed: bool) {
        if let Some(pipe) = self.pipe.as_mut() {
            pipe.failed |= failed;
        }
        self.view.live = None;
        // SAFETY: this window owns its close sequence. Do not dispatch
        // additional paint requests against the cleared view.
        self.view.observe();
        unsafe {
            let _ = PostMessageW(Some(hwnd), WM_CLOSE, WPARAM(0), LPARAM(0));
        }
    }

    /// The explicit hidden test mode checks actual drawn data and sends
    /// hit-tested picks. The regular observer rejects all these commands.
    fn diagnostic(&mut self, hwnd: HWND, line: &str) -> Option<()> {
        let l = self.view.live.as_ref()?;
        let fields: Vec<_> = line.split('\t').take(5).collect();
        match fields.as_slice() {
            ["Q", idx, n, hex] => {
                let count = n.parse::<usize>().ok()?;
                let selected = idx.parse::<usize>().ok()?;
                let marker = String::from_utf8(decode(hex, 128).ok()?).ok()?;
                if selected != self.view.selected
                    || count != l.mirror.slots().count()
                    || marker.is_empty()
                {
                    return None;
                }
                for slot in l.mirror.slots() {
                    let pane = l.mirror.pane(slot)?;
                    if pane.truncated()
                        || pane.replaying()
                        || !pane.terminal().lines().join("\n").contains(&marker)
                    {
                        return None;
                    }
                }
                self.render(hwnd).ok()?;
                emit(&format!("CHECK\t{count}\t{selected}")).then_some(())
            }
            [kind @ ("K" | "N"), i] => {
                let i = i.parse::<usize>().ok()?;
                let (b, expected) = if *kind == "K" {
                    (
                        self.view.live_panes().into_iter().find(|(s, _)| *s == i)?.1,
                        Action::Pane(i),
                    )
                } else {
                    (
                        *l.nodes(self.view.live_graph().inset(10.)).get(i)?,
                        Action::Node(i),
                    )
                };
                let a = self.view.hit(b.x + b.w * 0.5, b.y + b.h * 0.5)?;
                if a != expected {
                    return None;
                }
                self.action(hwnd, a);
                self.render(hwnd).ok()
            }
            _ => None,
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_framing() {
        assert_eq!(packet(&mut &b"H\t2\n"[..]).as_deref(), Some(HELLO));
        assert!(packet(&mut &b"bad"[..]).is_none());
        assert!(packet(&mut &b"\xff\n"[..]).is_none());
        assert!(packet(&mut vec![0; MAX_PACKET + 1].as_slice()).is_none());
    }
}
