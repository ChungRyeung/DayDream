//! Local-only desktop and CLI client. Never replay after sending a byte.
#![forbid(unsafe_code)]
pub mod cost;
use std::{
    env, fs,
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddrV4, TcpStream},
    path::PathBuf,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};
type Result<T> = std::result::Result<T, String>;
const OFF: &str = "NATIVE_OFFLINE";
const UNKNOWN: &str = "REQUEST_UNKNOWN";
pub fn home() -> Result<PathBuf> {
    let dir = env::var_os("AC_HOME")
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            #[cfg(target_os = "linux")]
            {
                data_dir().map(|p| p.join("ac"))
            }
            #[cfg(not(target_os = "linux"))]
            {
                env::var_os("LOCALAPPDATA").map(|s| PathBuf::from(s).join("ac"))
            }
        })
        .ok_or(OFF)?;
    if !dir.is_absolute() {
        return Err(OFF.into());
    }
    Ok(dir)
}
#[cfg(target_os = "linux")]
pub fn data_dir() -> Option<PathBuf> {
    env::var_os("XDG_DATA_HOME")
        .map(PathBuf::from)
        .filter(|p| p.is_absolute())
        .or_else(|| {
            env::var_os("HOME")
                .map(PathBuf::from)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(".local/share"))
        })
        .map(|p| p.join("daydream"))
}
pub fn folder() -> Result<PathBuf> {
    Ok(home()?.join(".native-v1"))
}
fn exe() -> Result<PathBuf> {
    let p = env::current_exe().map_err(|_| OFF)?;
    #[cfg(target_os = "linux")]
    {
        Ok(p.with_file_name("daydream"))
    }
    #[cfg(not(target_os = "linux"))]
    {
        if p.file_name()
            .is_some_and(|s| s.eq_ignore_ascii_case("DayDream.exe"))
        {
            return Ok(p);
        }
        Ok(p.parent()
            .and_then(|p| p.parent())
            .ok_or(OFF)?
            .join("DayDream.exe"))
    }
}
fn connect() -> Result<(TcpStream, String, u16)> {
    let p = folder()?.join("endpoint");
    let meta = fs::symlink_metadata(&p).map_err(|_| OFF)?;
    if meta.len() > 128 || !meta.is_file() {
        return Err(OFF.into());
    }
    let data = fs::read_to_string(p).map_err(|_| OFF)?;
    let parts: Vec<_> = data.split(' ').collect();
    let [a, b, token] = parts.as_slice() else {
        return Err(OFF.into());
    };
    if token.len() != 64 || !token.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(OFF.into());
    }
    let port = a.parse::<u16>().map_err(|_| OFF)?;
    let pid = b.parse::<u32>().map_err(|_| OFF)?;
    let s = TcpStream::connect_timeout(
        &SocketAddrV4::new(Ipv4Addr::LOCALHOST, port).into(),
        Duration::from_millis(500),
    )
    .map_err(|_| OFF)?;
    #[cfg(any(windows, target_os = "linux"))]
    {
        let peer = exe()?;
        let local = s.local_addr().map_err(|_| OFF)?.port();
        let deadline = Instant::now() + Duration::from_millis(500);
        while !dd_owner::service(port, local, pid, &peer) {
            if Instant::now() >= deadline {
                return Err("OTHER_DAEMON".into());
            }
            // Windows may not associate the accepted socket with a PID
            // until accept() returns. Never send even headers until pinned.
            thread::sleep(Duration::from_millis(12));
        }
    }
    Ok((s, token.to_string(), port))
}
pub fn call(op: &str, args: &[&str]) -> Result<String> {
    request(op, args, true)
}
pub fn request(op: &str, args: &[&str], allow_start: bool) -> Result<String> {
    // Never persist the task, credentials, CLI keystrokes or any response.
    let tracked = matches!(
        op,
        "apply"
            | "undo"
            | "start"
            | "choose"
            | "edit"
            | "propose"
            | "complete"
            | "answer"
            | "cancel"
            | "paid"
            | "advice-send"
            | "generate"
            | "launch"
            | "retry"
            | "check"
            | "rewind"
            | "reject"
            | "renew"
            | "withdraw"
            | "recover"
            | "auto"
    ) || (op == "session"
        && matches!(
            args.first(),
            Some(&"next" | &"queue" | &"restore" | &"fork" | &"checkpoint")
        ))
        || (op == "replay" && args.get(1) == Some(&"start"))
        || (op == "bot"
            && !matches!(
                args.first(),
                Some(&"list" | &"show" | &"status" | &"history")
            ))
        || (op == "review"
            && (matches!(
                args.first(),
                Some(&"annotate" | &"line-state" | &"undo" | &"stage" | &"select" | &"revise")
            ) || matches!(args.get(2), Some(&"apply" | &"undo" | &"commit"))));
    if !tracked {
        return transport(op, args, allow_start, None);
    }
    let run = args
        .iter()
        .take(2)
        .find(|s| s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        .copied()
        .unwrap_or("");
    let key = transport("outbox", &["reserve", op, run], allow_start, None)?;
    if key.len() != 32 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(UNKNOWN.into());
    }
    let response = transport(op, args, false, Some(&key));
    if response
        .as_ref()
        .is_err_and(|s| matches!(s.as_str(), UNKNOWN | OFF | "REQUEST_CLOSED_OR_UNKNOWN"))
    {
        return Err(format!(
            "{UNKNOWN} · {key} · 요청 기록에서 접수 상태를 확인하세요."
        ));
    }
    let _ = transport("outbox", &["ack", &key], false, None);
    response
}
fn transport(op: &str, args: &[&str], allow_start: bool, marker: Option<&str>) -> Result<String> {
    let (mut s, token, port) = match connect() {
        Ok(ok) => ok,
        Err(e) if e == OFF && allow_start => {
            let mut command = Command::new(exe()?);
            #[cfg(windows)]
            {
                use std::os::windows::process::CommandExt;
                command.creation_flags(0x08000000);
            }
            let mut child = command
                .arg("serve")
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .spawn()
                .map_err(|_| OFF)?;
            let start = Instant::now();
            loop {
                thread::sleep(Duration::from_millis(90));
                if let Ok(conn) = connect() {
                    break conn;
                }
                if start.elapsed() > Duration::from_secs(20)
                    || (child.try_wait().map_err(|_| OFF)?.is_some()
                        && start.elapsed() > Duration::from_secs(2))
                {
                    return Err(if cfg!(target_os = "linux") {
                        "NATIVE_START_FAILED · daydream serve"
                    } else {
                        "NATIVE_START_FAILED · DayDream.exe serve"
                    }
                    .into());
                }
            }
        }
        Err(e) => return Err(e),
    };
    let data = serde_json::to_vec(&(op, args)).map_err(|_| "INVALID_ARGUMENTS")?;
    if data.len() > 2 * 1024 * 1024 {
        return Err("PAYLOAD_TOO_LARGE".into());
    }
    s.set_read_timeout(Some(Duration::from_secs(30)))
        .map_err(|_| OFF)?;
    s.set_write_timeout(Some(Duration::from_secs(5)))
        .map_err(|_| OFF)?;
    let extra = marker.map_or_else(String::new, |k| format!("X-DayDream-Request: {k}\r\n"));
    let head = format!(
        "POST /rpc HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nAuthorization: Bearer {token}\r\n{extra}Content-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
        data.len()
    );
    s.write_all(head.as_bytes())
        .and_then(|_| s.write_all(&data))
        .map_err(|_| UNKNOWN)?;
    let mut response = String::new();
    s.take(12 * 1024 * 1024)
        .read_to_string(&mut response)
        .map_err(|_| UNKNOWN)?;
    let (header, body) = response.split_once("\r\n\r\n").ok_or(UNKNOWN)?;
    if !header.starts_with("HTTP/1.1 200 ")
        || !header
            .lines()
            .any(|s| s == format!("Content-Length: {}", body.len()))
    {
        return Err(UNKNOWN.into());
    }
    let (ok, msg): (bool, String) = serde_json::from_str(body).map_err(|_| UNKNOWN)?;
    if ok { Ok(msg) } else { Err(msg) }
}
