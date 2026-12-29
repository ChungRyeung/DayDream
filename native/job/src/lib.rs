//! One managed process tree per private worker. Each OS has its own process boundary.
#![deny(unsafe_op_in_unsafe_fn)]

#[cfg(target_os = "linux")]
pub mod linux;
#[cfg(any(windows, target_os = "linux", test))]
mod protocol;
#[cfg(windows)]
mod windows_host;
#[cfg(any(windows, target_os = "linux"))]
mod worker;

/// Consume one private request from stdin and return the process host's exit code.
/// A registered process must receive permission before executing the target.
/// A failure after launch must never cause the daemon to resubmit the request.
pub fn run() -> u8 {
    #[cfg(any(windows, target_os = "linux"))]
    {
        worker::run()
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        41
    }
}
