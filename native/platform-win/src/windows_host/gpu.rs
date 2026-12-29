//! PDH exposes per-process engine counters. Return one machine utilization
//! statistic, never the instance names. Match memory by the DXGI adapter LUID.
use super::{MAX_WINDOW, MIB, MIN_WINDOW, Sample};
use std::{collections::BTreeMap, time::Instant};
use windows::{
    Win32::{
        Graphics::Dxgi::{CreateDXGIFactory1, DXGI_ADAPTER_FLAG_SOFTWARE, IDXGIFactory1},
        System::Performance::*,
    },
    core::{PCWSTR, w},
};

struct Adapter {
    luid: String,
    bytes: u64,
}
fn largest() -> Option<Adapter> {
    // SAFETY: no external COM pointers. windows-rs owns all interfaces and
    // releases each reference once. No device, context or command queue is created.
    let factory: IDXGIFactory1 = unsafe { CreateDXGIFactory1().ok()? };
    let mut largest: Option<Adapter> = None;
    for i in 0..64 {
        // SAFETY: the live factory returns an owned adapter or enumeration ends.
        let Ok(a) = (unsafe { factory.EnumAdapters1(i) }) else {
            break;
        };
        // SAFETY: the interface is live, the binding allocates the output.
        let Ok(d) = (unsafe { a.GetDesc1() }) else {
            continue;
        };
        let bytes = d.DedicatedVideoMemory as u64;
        if d.Flags & DXGI_ADAPTER_FLAG_SOFTWARE.0 as u32 != 0
            || bytes == 0
            || largest.as_ref().is_some_and(|l| bytes <= l.bytes)
        {
            continue;
        }
        let id = d.AdapterLuid;
        largest = Some(Adapter {
            luid: format!(
                "luid_0x{:08x}_0x{:08x}_phys_0",
                id.HighPart as u32, id.LowPart
            ),
            bytes,
        });
    }
    largest
}
type Counter = PDH_HCOUNTER;
type Row = PDH_FMT_COUNTERVALUE_ITEM_W;
fn counter(handle: PDH_HQUERY, name: PCWSTR) -> Option<Counter> {
    let mut c = Counter::default();
    // SAFETY: the only callers pass literal, null-terminated English paths and
    // an open PDH query. Its counters are automatically closed with the query.
    let status = unsafe { PdhAddEnglishCounterW(handle, name, 0, &mut c) };
    (status == 0 && !c.is_invalid()).then_some(c)
}
fn read(c: Counter, mut visit: impl FnMut(&str, f64)) -> Option<()> {
    let (mut bytes, mut count) = (0, 0);
    // SAFETY: first call only requests the size of the array and its strings.
    let required =
        unsafe { PdhGetFormattedCounterArrayW(c, PDH_FMT_DOUBLE, &mut bytes, &mut count, None) };
    if required != PDH_MORE_DATA || bytes == 0 || bytes > 8 * 1024 * 1024 {
        return None;
    }
    let cap = bytes as usize;
    let mut data = vec![0u64; cap.div_ceil(8)];
    // SAFETY: initialized storage is aligned for Row on Win64 and holds
    // at least the requested byte count. No pointer escapes this call.
    let status = unsafe {
        PdhGetFormattedCounterArrayW(
            c,
            PDH_FMT_DOUBLE,
            &mut bytes,
            &mut count,
            Some(data.as_mut_ptr().cast()),
        )
    };
    if status != 0 || bytes as usize > cap || count == 0 || count as usize > cap / size_of::<Row>()
    {
        return None;
    }
    let rows_end = count as usize * size_of::<Row>();
    // SAFETY: the returned chars are read only inside the initialized u64
    // allocation. Pointer offsets are checked before following any string.
    let utf16 = unsafe { std::slice::from_raw_parts(data.as_ptr().cast::<u16>(), cap / 2) };
    for i in 0..count as usize {
        // SAFETY: row count and storage bound were checked. Row is Copy and
        // contains only integers, a raw pointer and a C union.
        let row = unsafe { data.as_ptr().cast::<Row>().add(i).read_unaligned() };
        if !matches!(
            row.FmtValue.CStatus,
            PDH_CSTATUS_VALID_DATA | PDH_CSTATUS_NEW_DATA
        ) {
            continue;
        }
        let pos = (row.szName.0 as usize).checked_sub(data.as_ptr() as usize)?;
        if pos < rows_end || pos % 2 != 0 {
            return None;
        }
        let chars = utf16.get(pos / 2..)?;
        let end = chars.iter().take(1024).position(|&s| s == 0)?;
        // SAFETY: PDH_FMT_DOUBLE and successful item status select this variant.
        let value = unsafe { row.FmtValue.Anonymous.doubleValue };
        if value.is_finite() && value >= 0. {
            visit(&String::from_utf16(&chars[..end]).ok()?, value);
        }
    }
    Some(())
}

