//! One private admission per local request. Never read HTTP data or connect.
#![forbid(unsafe_code)]

use std::process::ExitCode;

fn main() -> ExitCode {
    let args = std::env::args().skip(1).collect::<Vec<_>>();
    if args.len() == 1 && matches!(args[0].as_str(), "preflight" | "asset-preflight") {
        return match dd_owner::preflight(args[0] == "asset-preflight") {
            Ok(lines) => {
                println!("{lines}");
                ExitCode::SUCCESS
            }
            Err(code) => ExitCode::from(code),
        };
    }
    let Some(result) = dd_owner::admit(&args) else {
        return ExitCode::FAILURE;
    };
    println!("M6OWNER1\n{result}");
    ExitCode::SUCCESS
}
