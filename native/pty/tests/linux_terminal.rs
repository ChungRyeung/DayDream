//! Live PTY test on Linux, with no model download, account or network.
#![cfg(target_os = "linux")]
use std::{
    fs,
    io::{Read, Write},
    os::unix::fs::MetadataExt,
    process::{Command, Stdio},
    time::{Duration, Instant},
};

#[test]
fn terminal_gate_resize_input_and_exit() {
    let exe = "/bin/sh";
    let shell = fs::metadata(exe).unwrap();
    let args = [
        "-c",
        "test -t 0 && test -t 1 && test -t 2 || exit 5; read -r answer; printf 'ECHO:%s:' \"$answer\"; stty size; exit 7",
    ];
    let argv = serde_json::to_string(&(shell.dev(), shell.ino(), args)).unwrap();
    let mut packet = Vec::new();
    for field in [
        exe,
        &argv,
        "/",
        "PATH=/usr/bin:/bin\0TERM=xterm-256color\0\0",
    ] {
        let b: Vec<u8> = field.encode_utf16().flat_map(u16::to_le_bytes).collect();
        packet.extend((b.len() as u32).to_le_bytes());
        packet.extend(b);
    }
    packet.extend([80, 0, 24, 0]);
    let mut worker = Command::new(env!("CARGO_BIN_EXE_daydream-pty"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = worker.stdin.take().unwrap();
    input.write_all(&packet).unwrap();
    let mut control = worker.stderr.take().unwrap();
    let mut ack = [0u8; 8];
    control.read_exact(&mut ack).unwrap();
    assert_eq!(&ack[..4], b"ACP1");
    input.write_all(&[4]).unwrap();
    let mut ready = [0u8; 4];
    control.read_exact(&mut ready).unwrap();
    assert_eq!(&ready, b"RUN!");
    input
        .write_all(&[2, 96, 0, 31, 0, 1, 3, 0, 0, 0, b'o', b'k', 13])
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(8);
    while worker.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "PTY did not finish");
        std::thread::sleep(Duration::from_millis(20))
    }
    let out = worker.wait_with_output().unwrap();
    let text = String::from_utf8(out.stdout).unwrap();
    assert!(
        out.status.success() && text.contains("ECHO:ok:31 96"),
        "{text}"
    );
    let mut end = vec![];
    control.read_to_end(&mut end).unwrap();
    assert_eq!(end, 7u32.to_le_bytes());
}
