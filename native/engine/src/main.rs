#![forbid(unsafe_code)]
use dd_engine::Controller;
use dd_rules::{V, decode, encode};
use std::io::{self, Read, Write};
use std::sync::mpsc::{RecvTimeoutError, SyncSender, sync_channel};

fn input(tx: SyncSender<V>) -> Option<()> {
    let mut src = io::stdin().lock();
    let mut header = [0u8; 4];
    loop {
        src.read_exact(&mut header).ok()?;
        let n = u32::from_le_bytes(header) as usize;
        if !(1..=4_194_304).contains(&n) {
            return None;
        }
        let mut bytes = vec![0; n];
        src.read_exact(&mut bytes).ok()?;
        tx.send(decode(&bytes)?).ok()?;
    }
}
fn send(out: &mut impl Write, v: V) -> io::Result<()> {
    let data = encode(&v).ok_or(io::ErrorKind::InvalidData)?;
    out.write_all(&(data.len() as u32).to_le_bytes())?;
    out.write_all(&data)?;
    out.flush()
}
fn main() -> io::Result<()> {
    let (tx, rx) = sync_channel(16);
    std::thread::spawn(move || input(tx));
    let mut host = Controller::default();
    let mut out = io::stdout().lock();
    loop {
        let mut messages = Vec::new();
        let wait =
            host.poll(|id, why| messages.push(V::Arr(vec![0_i64.into(), id.into(), why.into()])));
        for event in messages {
            send(&mut out, event)?;
        }
        let packet = if let Some(delay) = wait {
            match rx.recv_timeout(delay) {
                Ok(v) => v,
                Err(RecvTimeoutError::Timeout) => continue,
                Err(_) => break,
            }
        } else if let Ok(v) = rx.recv() {
            v
        } else {
            break;
        };
        let Some([V::Str(op), args]) = packet.list() else {
            break;
        };
        let Some(n) = args.get("seq").and_then(V::num) else {
            break;
        };
        let response = match host.apply(op, args) {
            Ok(x) => V::Arr(vec![n.into(), true.into(), x]),
            Err(e) => V::Arr(vec![n.into(), false.into(), e.into()]),
        };
        send(&mut out, response)?;
    }
    Ok(())
}
