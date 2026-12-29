//! Offline rendering smoke check. Hidden draws are not visible frame timings.
use crate::{
    draw::Painter,
    model::{Action, Preview},
    scene,
};
use std::time::Instant;
use windows::{
    Win32::{
        Foundation::{E_FAIL, FILETIME, HWND},
        System::{
            ProcessStatus::{GetProcessMemoryInfo, PROCESS_MEMORY_COUNTERS_EX2},
            Threading::{GetCurrentProcess, GetProcessTimes},
        },
        UI::WindowsAndMessaging::{
            DispatchMessageW, GetMessageW, KillTimer, MSG, SetTimer, WM_TIMER,
        },
    },
    core::{Error, Result},
};

fn memory() -> Option<usize> {
    let mut counters = PROCESS_MEMORY_COUNTERS_EX2::default();
    let bytes = size_of::<PROCESS_MEMORY_COUNTERS_EX2>() as u32;
    // SAFETY: counters is aligned and writable for exactly bytes bytes.
    // GetCurrentProcess returns a borrowed pseudo-handle, never another PID.
    unsafe {
        GetProcessMemoryInfo(GetCurrentProcess(), (&raw mut counters).cast(), bytes).ok()?;
    }
    Some(counters.PrivateWorkingSetSize)
}

fn cpu_ticks() -> Result<u64> {
    let [mut created, mut exited, mut kernel, mut user] = [FILETIME::default(); 4];
    // SAFETY: all four FILETIMEs are separate writable local values.
    unsafe {
        GetProcessTimes(
            GetCurrentProcess(),
            &mut created,
            &mut exited,
            &mut kernel,
            &mut user,
        )?;
    }
    let ticks = |f: FILETIME| (u64::from(f.dwHighDateTime) << 32) + u64::from(f.dwLowDateTime);
    Ok(ticks(kernel) + ticks(user))
}

fn wait_for_timer(hwnd: HWND, ms: u32) -> Result<()> {
    const IDLE: usize = 701;
    // SAFETY: the timer belongs to our own hidden preview window. Dispatch
    // messages normally, stopping at one timer event instead of polling.
    unsafe {
        if SetTimer(Some(hwnd), IDLE, ms, None) == 0 {
            return Err(Error::from_thread());
        }
        let mut msg = MSG::default();
        let result = loop {
            if GetMessageW(&mut msg, None, 0, 0).0 <= 0 {
                break Err(Error::new(E_FAIL, "Idle run interrupted"));
            }
            if msg.hwnd == hwnd && msg.message == WM_TIMER && msg.wParam.0 == IDLE {
                break Ok(());
            }
            DispatchMessageW(&msg);
        };
        let _ = KillTimer(Some(hwnd), IDLE);
        result
    }
}
pub(crate) fn idle(hwnd: HWND) -> Result<()> {
    wait_for_timer(hwnd, 60_000)?;
    let before = memory().ok_or_else(Error::from_thread)?;
    let start = Instant::now();
    let ticks = cpu_ticks()?;
    wait_for_timer(hwnd, 300_000)?;
    let cpu = cpu_ticks()?.saturating_sub(ticks);
    let elapsed = start.elapsed().as_millis();
    let after = memory().ok_or_else(Error::from_thread)?;
    println!(
        r#"{{"hidden":true,"panes":4,"warmupMs":60000,"elapsedMs":{elapsed},"cpu100ns":{cpu},"privateBytesBefore":{before},"privateBytesAfter":{after}}}"#
    );
    Ok(())
}

pub(crate) fn sample(
    view: &mut Preview,
    hwnd: HWND,
    width: u32,
    height: u32,
    dpi: u32,
) -> Result<()> {
    let mut target = Painter::new(hwnd, width, height, dpi)?;
    scene::paint(&target, view)?;
    // Exercise changing scale and recreating a lost target without switching
    // monitor configuration or generating messages for the user's keyboard.
    for factor in [96, 144, 192, dpi] {
        target.resize(width, height, factor)?;
        view.layout(
            width as f32 * 96. / factor as f32,
            height as f32 * 96. / factor as f32,
        );
        scene::paint(&target, view)?;
    }
    drop(target);
    let target = Painter::new(hwnd, width, height, dpi)?;
    view.apply(Action::Density);
    for n in [1, 4, 8] {
        view.apply(Action::Count(n));
        view.apply(Action::Replay);
        let mut frames = [0u128; 40];
        for us in &mut frames {
            let now = Instant::now();
            view.tick();
            scene::paint(&target, view)?;
            *us = now.elapsed().as_micros();
        }
        if view.replaying
            || view.step != 40
            || !view.panes[..n]
                .iter()
                .all(|pane| pane.lines.join("").contains("#40"))
        {
            return Err(Error::new(E_FAIL, "Unexpected final VT frame"));
        }
        frames.sort_unstable();
        let private = memory()
            .map(|v| v.to_string())
            .unwrap_or_else(|| "null".to_owned());
        let cells: usize = view.panes[..n]
            .iter()
            .map(|pane| {
                let (r, c) = pane.terminal.screen().size();
                r as usize * c as usize
            })
            .sum();
        println!(
            r#"{{"hidden":true,"panes":{n},"width":{width},"height":{height},"dpi":{dpi},"steps":40,"visibleCells":{cells},"privateWorkingSetBytes":{private},"renderP95us":{}}}"#,
            frames[37]
        );
    }
    Ok(())
}
