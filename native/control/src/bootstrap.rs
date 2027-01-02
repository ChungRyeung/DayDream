use crate::{
    Result, VERSION,
    package::{NATIVE, RUNTIME, Release, Scope},
    profile::{Profile, directory, status},
    system,
};
use std::{
    env,
    ffi::{OsStr, OsString},
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

const BAD: &str = "INVALID_COMMAND";
const HELP: &str = "DayDream.exe [--project <folder>]
DayDream.exe doctor | --version | check <folder>
DayDream.exe migrate status|inspect|prepare|verify|activate|rollback
DayDream.exe [--enable-automation [--enable-webhook]] workbench [folder]
DayDream.exe cli <command> [arguments]
DayDream.exe tui | web | down | recovery
DayDream.exe install <new absolute directory>";

#[derive(Default)]
struct Handoff {
    folder: Option<PathBuf>,
    draft: Option<String>,
}
fn handoff(bytes: Vec<u8>) -> Result<Handoff> {
    let text = String::from_utf8(bytes).map_err(|_| BAD)?;
    let mut lines = text.lines();
    let raw = lines.next().unwrap_or("");
    let draft = lines.next().unwrap_or("");
    if lines.next().is_some() || draft.len() > 32 || !draft.bytes().all(|b| b.is_ascii_digit()) {
        return Err(BAD);
    }
    let folder = if raw.is_empty() {
        None
    } else {
        if !Path::new(raw).is_absolute() {
            return Err(BAD);
        }
        Some(directory(OsStr::new(raw))?)
    };
    Ok(Handoff {
        folder,
        draft: (!draft.is_empty()).then(|| draft.to_owned()),
    })
}
fn editor(release: &Release, path: Option<&OsStr>, check: bool) -> Result<i32> {
    if !check {
        system::board()
    }
    release.verify(Scope::Board)?;
    let mut child = Command::new(release.root.join(NATIVE));
    child
        .current_dir(&release.root)
        .stdin(Stdio::null())
        .arg(if check {
            "--standalone-check"
        } else {
            "--standalone"
        });
    if let Some(arg) = path {
        child.arg(directory(arg)?);
    }
    if check {
        return status(&mut child);
    }
    let out = child.output().map_err(|_| "DESKTOP_START_FAILED")?;
    match out.status.code() {
        Some(0) => Ok(0),
        Some(42) => app(
            release,
            &["native".into()],
            handoff(out.stdout)?,
            Background::Off,
            true,
        ),
        _ => Err("DESKTOP_FAILED"),
    }
}
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Background {
    Off,
    Local,
    Webhook,
}
fn background(raw: &[OsString]) -> (Background, &[OsString]) {
    if raw.first().is_some_and(|v| v == "--enable-automation") {
        if raw.get(1).is_some_and(|v| v == "--enable-webhook") {
            (Background::Webhook, &raw[2..])
        } else {
            (Background::Local, &raw[1..])
        }
    } else {
        (Background::Off, raw)
    }
}
fn app(
    release: &Release,
    args: &[OsString],
    handover: Handoff,
    automation: Background,
    interactive: bool,
) -> Result<i32> {
    release.verify(Scope::Full)?;
    let profile = Profile::new()?;
    let generation = profile.ready(release, interactive)?;
    let mut cmd = Command::new(release.root.join(RUNTIME));
    cmd.arg(release.root.join("cli/main.ts")).args(args);
    for (name, _) in env::vars_os() {
        let n = name.to_string_lossy().to_ascii_uppercase();
        if n.starts_with("NODE_")
            || n.starts_with("DAYDREAM_M")
            || n.starts_with("AC_REMOTE_")
            || matches!(
                n.as_str(),
                "AC_STUDIO_PREVIEW" | "AC_BOT_WEBHOOK" | "OPENSSL_CONF" | "NODE_PATH"
            )
        {
            cmd.env_remove(name);
        }
    }
    cmd.env("AC_HOME", &profile.home)
        .env("AC_EDITION", "full")
        .env("DAYDREAM_M9", "1")
        .env("DAYDREAM_M9_GENERATION", generation);
    if automation != Background::Off {
        cmd.env("DAYDREAM_M9_AUTOMATION", "1");
    }
    if automation == Background::Webhook {
        cmd.env("AC_BOT_WEBHOOK", "1");
    }
    if let Some(folder) = handover.folder {
        cmd.env("DAYDREAM_M9_PROJECT", folder);
    }
    if let Some(draft) = handover.draft {
        cmd.env("DAYDREAM_M9_DRAFT", draft);
    }
    let code = status(&mut cmd)?;
    if interactive && code != 0 {
        return Err("WORKBENCH_BLOCKED");
    }
    Ok(code)
}
pub fn launch() -> Result<i32> {
    let raw = env::args_os().skip(1).collect::<Vec<_>>();
    let (enable, args) = background(&raw);
    let name = args
        .first()
        .map(|v| v.to_str().ok_or(BAD))
        .transpose()?
        .unwrap_or("");
    if enable != Background::Off
        && !(name == "workbench" || name == "cli" && args.get(1).is_some_and(|x| x == "up"))
    {
        return Err(BAD);
    }
    let release = Release::load()?;
    match (name, args.len()) {
        ("cli", 2) if args[1] == "--version" => {
            println!("DayDream {VERSION}");
            Ok(0)
        }
        ("--version" | "version", 1) => {
            println!("DayDream {VERSION}");
            Ok(0)
        }
        ("--help" | "help", 1) => {
            println!("{HELP}");
            Ok(0)
        }
        ("doctor", 1) => {
            let n = release.verify(Scope::Full)?;
            println!(r#"{{"version":"{VERSION}","engine":"M9","files":{n},"verified":true}}"#);
            Ok(0)
        }
        ("install", 2) => {
            release.install(Path::new(&args[1]))?;
            println!("DayDream {VERSION}");
            Ok(0)
        }
        ("migrate", 2 | 3) => {
            let action = args[1].to_str().ok_or(BAD)?;
            let scope = if matches!(action, "activate" | "prepare") {
                Scope::Full
            } else {
                Scope::Storage
            };
            release.verify(scope)?;
            let expected = args.get(2).map(|s| s.to_str().ok_or(BAD)).transpose()?;
            Profile::new()?.probe(&release, action, expected, true)?;
            Ok(0)
        }
        ("", 0) => editor(&release, None, false),
        ("--project" | "check", 2) => editor(&release, Some(&args[1]), name == "check"),
        ("workbench", 1 | 2) => {
            let folder = args.get(1).map(|a| directory(a)).transpose()?;
            app(
                &release,
                &["native".into()],
                Handoff {
                    folder,
                    draft: None,
                },
                enable,
                false,
            )
        }
        ("cli", _) => app(&release, &args[1..], Handoff::default(), enable, false),
        ("web" | "tui" | "down" | "recovery", _) => {
            let mut a = args.to_owned();
            a[0] = match name {
                "web" => "ui",
                "recovery" => "native-recovery",
                other => other,
            }
            .into();
            app(&release, &a, Handoff::default(), Background::Off, false)
        }
        _ => {
            eprintln!("{HELP}");
            Ok(2)
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn webhook_needs_both_explicit_flags() {
        let args = [
            "--enable-automation".into(),
            "--enable-webhook".into(),
            "workbench".into(),
        ];
        assert_eq!(background(&args).0, Background::Webhook);
        assert_eq!(background(&args[1..]).0, Background::Off);
        assert_eq!(background(&args[..1]).0, Background::Local);
    }
    #[test]
    fn draft_arguments_are_only_data() {
        for item in ["relative\n1", "x\n1\n2", "\n../folder", "\n12&run", "\n-10"] {
            assert!(handoff(item.as_bytes().to_vec()).is_err());
        }
        assert_eq!(
            handoff(b"\n42\n".to_vec()).unwrap().draft.as_deref(),
            Some("42")
        );
    }
}
