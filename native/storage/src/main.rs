//! Private SQLite storage host for isolated M7 profiles.
#![forbid(unsafe_code)]
#[cfg(any(windows, target_os = "linux"))]
fn main() {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if !args.is_empty() {
        if args.first().is_none_or(|s| s != "--cutover") || !dd_storage::command(&args[1..]) {
            std::process::exit(42);
        }
        return;
    }
    if dd_storage::serve().is_err() {
        std::process::exit(41)
    }
}
#[cfg(not(any(windows, target_os = "linux")))]
fn main() {
    std::process::exit(41)
}
