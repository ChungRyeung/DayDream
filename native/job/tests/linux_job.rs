//! Exercise the actual private worker protocol on Linux.
#![cfg(target_os = "linux")]
use std::{
    fs,
    io::{Read, Write},
    os::unix::fs::MetadataExt,
    process::{Child, ChildStdin, Command, Stdio},
};

fn start(exe: &str, args: &[&str], timeout: u32) -> (Child, ChildStdin, u32) {
    let image = fs::metadata(exe).unwrap();
    let argv = serde_json::to_string(&(image.dev(), image.ino(), args)).unwrap();
    let mut packet = b"DDJ6".to_vec();
    packet.extend(timeout.to_le_bytes());
    for field in [exe, &argv, "/", "PATH=/usr/bin:/bin\0\0"] {
        let b: Vec<u8> = field.encode_utf16().flat_map(u16::to_le_bytes).collect();
        packet.extend((b.len() as u32).to_le_bytes());
        packet.extend(b);
    }
    packet.extend(0u32.to_le_bytes());
    let mut worker = Command::new(env!("CARGO_BIN_EXE_daydream-job"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    input.write_all(&packet).unwrap();
    let mut ack = [0u8; 8];
    worker
        .stdout
        .as_mut()
        .unwrap()
        .read_exact(&mut ack)
        .unwrap();
    assert_eq!(&ack[..4], b"DDRG");
    let pid = u32::from_le_bytes(ack[4..].try_into().unwrap());
    assert_ne!(pid, 0);
    (worker, input, pid)
}

#[test]
fn requires_authorization_and_preserves_argv() {
    let (child, input, _) = start("/bin/echo", &["MUST_NOT_RUN"], 5000);
    drop(input);
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(43));
    assert!(out.stdout.is_empty());
    let (child, mut input, _) = start("/bin/echo", &["literal $HOME", ";", "한 글"], 5000);
    input.write_all(&[1]).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    assert_eq!(
        &out.stdout,
        "literal $HOME ; 한 글\nACJW\0\0\0\0".as_bytes()
    );
}

#[test]
fn timeout_reaps_process_group() {
    let (child, mut input, pid) = start("/bin/sh", &["-c", "sleep 30 & echo $!; wait"], 1000);
    input.write_all(&[1]).unwrap();
    let out = child.wait_with_output().unwrap();
    assert_eq!(out.status.code(), Some(45));
    let descendant = String::from_utf8(out.stdout)
        .unwrap()
        .trim()
        .parse::<u32>()
        .unwrap();
    for p in [pid, descendant] {
        assert!(fs::metadata(format!("/proc/{p}")).is_err());
    }
}
