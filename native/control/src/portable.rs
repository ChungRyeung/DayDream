//! No scripting host. The CLI, workbench and local HTTP owner all pin the
//! same release payload, storage profile and service executable.
#[cfg(windows)]
use crate::system;
use crate::{
    Result, VERSION,
    package::{self, NATIVE, Release, Scope},
    profile::{Profile, directory, status},
};
use std::{
    env,
    ffi::OsStr,
    fs,
    io::{self, Read, Write},
    path::Path,
    process::{Command, Stdio},
};

mod terminal;
mod tty;
const BAD: &str = "INVALID_COMMAND";
const HELP: &str = r#"DayDream.exe [--project <folder>]
DayDream.exe workbench [folder] [--run ID]
DayDream.exe --version | doctor | check <folder> | install <new absolute directory>
DayDream.exe migrate status|inspect|prepare|verify|activate|rollback [generation]
DayDream.exe serve | up | down | info | tui
DayDream.exe ls [--all] [--watch] | watch RUN [--context] | request KEY | outbox list
DayDream.exe flow run FILE [--preview|--watch] | live RUN | bot ls
DayDream.exe context RUN [--pin TEXT [--hours N] | --forget KEY | --exclude KEY | --withdraw KEY]
DayDream.exe send RUN TEXT [--next] | targets RUN | decision RUN
TUI: arrows move, Tab switches panes, A answers, C checks, T targets, R refreshes, Q quits.
DayDream.exe run|preview <graph.json|-> | list | status RUN | cancel RUN | auto RUN
DayDream.exe rewind RUN NODE ATTEMPT | models PROVIDER
DayDream.exe team RUN status|log|pause|resume | team RUN history NODE | team RUN stop ID
DayDream.exe team RUN consult SOURCE TARGET[,TARGET...] TEXT SOURCE_ATTEMPT
DayDream.exe team RUN post|assign|relay|clear SOURCE TARGET TEXT SOURCE_ATTEMPT TARGET_ATTEMPT
DayDream.exe team RUN show SEQ
DayDream.exe review changes|list|backup RUN | review export RUN NEW_DIR
DayDream.exe review projects [folder DIR [DRAFT_ID] | pin RUN NODE | get KEY | forget KEY]
DayDream.exe review fileset DIR plan move|binary|remove SOURCE TARGET
DayDream.exe review fileset DIR apply move|binary|remove SOURCE TARGET TICKET
DayDream.exe review fileset DIR list | inspect ID | undo ID STAMP  (for remove, TARGET is "")
DayDream.exe review backups [find QUERY all|due | rule STAMP DAYS WARN CAP]
DayDream.exe review backups pin|unpin|schedule|cancel|retire|cleanup RUN RECEIPT STAMP
DayDream.exe review files RUN NODE | review diff RUN STAMP FILE
DayDream.exe review stage RUN NODE ATTEMPT STAMP move|remove|restore FILE [TARGET]
DayDream.exe review move-plan RUN NODE ATTEMPT STAMP FROM TO
DayDream.exe review stage RUN NODE ATTEMPT STAMP move-tree FROM TO
DayDream.exe review select|undo RUN STAMP PATHS | review revise RUN STAMP NODE TEXT
DayDream.exe review series RUN IDS | review note RUN IDS STAMP checked|changes_requested TEXT
DayDream.exe events|graph RUN | subflow list | subflow save NAME FILE | subflow show|inspect NAME VERSION
DayDream.exe session list | session show|points|close|archive|reopen RUN
DayDream.exe session preview|fork|next|queue|checkpoint RUN TEXT | session restore RUN POINT TEXT
DayDream.exe session pin RUN TEXT HOURS | session unpin|include|exclude|dequeue RUN KEY
DayDream.exe library list | library capture NAME RUN | library save NAME FILE | library show|run VERSION
DayDream.exe legacy list | legacy preview|resume OLD_ID [TEXT]
DayDream.exe git list RUN | git compare RUN SOURCE FILE | git take RUN NODE SOURCE FILE ATTEMPT
DayDream.exe hook list RUN NODE | hook preview RUN NODE NAME | hook run RUN NODE NAME TICKET
DayDream.exe jobs|jobstop RUN | post RUN python|pytest|cargo|node|vitest
DayDream.exe usage dashboard [TAB PERIOD METRIC PROVIDER MODEL ROLE SCOPE RUN FROM TO]
DayDream.exe usage sync codex|claude|ollama
DayDream.exe usage budget get RUN NODE | usage budget set RUN NODE REV LIMIT_USD INPUT_PER_M OUTPUT_PER_M
DayDream.exe usage budget reconcile RUN NODE REV HOLD VERIFIED_USD
DayDream.exe usage routes PROJECT_FOLDER plan|code|test|review
DayDream.exe usage snapshot RUN SAMPLE_NUMBER
DayDream.exe resource bundles [PROJECT] | resource bundle PATH
DayDream.exe resource plugin-add KIND NAME PATH DIGEST MANIFEST MANIFEST_DIGEST
DayDream.exe resource audit|disable|enable KIND NAME@HASH
DayDream.exe quote RUN NODE ATTEMPT | paid RUN NODE TICKET ATTEMPT
DayDream.exe resource discover [PROJECT] | inspect PATH | add KIND NAME PATH DIGEST | show KIND NAME | remove KIND NAME | list
DayDream.exe task|launch|terminal|stop|retry|generate RUN NODE ATTEMPT
DayDream.exe input|complete|propose|question|answer RUN NODE TEXT ATTEMPT
DayDream.exe resize RUN NODE COLS ROWS ATTEMPT
DayDream.exe check RUN NODE cargo|python|pytest|node|vitest ATTEMPT
DayDream.exe candidates RUN | candidate RUN GROUP [PATH] | choose RUN GROUP DIGEST
DayDream.exe check RUN NODE TOOL GROUP ATTEMPT
DayDream.exe files RUN | read RUN [NODE] PATH | edit RUN NODE PATH TEXT ATTEMPT
DayDream.exe diff RUN | apply RUN DIGEST | undo RUN | recover RUN
DayDream.exe history | bots | automation | usage | skills | devices | receipts
DayDream.exe bot create NAME <graph.json|-> | run NAME | memory NAME TEXT
DayDream.exe bot mode NAME local|manual | event NAME EVENT_ID
DayDream.exe bot every NAME MINUTES | cron NAME "SCHEDULE" TIMEZONE | pause NAME | remove NAME
DayDream.exe bot policy NAME always|changed DAILY_LIMIT TIMEZONE | resume NAME | history NAME
DayDream.exe bot schedule-review NAME | schedule-approve NAME DIGEST
DayDream.exe bot webhook NAME EVENT OWNER/REPO REPO_ID ACTOR_ID | webhook NAME off
DayDream.exe bot legacy list | legacy inspect KIND ID NAME TEMPLATE | legacy import KIND ID NAME TEMPLATE DIGEST
DayDream.exe mobile enable https://HOST [OLD_DEVICE_ID] | legacy | pair | confirm CODE | status | revoke [DEVICE] | disable
DayDream.exe mobile share RUN view|answer|review|approve|undo|control|workflow|decide|full [DEVICE] | unshare [RUN DEVICE]
DayDream.exe mobile manage NAME view|run|manage [DEVICE] | unmanage [NAME DEVICE]
Use TEXT = - to read UTF-8 from stdin. Inputs are sent exactly once.
DayDream.exe cli <operation> [arguments] also accepts native operations."#;

