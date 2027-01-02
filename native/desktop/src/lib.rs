//! M1 local echo, M2 observer and M3 authenticated desktop workbench.
//! The daemon owns sessions, validates actions and retains the write journal.
#![deny(unsafe_op_in_unsafe_fn)]
#[cfg(windows)]
mod access;
#[cfg(windows)]
mod draw;
#[cfg(windows)]
mod ime;
mod layouts;
#[cfg(target_os = "linux")]
mod linux;
#[cfg(any(windows, test))]
#[cfg_attr(all(test, target_os = "linux"), allow(dead_code))] // Win32 layout fixtures
mod live;
#[cfg(any(windows, test))]
#[cfg_attr(all(test, target_os = "linux"), allow(dead_code))]
mod model;
#[cfg(windows)]
mod outline;
mod prefs;
#[cfg(windows)]
mod probe;
#[cfg(windows)]
mod scene;
#[cfg(windows)]
mod shell;
#[cfg(any(windows, target_os = "linux"))]
mod standalone;
mod wiring;
mod work;

/// Starts the application, or runs a hidden rendering check with --self-check.
pub fn start() {
    #[cfg(target_os = "linux")]
    linux::start();
    #[cfg(windows)]
    if std::env::args_os()
        .nth(1)
        .is_some_and(|op| op == "--standalone-check")
    {
        match standalone::check() {
            Ok(summary) => println!("{summary}"),
            Err(_) => std::process::exit(2),
        }
        return;
    }
    #[cfg(windows)]
    if standalone::active() && std::env::args_os().len() > 3 {
        std::process::exit(2)
    }
    #[cfg(windows)]
    if let Err(error) = shell::run(std::env::args_os().any(|a| a == "--self-check")) {
        eprintln!("DayDream native preview: {error}");
        std::process::exit(1)
    }
    #[cfg(windows)]
    if let Some((folder, id)) = standalone::HANDOFF.get() {
        use std::io::Write;
        let mut out = std::io::stdout().lock();
        if writeln!(out, "{folder}\n{id}")
            .and_then(|_| out.flush())
            .is_err()
        {
            std::process::exit(2)
        }
        std::process::exit(42)
    }
    #[cfg(not(any(windows, target_os = "linux")))]
    eprintln!("This preview requires Windows x64 or Linux x86-64.");
}
