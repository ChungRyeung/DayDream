//! Read-only desktop metrics for the DayDream resource scheduler.
#![deny(unsafe_op_in_unsafe_fn)]

#[cfg(target_os = "linux")]
mod linux_host;
#[cfg(windows)]
mod windows_host;

/// A bounded snapshot. Missing samples must never be interpreted as zero usage.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Sample {
    /// System-wide busy time as a percentage of logical processor capacity.
    pub cpu: Option<u32>,
    /// Application CPU, excluding CLI processes, normalized to the same capacity.
    pub app_cpu: Option<u32>,
    /// Private memory in MiB. Windows commit or Linux private resident pages.
    pub app_mib: Option<u64>,
    /// Private memory in MiB of the separate CLI process set.
    pub cli_mib: Option<u64>,
    /// Physical system memory available in MiB.
    pub available_mib: Option<u64>,
    /// Busiest GPU engine across available hardware adapters, in percent.
    pub gpu: Option<u32>,
    /// Dedicated memory in use on the largest hardware adapter, in MiB.
    pub vram_mib: Option<u64>,
    /// Its estimated remaining physical capacity, not a process allocation budget.
    pub vram_free_mib: Option<u64>,
}

/// Sample only explicit process IDs. The caller owns process discovery.
///
/// Rates require two samples on the same thread. Turning detail off releases
/// the GPU query. At most 256 distinct process IDs per set are accepted.
///
/// ```
/// let s = dd_platform_win::measure(&[std::process::id()], &[], false);
/// assert_eq!(s.gpu, None);
/// assert_eq!(s.vram_mib, None);
/// ```
pub fn measure(app_pids: &[u32], cli_pids: &[u32], detail: bool) -> Sample {
    #[cfg(windows)]
    return windows_host::measure(app_pids, cli_pids, detail);
    #[cfg(target_os = "linux")]
    return linux_host::measure(app_pids, cli_pids, detail);
    #[cfg(not(any(windows, target_os = "linux")))]
    {
        let _ = (app_pids, cli_pids, detail);
        Sample::default()
    }
}
