//! Local JSON over a fixed loopback socket. Authorization must refer to the
//! actual connected TCP pair. Never release request bytes to an unverified
//! listener or let an HTTP library retry them on a different connection.
#![forbid(unsafe_code)]
use serde_json::Value;
use std::{
    io::{self, BufRead, BufReader, Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant},
};

const OWNER: &str = "LOCAL_OWNER_UNVERIFIED";
const BAD: &str = "LOCAL_INVALID_RESPONSE";
const LIMIT: usize = 1024 * 1024;
const STALE: &str = "LOCAL_CONNECTION_CHANGED";
const TIMEOUT: &str = "LOCAL_TIMEOUT";

pub(crate) fn active(stop: &AtomicBool) -> Result<(), String> {
    if stop.load(Ordering::Acquire) {
        return Err("CANCELLED".into());
    }
    Ok(())
}
struct Reader<'a> {
    stream: TcpStream,
    deadline: Instant,
    stop: &'a AtomicBool,
}
impl Read for Reader<'_> {
    fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
        loop {
            if Instant::now() >= self.deadline || self.stop.load(Ordering::Acquire) {
                return Err(io::ErrorKind::TimedOut.into());
            }
            match self.stream.read(buf) {
                Err(e)
                    if matches!(
                        e.kind(),
                        io::ErrorKind::WouldBlock | io::ErrorKind::TimedOut
                    ) =>
                {
                    continue;
                }
                other => return other,
            }
        }
    }
}

fn line(r: &mut impl BufRead, left: &mut usize) -> Result<String, String> {
    let mut s = String::new();
    let n = r
        .take((*left).min(8192) as u64)
        .read_line(&mut s)
        .map_err(|_| BAD)?;
    if !s.ends_with("\r\n") || !s.is_ascii() {
        return Err(BAD.into());
    }
    *left -= n;
    s.truncate(n - 2);
    if s.contains(['\r', '\n', '\0']) {
        return Err(BAD.into());
    }
    Ok(s)
}

fn response(mut r: impl BufRead) -> Result<Value, String> {
    let mut left = 32768;
    let status = line(&mut r, &mut left)?;
    let mut words = status.split(' ');
    if !matches!(words.next(), Some("HTTP/1.1" | "HTTP/1.0")) || words.next() != Some("200") {
        return Err(BAD.into());
    }
    let mut length = None;
    let mut chunked = false;
    let mut json = false;
    loop {
        let field = line(&mut r, &mut left)?;
        if field.is_empty() {
            break;
        }
        let (name, value) = field.split_once(':').ok_or(BAD)?;
        let value = value.trim();
        if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-') {
            return Err(BAD.into());
        }
        match name.to_ascii_lowercase().as_str() {
            "content-type"
                if !json
                    && value
                        .split(';')
                        .next()
                        .is_some_and(|s| s.trim().eq_ignore_ascii_case("application/json")) =>
            {
                json = true
            }
            "content-length"
                if length.is_none() && !chunked && value.bytes().all(|n| n.is_ascii_digit()) =>
            {
                length = Some(value.parse::<usize>().map_err(|_| BAD)?)
            }
            "transfer-encoding"
                if length.is_none() && !chunked && value.eq_ignore_ascii_case("chunked") =>
            {
                chunked = true
            }
            "content-type" | "transfer-encoding" | "content-length" | "content-encoding"
            | "location" | "trailer" => return Err(BAD.into()),
            _ => {}
        }
    }
    if !json {
        return Err(BAD.into());
    }
    let mut body = Vec::new();
    loop {
        let size = if chunked {
            let n = line(&mut r, &mut left)?;
            if n.is_empty() || !n.bytes().all(|b| b.is_ascii_hexdigit()) {
                return Err(BAD.into());
            }
            usize::from_str_radix(&n, 16).map_err(|_| BAD)?
        } else {
            length.ok_or(BAD)?
        };
        if size > LIMIT - body.len() {
            return Err("LOCAL_OUTPUT_LIMIT".into());
        }
        let offset = body.len();
        body.resize(offset + size, 0);
        r.read_exact(&mut body[offset..]).map_err(|_| BAD)?;
        if !chunked {
            break;
        }
        if !line(&mut r, &mut left)?.is_empty() {
            return Err(BAD.into());
        }
        if size == 0 {
            break;
        }
    }
    let result: Value = serde_json::from_slice(&body).map_err(|_| BAD)?;
    if !result.is_object() || !result["error"].is_null() {
        return Err(BAD.into());
    }
    Ok(result)
}

#[derive(Eq, PartialEq)]
pub(crate) struct Peer {
    pub provider: &'static str,
    pub identity: String,
    address: SocketAddr,
}

