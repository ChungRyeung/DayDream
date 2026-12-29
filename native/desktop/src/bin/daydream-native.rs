//! Window-only entry point. Use daydream-preview for console measurements.
#![cfg_attr(windows, windows_subsystem = "windows")]
#![forbid(unsafe_code)]
fn main() {
    daydream_preview::start()
}
