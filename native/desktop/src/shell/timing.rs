//! Explicit, short compositor timing check for the synthetic M1 window only.
//! No desktop screenshots, global input, focus changes or external sessions.
use super::*;
use std::time::Instant;
use windows::Win32::{Foundation::E_FAIL, Graphics::Dwm::DwmFlush};

pub(super) fn sample(hwnd: HWND, edit: HWND) -> Result<()> {
    let mut input = [0u128; 40];
    let mut split = [0u128; 40];
    let fail = || Error::new(E_FAIL, "M1 local draw check failed");
    // SAFETY: top-level and EDIT handles are owned by this thread. All borrows
    // are released before UpdateWindow enters the window procedure.
    unsafe {
        let _ = ShowWindow(hwnd, SW_SHOWNOACTIVATE);
        with_window(|app| app.action(hwnd, Action::Density));
        UpdateWindow(hwnd).ok()?;
        DwmFlush()?;
        for (index, elapsed) in input.iter_mut().enumerate() {
            let start = Instant::now();
            SetWindowTextW(edit, w!("한글 · local echo"))?;
            with_window(|app| app.submit(hwnd));
            UpdateWindow(hwnd).ok()?;
            DwmFlush()?;
            *elapsed = start.elapsed().as_micros();
            if with_window(|app| app.view.panes[app.view.selected].edits) != Some(index + 1) {
                return Err(fail());
            }
        }
        // Discard the device-dependent target before the next real paint.
        with_window(|app| {
            app.painter = None;
            app.redraw(hwnd)
        });
        UpdateWindow(hwnd).ok()?;
        DwmFlush()?;
        if with_window(|app| app.painter.is_some()) != Some(true) {
            return Err(fail());
        }
        let mut prev = Instant::now();
        for (i, elapsed) in split.iter_mut().enumerate() {
            with_window(|app| {
                app.view.drag(app.view.width * (0.34 + i as f32 * 0.005));
                app.layout(hwnd)?;
                app.redraw(hwnd);
                Ok::<(), Error>(())
            })
            .ok_or_else(fail)??;
            UpdateWindow(hwnd).ok()?;
            DwmFlush()?;
            let now = Instant::now();
            *elapsed = (now - prev).as_micros();
            prev = now;
        }
    }
    input.sort_unstable();
    split.sort_unstable();
    println!(
        r#"{{"synthetic":true,"frames":40,"inputToFlushP95us":{},"splitIntervalP95us":{},"recreated":true}}"#,
        input[37], split[37]
    );
    Ok(())
}