impl Peer {
    pub(crate) fn inspect(provider: &str, stop: &AtomicBool) -> Result<Self, String> {
        let (provider, port) = match provider {
            "ollama" => ("ollama", 11434),
            "lmstudio" => ("lmstudio", 1234),
            _ => return Err(OWNER.into()),
        };
        let mut peer = Self {
            provider,
            identity: String::new(),
            address: (Ipv4Addr::LOCALHOST, port).into(),
        };
        let (_, evidence) = peer.connect("CHECK", "-", stop)?;
        peer.identity = evidence;
        Ok(peer)
    }

    fn connect(
        &self,
        method: &str,
        path: &str,
        stop: &AtomicBool,
    ) -> Result<(TcpStream, String), String> {
        active(stop)?;
        let stream = TcpStream::connect_timeout(&self.address, Duration::from_secs(2))
            .map_err(|_| "LOCAL_UNAVAILABLE")?;
        let port = stream.local_addr().map_err(|_| OWNER)?.port();
        let args = [
            self.provider.to_owned(),
            port.to_string(),
            std::process::id().to_string(),
            method.into(),
            path.into(),
        ];
        let deadline = Instant::now() + Duration::from_millis(400);
        // Keep the original socket and withhold all data until Windows
        // publishes the accepted endpoint and both process checks succeed.
        let evidence = loop {
            active(stop)?;
            if let Some(proof) = dd_owner::admit(&args) {
                break proof;
            }
            if Instant::now() >= deadline {
                return Err(OWNER.into());
            }
            std::thread::sleep(Duration::from_millis(15));
        };
        let id = evidence
            .strip_suffix(&format!("\n{method}\n{path}"))
            .ok_or(OWNER)?;
        if id.lines().count() != 5
            || (!self.identity.is_empty() && id != self.identity)
            || stream.peer_addr().ok() != Some(self.address)
        {
            return Err(STALE.into());
        }
        active(stop)?;
        Ok((stream, id.into()))
    }
    pub(crate) fn confirm(&self, stop: &AtomicBool) -> Result<(), String> {
        self.connect("CHECK", "-", stop).map(|_| ())
    }
    pub(crate) fn json(
        &self,
        path: &str,
        request: Option<&Value>,
        stop: &AtomicBool,
    ) -> Result<Value, String> {
        let inference = matches!(path, "/api/chat" | "/v1/chat/completions");
        let data = match request {
            Some(body) => serde_json::to_vec(body).map_err(|_| BAD)?,
            None => vec![],
        };
        if data.len() > LIMIT {
            return Err("LOCAL_INPUT_LIMIT".into());
        }
        let method = if request.is_some() { "POST" } else { "GET" };
        let header = format!(
            "{method} {path} HTTP/1.1\r\nHost: {}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nAccept: application/json\r\nConnection: close\r\n\r\n",
            self.address,
            data.len()
        );
        let (mut stream, _) = self.connect(method, path, stop)?;
        stream
            .set_read_timeout(Some(Duration::from_millis(200)))
            .map_err(|_| TIMEOUT)?;
        stream
            .set_write_timeout(Some(Duration::from_secs(2)))
            .map_err(|_| TIMEOUT)?;
        active(stop)?;
        stream.write_all(header.as_bytes()).map_err(|_| BAD)?;
        active(stop)?;
        stream.write_all(&data).map_err(|_| BAD)?;
        let deadline = Instant::now() + Duration::from_secs(if inference { 180 } else { 12 });
        let value = response(BufReader::new(Reader {
            stream,
            deadline,
            stop,
        }));
        active(stop)?;
        if Instant::now() >= deadline {
            return Err(TIMEOUT.into());
        }
        value
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn checked_framing() {
        for body in [
            "Content-Length: 7\r\n\r\n{\"a\":1}",
            "Transfer-Encoding: chunked\r\n\r\n3\r\n{\"a\r\n4\r\n\":1}\r\n0\r\n\r\n",
        ] {
            let packet = format!(
                "HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n{body}"
            );
            assert_eq!(response(packet.as_bytes()).unwrap()["a"], 1);
        }
    }
    #[test]
    fn refuses_redirects_oversize_ambiguous_and_partial_bodies() {
        for body in [
            "Content-Length: 7\r\n\r\n{}",
            "Transfer-Encoding: chunked\r\n\r\n2\r\n{}\r\n",
            "Content-Length: 2\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n",
            "Content-Length: 1048577\r\n\r\n",
            "Content-Length: 2\r\nContent-Length: 2\r\n\r\n{}",
            "Content-Length: 2\r\nLocation: http://localhost\r\n\r\n{}",
        ] {
            let packet = format!("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n{body}");
            assert!(response(packet.as_bytes()).is_err());
        }
        assert!(response(b"HTTP/1.1 302 Found\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}".as_slice()).is_err());
    }
    #[test]
    fn cancellation_before_connect() {
        assert_eq!(
            Peer::inspect("ollama", &AtomicBool::new(true))
                .err()
                .as_deref(),
            Some("CANCELLED")
        );
    }
}
