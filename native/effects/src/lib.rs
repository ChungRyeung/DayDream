//! Transaction controller for isolated M7 projects on Windows and Linux.
#![deny(unsafe_code)]

#[cfg(any(windows, target_os = "linux"))]
mod relocate;
#[cfg(windows)]
#[allow(unsafe_code)]
mod sys;
#[cfg(target_os = "linux")]
#[path = "linux.rs"]
mod sys;
#[cfg(any(windows, target_os = "linux"))]
pub mod transaction;
#[cfg(any(windows, target_os = "linux"))]
mod wire;

const UNSUPPORTED: u8 = 33;
#[cfg(any(windows, target_os = "linux"))]
const INVALID: u8 = 34;
#[cfg(any(windows, target_os = "linux"))]
const FAILED: u8 = 36;
#[cfg(any(windows, target_os = "linux"))]
const CHANGED: u8 = 32;
#[cfg(any(windows, target_os = "linux"))]
const UNKNOWN: u8 = 35;
#[cfg(any(windows, target_os = "linux"))]
const ASSET: u32 = 8 * 1024 * 1024;
#[cfg(any(windows, target_os = "linux"))]
const TEXT: u32 = 128 * 1024;
#[cfg(any(windows, target_os = "linux"))]
type Outcome<T> = Result<T, u8>;

/// Allow a single operation only if a project root was bound by the daemon.
/// Protocol failures never promote a staged effect. Exit 35 means unknown
/// outcome and requires inspection, never automatic retry.
#[cfg(any(windows, target_os = "linux"))]
pub fn run() -> Result<(), u8> {
    if std::env::var("DAYDREAM_M7").as_deref() != Ok("1") {
        return Err(UNSUPPORTED);
    }
    let mut input = wire::Input::new(std::env::var("DAYDREAM_EFFECT_ROOT").map_err(|_| INVALID)?)?;
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    match args.as_slice() {
        [op] if op == "--probe" => transaction::probe(&mut input),
        [op] if op == "--text" => transaction::apply(&mut input, TEXT),
        [op] if op == "--asset" => transaction::apply(&mut input, ASSET),
        [op] if op == "--plan-move" || op == "--relocate" => {
            relocate::run(&mut input, op == "--relocate")
        }
        _ => Err(INVALID),
    }
}

/// Unsupported platforms may not apply changes.
#[cfg(not(any(windows, target_os = "linux")))]
pub fn run() -> Result<(), u8> {
    Err(UNSUPPORTED)
}
