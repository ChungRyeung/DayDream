//! One managed process tree per worker. Only the Windows adapter uses Win32.
#![deny(unsafe_op_in_unsafe_fn)]

#[cfg(any(windows, test))]
mod protocol;
#[cfg(windows)]
mod windows_host;
#[cfg(windows)]
mod worker;

/// Consume one private request from stdin and return the process host's exit code.
/// The only launch path is a registered, acknowledged, suspended Windows job.
/// A failure after launch must never cause the daemon to resubmit the request.
pub fn run() -> u8 {
    #[cfg(windows)]
    {
        worker::run()
    }
    #[cfg(not(windows))]
    {
        41
    }
}
