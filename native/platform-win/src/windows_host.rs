//! Synchronous snapshots for the persistent rules worker. No background pollers.
use super::Sample;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, Instant};
use windows::Win32::{
    Foundation::{CloseHandle, FILETIME, HANDLE},
    System::{
        ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX},
        SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX},
        Threading::{
            GetActiveProcessorCount, GetProcessTimes, GetSystemTimes, OpenProcess,
            PROCESS_QUERY_LIMITED_INFORMATION,
        },
    },
};
mod gpu;

const MIB: u64 = 1 << 20;
const MIN_WINDOW: Duration = Duration::from_millis(250);
const MAX_WINDOW: Duration = Duration::from_secs(30);
type ProcTime = BTreeMap<(u32, u64), u64>;

#[derive(Default)]
struct Sampler {
    baseline: Option<Snapshot>,
    graphics: Option<gpu::Query>,
}
thread_local! {
    static SAMPLER: RefCell<Sampler> = RefCell::new(Sampler::default());
}
struct Snapshot {
    now: Instant,
    cores: u32,
    times: Option<(u64, u64)>,
    app: Option<ProcTime>,
}
fn percent(n: u128, d: u128) -> Option<u32> {
    (d > 0).then(|| ((n * 100 + d / 2) / d).min(100) as u32)
}
fn system_cpu(prev: &Snapshot, next: &Snapshot) -> Option<u32> {
    if next.cores != prev.cores || next.cores == 0 || next.cores > 64 {
        return None;
    }
    let (old_idle, old_total) = prev.times?;
    let (idle, total) = next.times?;
    let delta = total.checked_sub(old_total)?;
    let working = delta.checked_sub(idle.checked_sub(old_idle)?)?;
    percent(working as u128, delta as u128)
}
fn app_cpu(prev: &Snapshot, next: &Snapshot) -> Option<u32> {
    if next.cores != prev.cores {
        return None;
    }
    let old = prev.app.as_ref()?;
    let app = next.app.as_ref()?;
    if app.len() != old.len() {
        return None;
    }
    let delta = app.iter().try_fold(0u128, |sum, (id, t)| {
        Some(sum + t.checked_sub(*old.get(id)?)? as u128)
    })?;
    // Process times use 100 ns units. Include all logical CPU groups.
    let capacity = next.now.duration_since(prev.now).as_nanos() * next.cores as u128;
    percent(delta * 100, capacity)
}
fn ticks(t: FILETIME) -> u64 {
    ((t.dwHighDateTime as u64) << 32) | t.dwLowDateTime as u64
}
fn system_times() -> Option<(u64, u64)> {
    let (mut idle, mut kernel, mut user) = Default::default();
    // SAFETY: three disjoint writable FILETIMEs, no pointers retained. Kernel includes idle.
    unsafe {
        GetSystemTimes(Some(&mut idle), Some(&mut kernel), Some(&mut user)).ok()?;
    }
    Some((ticks(idle), ticks(kernel).checked_add(ticks(user))?))
}
fn available() -> Option<u64> {
    let mut status = MEMORYSTATUSEX {
        dwLength: size_of::<MEMORYSTATUSEX>() as u32,
        ..Default::default()
    };
    // SAFETY: the size field matches the caller-allocated writable buffer.
    unsafe {
        GlobalMemoryStatusEx(&mut status).ok()?;
    }
    Some(status.ullAvailPhys / MIB)
}
struct Process(HANDLE);
impl Drop for Process {
    fn drop(&mut self) {
        // SAFETY: only successful non-inheritable OpenProcess handles enter Process.
        unsafe {
            let _ = CloseHandle(self.0);
        }
    }
}
impl Process {
    fn open(pid: u32) -> Option<Self> {
        if pid == 0 {
            return None;
        }
        // SAFETY: no memory access or process control rights are requested.
        unsafe {
            OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid)
                .ok()
                .map(Self)
        }
    }
    fn private_bytes(&self) -> Option<u64> {
        let size = size_of::<PROCESS_MEMORY_COUNTERS_EX>() as u32;
        let mut info = PROCESS_MEMORY_COUNTERS_EX {
            cb: size,
            ..Default::default()
        };
        // SAFETY: GetProcessMemoryInfo accepts the C-layout EX extension when cb
        // and size match its allocation. self owns the open handle through this call.
        unsafe {
            GetProcessMemoryInfo(self.0, (&raw mut info).cast(), size).ok()?;
        }
        Some(info.PrivateUsage as u64)
    }
    fn clock(&self) -> Option<(u64, u64)> {
        let (mut birth, mut exit, mut kernel, mut user) = Default::default();
        // SAFETY: live process handle with four disjoint writable FILETIMEs.
        unsafe {
            GetProcessTimes(self.0, &mut birth, &mut exit, &mut kernel, &mut user).ok()?;
        }
        Some((ticks(birth), ticks(kernel).checked_add(ticks(user))?))
    }
}
fn process_set(pids: &BTreeSet<u32>, cpu: bool) -> (Option<u64>, Option<ProcTime>) {
    if pids.len() > 256 {
        return (None, None);
    }
    let mut bytes = Some(0u64);
    let mut times = cpu.then(ProcTime::new);
    for &pid in pids {
        let Some(h) = Process::open(pid) else {
            return (None, None);
        };
        bytes = bytes.and_then(|n| n.checked_add(h.private_bytes()?));
        if let Some(map) = &mut times {
            if let Some((birth, t)) = h.clock() {
                map.insert((pid, birth), t);
            } else {
                times = None;
            }
        }
    }
    (bytes.map(|n| n.div_ceil(MIB)), times)
}
impl Sampler {
    fn sample(&mut self, app_pids: &[u32], cli_pids: &[u32], detail: bool) -> Sample {
        let now = Instant::now();
        // SAFETY: ALL_PROCESSOR_GROUPS=0xffff takes no pointers.
        let cores = unsafe { GetActiveProcessorCount(u16::MAX) };
        let app = app_pids.iter().copied().collect::<BTreeSet<_>>();
        let cli = cli_pids
            .iter()
            .copied()
            .filter(|pid| !app.contains(pid))
            .collect::<BTreeSet<_>>();
        let mut sample = Sample {
            available_mib: available(),
            ..Default::default()
        };
        let (private, times) = process_set(&app, true);
        sample.app_mib = private;
        sample.cli_mib = process_set(&cli, false).0;
        let next = Snapshot {
            now,
            cores,
            times: system_times(),
            app: times,
        };
        match &self.baseline {
            Some(prev) if now.duration_since(prev.now) < MIN_WINDOW => {}
            old => {
                if let Some(prev) = old
                    && now.duration_since(prev.now) <= MAX_WINDOW
                {
                    sample.cpu = system_cpu(prev, &next);
                    sample.app_cpu = app_cpu(prev, &next);
                }
                self.baseline = Some(next);
            }
        }
        if detail {
            if self.graphics.is_none() {
                self.graphics = gpu::Query::open()
            }
            if let Some(query) = self.graphics.as_mut()
                && !query.populate(&mut sample)
            {
                self.graphics = None
            }
        } else {
            self.graphics = None
        }
        sample
    }
}
pub(super) fn measure(app: &[u32], cli: &[u32], detail: bool) -> Sample {
    SAMPLER.with_borrow_mut(|s| s.sample(app, cli, detail))
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn processor_capacity_and_pid_identity() {
        let before = Snapshot {
            now: Instant::now(),
            cores: 4,
            times: Some((10, 100)),
            app: Some(BTreeMap::from([((9, 1), 1)])),
        };
        let mut after = Snapshot {
            now: before.now + Duration::from_secs(1),
            cores: 4,
            times: Some((90, 200)),
            app: Some(BTreeMap::from([((9, 1), 10_000_001)])),
        };
        assert_eq!(system_cpu(&before, &after), Some(20));
        assert_eq!(app_cpu(&before, &after), Some(25));
        after.app = Some(BTreeMap::from([((9, 2), 10_000_001)]));
        assert_eq!(app_cpu(&before, &after), None);
        after.times = Some((9, 220));
        assert_eq!(system_cpu(&before, &after), None);
    }
    #[test]
    fn no_double_count_or_false_zero() {
        let pid = std::process::id();
        let mut sampler = Sampler::default();
        let s = sampler.sample(&[pid, pid], &[pid], false);
        assert_eq!(s.cli_mib, Some(0));
        assert!(s.app_mib.is_some_and(|x| x > 0));
        assert!(s.available_mib.is_some());
        assert_eq!(s.cpu, None);
        assert_eq!(s.app_cpu, None);
        assert_eq!(sampler.sample(&[0], &[], false).app_mib, None);
    }
}
