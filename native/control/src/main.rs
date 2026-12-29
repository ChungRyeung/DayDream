//! Windows x64 release entry point. The offline board has no script host.
#![deny(unsafe_code)]
#[cfg(all(windows, not(feature = "native-service")))]
mod bootstrap;
#[cfg(windows)]
mod package;
#[cfg(all(windows, feature = "native-service"))]
mod portable;
#[cfg(windows)]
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
#[cfg(not(windows))]
fn main() {
    eprintln!("DayDream {VERSION} requires Windows x64");
    std::process::exit(2)
}
