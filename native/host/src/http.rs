//! Bounded HTTP/1.1 loopback transport. Each accepted socket carries one
//! length-delimited message. No proxying, keep-alive, retries or upgrades.
use crate::Result;
use std::{
    collections::HashMap,
    io::{Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};
const INVALID: &str = "BAD_HTTP";
pub struct Request {
    pub method: String,
    pub target: String,
    pub headers: HashMap<String, String>,
    pub body: Vec<u8>,
}
pub struct Response {
    pub status: u16,
    pub content_type: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
impl Response {
    pub fn plain(status: u16, text: &str) -> Self {
        Self {
            status,
            content_type: "text/plain; charset=utf-8".into(),
            headers: vec![],
            body: text.as_bytes().to_vec(),
        }
    }
    pub fn json(body: Vec<u8>) -> Self {
        Self {
            status: 200,
            body,
            headers: vec![],
            content_type: "application/json".into(),
        }
    }
    fn send(self, mut stream: TcpStream) {
        let mut head = format!(
            "HTTP/1.1 {} {}\r\nContent-Type: {}\r\nCache-Control: no-store\r\nX-Content-Type-Options: nosniff\r\nConnection: close\r\nContent-Length: {}\r\n",
            self.status,
            if self.status == 200 { "OK" } else { "Response" },
            self.content_type,
            self.body.len()
        );
        for (k, v) in self.headers {
            if k.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
                && !v.contains(['\r', '\n'])
            {
                head.push_str(&format!("{k}: {v}\r\n"))
            }
        }
        head.push_str("\r\n");
        let _ = stream
            .write_all(head.as_bytes())
            .and_then(|_| stream.write_all(&self.body));
    }
}
fn read(mut stream: impl Read, limit: usize) -> Result<Request> {
    let mut data = vec![];
    let mut chunk = [0; 2048];
    loop {
        let n = stream.read(&mut chunk).map_err(|_| INVALID)?;
        if n == 0 || data.len() + n > 16384 {
            return Err(INVALID.into());
        }
        data.extend(&chunk[..n]);
        if data.windows(4).any(|s| s == b"\r\n\r\n") {
            break;
        }
    }
    let mut h = [httparse::EMPTY_HEADER; 40];
    let mut r = httparse::Request::new(&mut h);
    let size = match r.parse(&data).map_err(|_| INVALID)? {
        httparse::Status::Complete(n) => n,
        _ => return Err(INVALID.into()),
    };
    let method = r.method.ok_or(INVALID)?.to_owned();
    let target = r.path.ok_or(INVALID)?.to_owned();
    if r.version != Some(1) || !target.starts_with('/') || target.len() > 4096 {
        return Err(INVALID.into());
    }
    let mut headers = HashMap::new();
    for h in r.headers.iter() {
        let name = h.name.to_ascii_lowercase();
        let v = std::str::from_utf8(h.value)
            .map_err(|_| INVALID)?
            .to_owned();
        if matches!(name.as_str(), "transfer-encoding" | "expect" | "upgrade")
            || headers.insert(name, v).is_some()
        {
            return Err(INVALID.into());
        }
    }
    let len = match headers.get("content-length") {
        Some(s) if s.bytes().all(|x| x.is_ascii_digit()) => {
            s.parse::<usize>().map_err(|_| INVALID)?
        }
        None if method == "GET" => 0,
        _ => return Err(INVALID.into()),
    };
    if len > limit || data.len() - size > len {
        return Err(INVALID.into());
    }
    let mut body = data.split_off(size);
    let begin = body.len();
    body.resize(len, 0);
    stream.read_exact(&mut body[begin..]).map_err(|_| INVALID)?;
    Ok(Request {
        method,
        target,
        headers,
        body,
    })
}
pub struct Dispatch {
    pub mobile: bool,
    pub request: Request,
    pub send: mpsc::SyncSender<Response>,
}
pub struct Listener {
    socket: TcpListener,
    busy: Arc<AtomicUsize>,
    mobile: bool,
    tx: mpsc::SyncSender<Dispatch>,
}
impl Listener {
    pub fn bind(port: u16, mobile: bool, tx: mpsc::SyncSender<Dispatch>) -> Result<Self> {
        let socket = TcpListener::bind((Ipv4Addr::LOCALHOST, port)).map_err(|_| "PORT_BUSY")?;
        socket.set_nonblocking(true).map_err(|_| "HTTP_SETUP")?;
        Ok(Self {
            socket,
            mobile,
            tx,
            busy: Arc::default(),
        })
    }
    pub fn port(&self) -> Result<u16> {
        Ok(self.socket.local_addr().map_err(|_| "NO_ADDRESS")?.port())
    }
    pub fn accept(&self) {
        for _ in 0..8 {
            if self.busy.load(Ordering::Acquire) >= 12 {
                return;
            }
            let Ok((stream, peer)) = self.socket.accept() else {
                return;
            };
            if !peer.ip().is_loopback() {
                continue;
            }
            if stream.set_nonblocking(false).is_err()
                || stream
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .is_err()
                || stream
                    .set_write_timeout(Some(Duration::from_secs(4)))
                    .is_err()
            {
                continue;
            }
            let mobile = self.mobile;
            let (busy, tx) = (self.busy.clone(), self.tx.clone());
            busy.fetch_add(1, Ordering::Release);
            thread::spawn(move || {
                let response =
                    match read(&stream, if mobile { 1024 * 1024 } else { 2 * 1024 * 1024 }) {
                        Ok(request) => {
                            let (send, rx) = mpsc::sync_channel(1);
                            if tx
                                .try_send(Dispatch {
                                    mobile,
                                    request,
                                    send,
                                })
                                .is_err()
                            {
                                Response::plain(503, "BUSY")
                            } else {
                                rx.recv_timeout(Duration::from_secs(28))
                                    .unwrap_or_else(|_| Response::plain(503, "REQUEST_UNKNOWN"))
                            }
                        }
                        Err(_) => Response::plain(400, INVALID),
                    };
                response.send(stream);
                busy.fetch_sub(1, Ordering::Release);
            });
        }
    }
    pub fn idle(&self) -> bool {
        self.busy.load(Ordering::Acquire) == 0
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn strict_framing() {
        let prefix = "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1\r\n";
        for h in [
            "Content-Length: 1\r\nContent-Length: 1",
            "Transfer-Encoding: chunked",
            "Content-Length: 0",
            "Content-Length: 5",
            "Content-Length: 1\r\nHost: x",
        ] {
            assert!(read(format!("{prefix}{h}\r\n\r\nx").as_bytes(), 3).is_err())
        }
        assert_eq!(
            read(format!("{prefix}Content-Length: 1\r\n\r\nx").as_bytes(), 3)
                .unwrap()
                .body,
            b"x"
        )
    }
}