fn editor(
    release: &Release,
    path: Option<&str>,
    run: Option<&str>,
    workbench: bool,
    check: bool,
) -> Result<i32> {
    #[cfg(windows)]
    if !check {
        system::board();
    }
    release.verify(if check { Scope::Board } else { Scope::Full })?;
    let mut child = Command::new(release.root.join(NATIVE));
    child
        .current_dir(&release.root)
        .stdin(Stdio::null())
        .env_remove("DD_OPEN_RUN")
        .env_remove("DD_WORKBENCH")
        .env("DD_NATIVE_CORE", "1")
        .arg(if check {
            "--standalone-check"
        } else {
            "--standalone"
        });
    if let Some(p) = path {
        child.arg(directory(OsStr::new(p))?);
    }
    if workbench {
        let profile = Profile::new()?;
        profile.ready(release, true)?;
        child.env("AC_HOME", &profile.home);
        if let Some(id) = run {
            if id.is_empty()
                || id.len() > 256
                || !id
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"._:-".contains(&b))
            {
                return Err(BAD);
            }
            child.env("DD_OPEN_RUN", id);
        } else if path.is_none() {
            child.env("DD_WORKBENCH", "1");
        }
    }
    let code = status(&mut child)?;
    if code != 0 && !check {
        return Err("DESKTOP_FAILED");
    }
    Ok(code)
}