#[derive(Default)]
struct Engines(BTreeMap<String, f64>);
impl Engines {
    fn add(&mut self, name: &str, value: f64) {
        let Some((_, adapter)) = name.split_once("_luid_") else {
            return;
        };
        let Some((id, _)) = adapter.split_once("_engtype_") else {
            return;
        };
        if id.contains("_phys_") && id.contains("_eng_") {
            *self.0.entry(id.to_owned()).or_default() += value;
        }
    }
    fn busiest(self) -> Option<u32> {
        self.0
            .into_values()
            .map(|v| v.round().min(100.) as u32)
            .max()
    }
}
impl Adapter {
    fn usage(&self, name: &str, value: f64) -> Option<(u64, u64)> {
        if !self.luid.eq_ignore_ascii_case(name) || value > self.bytes as f64 {
            return None;
        }
        let used = value as u64;
        Some((used.div_ceil(MIB), (self.bytes - used) / MIB))
    }
}
pub(super) struct Query {
    handle: PDH_HQUERY,
    engines: Option<Counter>,
    memory: Option<Counter>,
    adapter: Option<Adapter>,
    last: Option<Instant>,
}
impl Drop for Query {
    fn drop(&mut self) {
        // SAFETY: this query is thread-local. Its only counters are private
        // and cannot be read after the owner is dropped.
        unsafe {
            let _ = PdhCloseQuery(self.handle);
        }
    }
}
impl Query {
    pub(super) fn open() -> Option<Self> {
        let mut h = PDH_HQUERY::default();
        // SAFETY: a null data source selects current system counters. The
        // out-pointer lives through the call and is consumed on success only.
        if unsafe { PdhOpenQueryW(PCWSTR::null(), 0, &mut h) } != 0 || h.is_invalid() {
            return None;
        }
        let q = Self {
            handle: h,
            engines: counter(h, w!(r"\GPU Engine(*)\Utilization Percentage")),
            memory: counter(h, w!(r"\GPU Adapter Memory(*)\Dedicated Usage")),
            adapter: largest(),
            last: None,
        };
        (q.engines.is_some() || q.memory.is_some()).then_some(q)
    }
    pub(super) fn populate(&mut self, s: &mut Sample) -> bool {
        let now = Instant::now();
        let elapsed = self.last.map(|previous| now.duration_since(previous));
        if elapsed.is_some_and(|d| d < MIN_WINDOW) {
            return true;
        }
        // SAFETY: the query is live on this thread. Failure invalidates it.
        if unsafe { PdhCollectQueryData(self.handle) } != 0 {
            return false;
        }
        self.last = Some(now);
        if let Some(c) = self.engines
            && elapsed.is_some_and(|d| d <= MAX_WINDOW)
        {
            let mut engines = Engines::default();
            if read(c, |name, v| engines.add(name, v)).is_some() {
                s.gpu = engines.busiest();
            }
        }
        if let (Some(c), Some(a)) = (self.memory, self.adapter.as_ref()) {
            let mut usage = None;
            if read(c, |name, v| {
                if let Some(pair) = a.usage(name, v) {
                    usage = Some(pair)
                }
            })
            .is_some()
                && let Some((used, free)) = usage
            {
                s.vram_mib = Some(used);
                s.vram_free_mib = Some(free);
            }
        }
        true
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn sum_processes_per_engine_then_take_peak() {
        let mut e = Engines::default();
        e.add("pid_2_luid_0_phys_0_eng_1_engtype_3D", 35.);
        e.add("pid_3_luid_0_phys_0_eng_1_engtype_3D", 40.);
        e.add("pid_3_luid_1_phys_0_eng_1_engtype_3D", 59.);
        e.add("pid_3_luid_0_phys_0_eng_2_engtype_Copy", 50.);
        assert_eq!(e.busiest(), Some(75));
        assert_eq!(Engines::default().busiest(), None);
    }
    #[test]
    fn vram_never_pools_unrelated_adapters() {
        let a = Adapter {
            luid: "luid_0_phys_0".into(),
            bytes: 4096 * MIB,
        };
        assert_eq!(a.usage("luid_0_phys_1", 10.), None);
        assert_eq!(a.usage("luid_0_phys_0", (8192 * MIB) as f64), None);
        assert_eq!(a.usage("LUID_0_phys_0", 1.), Some((1, 4095)));
    }
    #[test]
    fn monitor_releases_hardware_counters() {
        let mut sampler = super::super::Sampler::default();
        let s = sampler.sample(&[], &[], true);
        assert_eq!(s.gpu, None);
        assert_eq!(s.vram_mib.is_some(), s.vram_free_mib.is_some());
        let s = sampler.sample(&[], &[], false);
        assert!(sampler.graphics.is_none());
        assert_eq!(s.vram_mib, None);
    }
}
