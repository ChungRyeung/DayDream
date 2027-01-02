//! Linux scheduler counters. No processes are launched and no processes
//! beyond the requested sets are inspected. GPU counters are opt-in.
#![forbid(unsafe_code)]
use super::Sample;
use std::{
    cell::RefCell,
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    time::{Duration, Instant},
};
const MIB: u64 = 1024 * 1024;
type Clocks = BTreeMap<(u32, u64), u64>;

/// Sum user, nice, system, idle, iowait, irq, softirq and steal. Guest
/// and guest_nice are included in the first two counters already.
fn ticks(row: &str) -> Option<(u64, u64)> {
    let mut cols = row.split_ascii_whitespace();
    if cols.next()? != "cpu" {
        return None;
    }
    let mut total = 0u64;
    let mut idle = 0u64;
    for i in 0..8 {
        let v = cols.next()?.parse().ok()?;
        total = total.checked_add(v)?;
        if i == 3 || i == 4 {
            idle = idle.checked_add(v)?
        }
    }
    Some((idle, total))
}
fn process_ticks(text: &str) -> Option<(u64, u64)> {
    // comm may contain spaces and parentheses. Count after the final ')'.
    let mut fields = text.rsplit_once(") ")?.1.split_ascii_whitespace();
    let user = fields.nth(11)?.parse::<u64>().ok()?;
    let time = user.checked_add(fields.next()?.parse().ok()?)?;
    let start = fields.nth(6)?.parse().ok()?;
    Some((start, time))
}
fn kib(text: &str, name: &str) -> Option<u64> {
    let mut fields = text
        .lines()
        .find_map(|l| l.strip_prefix(name))?
        .split_ascii_whitespace();
    let n = fields.next()?.parse().ok()?;
    (fields.next()? == "kB").then_some(n)
}
fn private_mib(pids: &BTreeSet<u32>) -> Option<u64> {
    if pids.len() > 256 {
        return None;
    }
    let mut resident = 0u64;
    for pid in pids {
        let text = fs::read_to_string(format!("/proc/{pid}/smaps_rollup")).ok()?;
        resident = resident
            .checked_add(kib(&text, "Private_Clean:")?)?
            .checked_add(kib(&text, "Private_Dirty:")?)?
            .checked_add(kib(&text, "Private_Hugetlb:").unwrap_or(0))?;
    }
    Some(resident.div_ceil(1024))
}
fn app_ticks(pids: &BTreeSet<u32>) -> Option<Clocks> {
    if pids.len() > 256 {
        return None;
    }
    pids.iter()
        .map(|&pid| {
            let stat = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
            let (birth, t) = process_ticks(&stat)?;
            Some(((pid, birth), t))
        })
        .collect()
}
fn number(path: &Path, name: &str) -> Option<u64> {
    fs::read_to_string(path.join(name))
        .ok()?
        .trim()
        .parse()
        .ok()
}
fn available() -> Option<u64> {
    let mut bytes =
        kib(&fs::read_to_string("/proc/meminfo").ok()?, "MemAvailable:")?.checked_mul(1024)?;
    if let Ok(groups) = fs::read_to_string("/proc/self/cgroup")
        && let Some(path) = groups.lines().find_map(|s| s.strip_prefix("0::/"))
        && path.split('/').all(|s| s != "." && s != "..")
    {
        let base = Path::new("/sys/fs/cgroup");
        let dir = base.join(path.trim_start_matches('/'));
        for level in dir.ancestors().take_while(|p| p.starts_with(base)) {
            if let (Some(max), Some(used)) =
                (number(level, "memory.max"), number(level, "memory.current"))
            {
                bytes = bytes.min(max.saturating_sub(used));
            }
        }
    }
    Some(bytes / MIB)
}
fn graphics(result: &mut Sample) {
    let Ok(entries) = fs::read_dir("/sys/class/drm") else {
        return;
    };
    let mut largest = 0;
    for e in entries.take(256).flatten() {
        if !e
            .file_name()
            .to_string_lossy()
            .strip_prefix("card")
            .is_some_and(|n| !n.is_empty() && n.bytes().all(|b| b.is_ascii_digit()))
        {
            continue;
        }
        let dev = e.path().join("device");
        if let Some(v) = number(&dev, "gpu_busy_percent").filter(|&n| n <= 100) {
            result.gpu = result.gpu.max(Some(v as u32));
        }
        if let (Some(total), Some(used)) = (
            number(&dev, "mem_info_vram_total"),
            number(&dev, "mem_info_vram_used"),
        ) && total > largest
            && used <= total
        {
            largest = total;
            result.vram_mib = Some(used.div_ceil(MIB));
            result.vram_free_mib = Some((total - used) / MIB);
        }
    }
}
struct Baseline {
    now: Instant,
    times: Option<(u64, u64)>,
    app: Option<Clocks>,
}
fn percent(amount: u64, total: u64) -> Option<u32> {
    let n = u128::from(amount);
    let d = u128::from(total);
    (total > 0).then(|| ((n * 100 + d / 2) / d).min(100) as u32)
}
fn app_delta(old: &Clocks, new: &Clocks) -> Option<u64> {
    if old.len() != new.len() {
        return None;
    }
    new.iter().try_fold(0u64, |total, (key, t)| {
        total.checked_add(t.checked_sub(*old.get(key)?)?)
    })
}
thread_local! {
    static PREVIOUS:RefCell<Option<Baseline>>=const {RefCell::new(None)};
}
pub(super) fn measure(app: &[u32], cli: &[u32], detail: bool) -> Sample {
    let app = app.iter().copied().collect::<BTreeSet<_>>();
    let cli = cli
        .iter()
        .copied()
        .filter(|pid| !app.contains(pid))
        .collect();
    let next = Baseline {
        now: Instant::now(),
        times: fs::read_to_string("/proc/stat")
            .ok()
            .and_then(|s| ticks(s.lines().next()?)),
        app: app_ticks(&app),
    };
    let mut result = Sample {
        available_mib: available(),
        app_mib: private_mib(&app),
        cli_mib: private_mib(&cli),
        ..Sample::default()
    };
    PREVIOUS.with_borrow_mut(|state| {
        if let Some(old) = state.as_ref() {
            let elapsed = next.now.duration_since(old.now);
            if elapsed < Duration::from_millis(250) {
                return;
            }
            if elapsed <= Duration::from_secs(30)
                && let (Some((old_idle, old_time)), Some((idle, time))) = (old.times, next.times)
                && let Some(capacity) = time.checked_sub(old_time)
            {
                result.cpu = idle
                    .checked_sub(old_idle)
                    .and_then(|v| capacity.checked_sub(v))
                    .and_then(|v| percent(v, capacity));
                result.app_cpu = old
                    .app
                    .as_ref()
                    .zip(next.app.as_ref())
                    .and_then(|(a, b)| app_delta(a, b))
                    .and_then(|v| percent(v, capacity));
            }
        }
        *state = Some(next);
    });
    if detail {
        graphics(&mut result)
    }
    result
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn values_are_bounded_and_overlapping_pids_excluded() {
        let pid = std::process::id();
        let sample = measure(&[pid, pid], &[pid], false);
        assert_eq!(sample.cli_mib, Some(0));
        assert!(sample.available_mib.is_some());
        assert_eq!(sample.cpu, None);
        assert_eq!(measure(&[0], &[], false).app_mib, None);
    }
    #[test]
    fn counters_skip_guest_and_reused_pid() {
        assert_eq!(ticks("cpu 20 0 10 60 4 2 2 2 5 0"), Some((64, 100)));
        assert_eq!(ticks("cpu 1 2 3"), None);
        assert_eq!(
            process_ticks(
                "44 (cmd) worker) S 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20 21 22 23"
            ),
            Some((22, 29))
        );
        assert_eq!(
            app_delta(
                &Clocks::from([((44, 9), 12)]),
                &Clocks::from([((44, 10), 20)])
            ),
            None
        );
    }
}
