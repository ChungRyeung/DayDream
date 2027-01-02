//! One authorized request, no retry, no implicit publication on EOF.
#![forbid(unsafe_code)]

fn main() -> std::process::ExitCode {
    std::process::ExitCode::from(dd_effects::run().err().unwrap_or(0))
}
