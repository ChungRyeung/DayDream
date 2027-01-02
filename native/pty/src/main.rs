//! Dedicated one-session terminal host.
#![forbid(unsafe_code)]
#[cfg(any(windows, target_os = "linux"))]
mod host;

#[cfg(any(windows, target_os = "linux"))]
fn main() -> std::process::ExitCode {
    host::run().into()
}

#[cfg(not(any(windows, target_os = "linux")))]
fn main() -> std::process::ExitCode {
    41.into()
}
