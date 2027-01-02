//! DDJ6 private process host. Arguments and caller secrets never enter argv.
#![forbid(unsafe_code)]
use std::process::ExitCode;

fn main() -> ExitCode {
    ExitCode::from(dd_job::run())
}
