//! Native Windows and Linux release entry point. The offline board has no script host.
#![deny(unsafe_code)]
#[cfg(all(windows, not(feature = "native-service")))]
mod bootstrap;
#[cfg(windows)]
mod package;
#[cfg(all(target_os = "linux", feature = "native-service"))]
#[path = "linux.rs"]
#[allow(unsafe_code)]
mod package;
#[cfg(all(target_os = "linux", feature = "native-service"))]
mod system {
    // Existing profiles require explicit "migrate" subcommands on Linux.
    pub fn consent() -> bool {
        false
    }
}
#[cfg(all(any(windows, target_os = "linux"), feature = "native-service"))]
mod portable;
#[cfg(any(windows, all(target_os = "linux", feature = "native-service")))]
mod profile;
#[cfg(windows)]
#[allow(unsafe_code)]
mod system;

const VERSION: &str = env!("DD_CONTROL_VERSION");
type Result<T> = std::result::Result<T, &'static str>;

#[cfg(windows)]
fn main() {
    #[cfg(feature = "native-service")]
    system::isolate_stdio();
    #[cfg(feature = "native-service")]
    let launched = portable::launch();
    #[cfg(not(feature = "native-service"))]
    let launched = bootstrap::launch();
    let code = match launched {
        Ok(n) => n,
        Err(reason) => {
            eprintln!("DayDream {VERSION} · {reason}");
            system::show_error(reason);
            6
        }
    };
    std::process::exit(code)
}
#[cfg(all(target_os = "linux", feature = "native-service"))]
fn main() {
    let status = package::init()
        .and_then(|_| portable::launch())
        .unwrap_or_else(|err| {
            eprintln!("DayDream {VERSION} · {err}");
            6
        });
    std::process::exit(status)
}
#[cfg(all(target_os = "linux", not(feature = "native-service")))]
fn main() {
    eprintln!("Build the Linux launcher with --features native-service");
    std::process::exit(2)
}
#[cfg(not(any(windows, target_os = "linux")))]
fn main() {
    eprintln!("DayDream {VERSION} requires Windows x64 or Linux x86-64");
    std::process::exit(2)
}
