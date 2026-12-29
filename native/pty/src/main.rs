//! Dedicated one-session ConPTY host.
#![forbid(unsafe_code)]
#[cfg(windows)]
mod host;

#[cfg(windows)]
fn main() -> std::process::ExitCode {
    host::run().into()
}

#[cfg(not(windows))]
fn main() -> std::process::ExitCode {
    41.into()
}
