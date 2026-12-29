//! Transaction controller for isolated M7 Windows projects.
#![deny(unsafe_code)]

#[cfg(windows)]
mod relocate;
#[cfg(windows)]
#[allow(unsafe_code)]
mod sys;
#[cfg(windows)]
pub mod transaction;
#[cfg(windows)]
mod wire;

const UNSUPPORTED: u8 = 33;
#[cfg(windows)]
const INVALID: u8 = 34;
#[cfg(windows)]
const FAILED: u8 = 36;
#[cfg(windows)]
const CHANGED: u8 = 32;
#[cfg(windows)]
const UNKNOWN: u8 = 35;
#[cfg(windows)]
const ASSET: u32 = 8 * 1024 * 1024;
#[cfg(windows)]
const TEXT: u32 = 128 * 1024;
#[cfg(windows)]
type Outcome<T> = Result<T, u8>;

/// Allow a single operation only if a project root was bound by the daemon.
/// Protocol failures never promote a staged effect. Exit 35 means unknown
/// outcome and requires inspection, never automatic retry.
#[cfg(windows)]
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

/// Windows NTFS transaction support is mandatory.
#[cfg(not(windows))]
pub fn run() -> Result<(), u8> {
    Err(UNSUPPORTED)
}