const LIMIT: u64 = 1024 * 1024;
fn text(input: impl Read) -> Result<String> {
    let mut raw = String::new();
    input
        .take(LIMIT + 1)
        .read_to_string(&mut raw)
        .map_err(|_| "INVALID_UTF8")?;
    if raw.len() as u64 > LIMIT || raw.contains('\0') {
        return Err("INPUT_TOO_LARGE_OR_BINARY");
    }
    Ok(raw)
}
fn graph(source: &str) -> Result<String> {
    let raw = if source == "-" {
        text(io::stdin().lock())?
    } else {
        let path = std::path::absolute(source).map_err(|_| "INVALID_GRAPH")?;
        package::check_folder(path.parent().ok_or("INVALID_DIRECTORY")?)?;
        if !package::plain(&path, false) {
            return Err("INVALID_GRAPH");
        }
        text(fs::File::open(path).map_err(|_| "INVALID_GRAPH")?)?
    };
    Ok(raw.strip_prefix('\u{feff}').unwrap_or(&raw).to_owned())
}
fn operation(op: &str) -> bool {
    op.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && op
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b"-_".contains(&b))
}
fn remote(op: &str, args: &[&str], interactive: bool) -> Result<i32> {
    if !operation(op) {
        return Err(BAD);
    }
    let data;
    let mut params = args.to_vec();
    let name = match (op, args) {
        ("status", []) => "info",
        ("ls", [] | ["--all"]) => {
            params.clear();
            "list"
        }
        ("ls", ["--watch"] | ["--all", "--watch"] | ["--watch", "--all"]) if !interactive => {
            return terminal::watch(None, false);
        }
        ("watch", [id] | [id, "--context"]) if !interactive => {
            return terminal::watch(Some(id), args.len() == 2);
        }
        ("live", [_]) => "status",
        ("bot", ["ls"]) => {
            params.clear();
            "bots"
        }
        ("context", [id]) => {
            params = vec!["show", id];
            "session"
        }
        ("context", [id, "--pin", body]) => {
            params = vec!["pin", id, body, "24"];
            "session"
        }
        ("context", [id, "--pin", body, "--hours", hours]) => {
            params = vec!["pin", id, body, hours];
            "session"
        }
        ("context", [id, action @ ("--forget" | "--withdraw" | "--exclude"), key]) => {
            let cmd = match *action {
                "--forget" => "unpin",
                "--withdraw" => "dequeue",
                _ => "exclude",
            };
            params = vec![cmd, id, key];
            "session"
        }
        ("send", [id, body] | [id, body, "--next"]) => {
            return remote(
                "session",
                &[if args.len() == 3 { "queue" } else { "next" }, id, body],
                interactive,
            );
        }
        ("flow", ["run", _source, flags @ ..])
            if matches!(flags, [] | ["--watch"] | ["--preview"]) =>
        {
            return remote(
                if flags == ["--preview"] {
                    "preview"
                } else {
                    "run"
                },
                &args[1..],
                interactive,
            );
        }
        ("preview", [source, "--preview"]) => return remote("preview", &[source], interactive),
        ("run", [source, "--watch"]) if !interactive => {
            data = graph(source)?;
            match dd_client::call("start", &[&data]) {
                Ok(id) => {
                    println!("{id}");
                    return terminal::watch(Some(id.trim()), false);
                }
                Err(e) => {
                    eprintln!("{e}");
                    return Ok(1);
                }
            }
        }
        ("run" | "preview", [source]) => {
            if interactive && *source == "-" {
                return Err(BAD);
            }
            data = graph(source)?;
            params = vec![&data];
            if op == "run" { "start" } else { "preview" }
        }
        ("bot", ["create", _, source]) | ("library" | "subflow", ["save", _, source]) => {
            if interactive && *source == "-" {
                return Err(BAD);
            }
            data = graph(source)?;
            params[2] = &data;
            op
        }
        ("bot", ["memory", _, "-"])
        | ("session", ["preview" | "fork" | "next" | "queue" | "checkpoint", _, "-"])
        | ("legacy", ["resume" | "preview", _, "-"])
            if !interactive =>
        {
            data = text(io::stdin().lock())?;
            params[2] = &data;
            op
        }
        ("session", ["restore", _, _, "-"]) if !interactive => {
            data = text(io::stdin().lock())?;
            params[3] = &data;
            op
        }
        ("usage", ["dashboard"]) => {
            params = vec![
                "dashboard",
                "telemetry",
                "7d",
                "tokens",
                "*",
                "*",
                "*",
                "all",
                "-",
                "-",
                "-",
            ];
            op
        }
        ("up", []) => "info",
        ("input" | "complete" | "propose" | "answer" | "question", [_, _, "-", _])
        | ("edit", [_, _, _, "-", _])
            if !interactive =>
        {
            data = text(io::stdin().lock())?;
            let idx = params.len() - 2;
            params[idx] = &data;
            op
        }
        ("run" | "up", _) => return Err(BAD),
        _ => op,
    };
    let result = if name == "down" {
        dd_client::request(name, &params, false)
    } else {
        dd_client::call(name, &params)
    };
    match result {
        Ok(output) => {
            if !output.is_empty() {
                let mut out = io::stdout().lock();
                out.write_all(output.as_bytes())
                    .map_err(|_| "OUTPUT_FAILED")?;
                if !output.ends_with('\n') {
                    writeln!(out).map_err(|_| "OUTPUT_FAILED")?;
                }
            }
            Ok(0)
        }
        Err(message) => {
            eprintln!("DayDream {VERSION} · {message}");
            Ok(1)
        }
    }
}
// A small interactive client, never a command shell. Quotes preserve paths
// and prompts, including literal Windows backslashes. No history file.
fn fields(line: &str) -> Result<Vec<String>> {
    let mut fields = vec![];
    let mut value = String::new();
    let mut quote = false;
    let mut started = false;
    let mut chars = line.chars().peekable();
    while let Some(c) = chars.next() {
        if c == '"' {
            if quote && chars.peek() == Some(&'"') {
                value.push(c);
                chars.next();
            } else {
                quote = !quote;
            }
            started = true;
        } else if !quote && c.is_whitespace() {
            if started {
                fields.push(std::mem::take(&mut value));
                started = false;
            }
        } else {
            started = true;
            value.push(c);
        }
    }
    if quote {
        return Err(BAD);
    }
    if started {
        fields.push(value);
    }
    Ok(fields)
}
fn tui() -> Result<i32> {
    if let Some(_raw) = tty::Raw::enter() {
        return terminal::run();
    }
    println!("DayDream {VERSION} · help / list / status RUN / quit");
    loop {
        print!("DayDream > ");
        io::stdout().flush().map_err(|_| "OUTPUT_FAILED")?;
        let mut line = String::new();
        if io::stdin().read_line(&mut line).map_err(|_| BAD)? == 0 {
            return Ok(0);
        }
        let Ok(input) = fields(&line) else {
            eprintln!("{BAD}");
            continue;
        };
        let args = input.iter().map(String::as_str).collect::<Vec<_>>();
        match args.as_slice() {
            [] => {}
            ["quit" | "exit"] => return Ok(0),
            ["help"] => help(),
            [op, rest @ ..] => {
                if let Err(error) = remote(op, rest, true) {
                    eprintln!("{error}");
                }
            }
        }
    }
}
fn help() {
    if cfg!(target_os = "linux") {
        println!("{}", HELP.replace("DayDream.exe", "daydream"));
    } else {
        println!("{HELP}")
    }
}
pub fn launch() -> Result<i32> {
    let raw = env::args_os()
        .skip(1)
        .map(|s| s.into_string().map_err(|_| BAD))
        .collect::<Result<Vec<_>>>()?;
    let args = raw.iter().map(String::as_str).collect::<Vec<_>>();
    let args = args.strip_prefix(&["cli"]).unwrap_or(&args);
    if matches!(args, ["version" | "--version"]) {
        println!("DayDream {VERSION}");
        return Ok(0);
    }
    if matches!(args, ["--help" | "help"]) {
        help();
        return Ok(0);
    }
    let release = Release::load()?;
    match args {
        ["doctor"] => {
            let n = release.verify(Scope::Full)?;
            println!(
                r#"{{"version":"{VERSION}","engine":"Rust","files":{n},"node":false,"verified":true}}"#
            );
            Ok(0)
        }
        ["install", to] => {
            release.install(Path::new(to))?;
            println!("DayDream {VERSION}");
            Ok(0)
        }
        ["migrate", action, rest @ ..] if rest.len() <= 1 => {
            release.verify(if matches!(*action, "activate" | "prepare") {
                Scope::Full
            } else {
                Scope::Storage
            })?;
            Profile::new()?.probe(&release, action, rest.first().copied(), true)?;
            Ok(0)
        }
        [] => editor(&release, None, None, false, false),
        ["--project", path] => editor(&release, Some(path), None, false, false),
        ["check", path] => editor(&release, Some(path), None, false, true),
        ["workbench"] => editor(&release, None, None, true, false),
        ["workbench", path] => editor(&release, Some(path), None, true, false),
        ["workbench", "--run", run] => editor(&release, None, Some(run), true, false),
        ["workbench", path, "--run", run] => editor(&release, Some(path), Some(run), true, false),
        ["serve"] => {
            release.verify(Scope::Full)?;
            Profile::new()?.ready(&release, false)?;
            if let Err(error) = dd_host::serve(&release.root) {
                eprintln!("DayDream {VERSION} · {error}");
                return Ok(1);
            }
            Ok(0)
        }
        ["tui"] => {
            release.verify(Scope::Full)?;
            tui()
        }
        [
            "migrate" | "workbench" | "serve" | "doctor" | "install" | "--project" | "tui",
            ..,
        ] => Err(BAD),
        [op, params @ ..] => {
            release.verify(Scope::Full)?;
            remote(op, params, false)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn interactive_arguments_preserve_paths_and_prompt_data() {
        assert_eq!(
            fields(r#"run "C:\한글 폴더\flow.json""#).unwrap(),
            ["run", r#"C:\한글 폴더\flow.json"#]
        );
        assert_eq!(
            fields(r#"input r d "say ""hi""" "" "#).unwrap(),
            ["input", "r", "d", "say \"hi\"", ""]
        );
        assert!(fields("task \"").is_err());
        assert!(!operation("--invalid"));
        assert!(operation("bot"));
    }
    #[test]
    fn text_is_utf8_bounded_and_exact() {
        let input = "진행\r\n";
        assert_eq!(text(input.as_bytes()).unwrap(), input);
        assert!(text(&b"none\0"[..]).is_err());
        assert!(text(&vec![b' '; LIMIT as usize + 1][..]).is_err());
    }
}
