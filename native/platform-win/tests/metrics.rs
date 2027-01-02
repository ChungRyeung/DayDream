//! Exercise the real local counters without enumerating or controlling other processes.
#![cfg(any(windows, target_os = "linux"))]
#![forbid(unsafe_code)]

use dd_platform_win::measure;
use std::{thread::sleep, time::Duration};

#[test]
fn real_sampler_rates_and_shutdown() {
    let me = [std::process::id()];
    let first = measure(&me, &[], true);
    #[cfg(windows)]
    assert_eq!(first.gpu, None);
    assert_eq!(first.cpu, None);
    sleep(Duration::from_millis(450));
    let next = measure(&me, &[], true);
    assert!(next.app_cpu.is_some_and(|v| v <= 100));
    assert!(next.cpu.is_none_or(|v| v <= 100));
    assert!(next.gpu.is_none_or(|v| v <= 100));
    assert_eq!(next.vram_mib.is_some(), next.vram_free_mib.is_some());
    eprintln!(
        "Counter availability: CPU {}, private memory {}, GPU {}, dedicated VRAM {}",
        next.cpu.is_some(),
        next.app_mib.is_some(),
        next.gpu.is_some(),
        next.vram_mib.is_some()
    );
    let off = measure(&me, &[], false);
    assert_eq!(off.gpu, None);
    assert_eq!(off.vram_mib, None);
}
