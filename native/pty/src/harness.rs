//! Narrow mapping from user-selected manual harnesses to trusted executables.
//! The workflow never supplies arbitrary commands, arguments or an environment.
#![forbid(unsafe_code)]
use crate::{Terminal, client, local, probe};
use std::{
    collections::BTreeMap,
    env, fs,
    path::{Path, PathBuf},
};

#[cfg(target_os = "linux")]
pub(crate) use crate::discovery::{find, normal, pin};
#[cfg(windows)]
use std::{
    fs::{File, OpenOptions},
    os::windows::fs::{MetadataExt, OpenOptionsExt},
    path::Component,
};

pub(crate) const UNSAFE: &str = "PTY_PROFILE_MISMATCH";
pub(crate) const MODEL: &str = "MODEL_NOT_AVAILABLE";
const HANDOFF: &str = "MANUAL_HANDOFF_REQUIRED";

#[cfg(windows)]
pub(crate) fn normal(p: &Path) -> bool {
    let Some(name) = p.to_str() else { return false };
    p.is_absolute()
        && name.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
        && name.get(1..2) == Some(":")
        && !name[2..].contains([':', '"', '\n', '\r', '\0'])
        && !p.components().any(|c| matches!(c, Component::ParentDir))
        && p.ancestors()
            .all(|part| fs::symlink_metadata(part).is_ok_and(|m| m.file_attributes() & 0x400 == 0))
}
#[cfg(windows)]
pub(crate) fn pin(p: &Path) -> Result<File, String> {
    if !normal(p) || !p.is_file() {
        return Err(UNSAFE.into());
    }
    OpenOptions::new()
        .read(true)
        .share_mode(1)
        .open(p)
        .map_err(|_| UNSAFE.into())
}

pub(crate) fn empty(dir: &Path) -> Result<(), String> {
    if !normal(dir) || !fs::read_dir(dir).is_ok_and(|mut files| files.next().is_none()) {
        return Err("EMPTY_PRIVATE_DIRECTORY_REQUIRED".into());
    }
    Ok(())
}

#[cfg(windows)]
pub(crate) fn find(provider: &str) -> Option<PathBuf> {
    let file = format!("{provider}.exe");
    let usable = |p: &PathBuf| {
        p.file_name().is_some_and(|x| x.eq_ignore_ascii_case(&file)) && pin(p).is_ok()
    };
    if matches!(provider, "codex" | "claude") {
        let key = format!("AC_{}_EXE", provider.to_ascii_uppercase());
        if let Some(path) = env::var_os(key).filter(|x| !x.is_empty()) {
            return Some(PathBuf::from(path)).filter(usable);
        }
    }
    let mut choices = Vec::new();
    match provider {
        "codex" => {
            if let Some(value) = env::var_os("CODEX_APP_RUNTIME_CLI_PATH").filter(|x| !x.is_empty())
            {
                choices.push(PathBuf::from(value))
            }
        }
        "claude" => {
            if let Some(home) = env::var_os("USERPROFILE") {
                choices.push(PathBuf::from(home).join(r".local\bin\claude.exe"));
            }
            if let Some(root) = env::var_os("APPDATA") {
                let dir = PathBuf::from(root).join(r"npm\node_modules\@anthropic-ai");
                for path in [
                    r"claude-code\bin\claude.exe",
                    r"claude-code-win32-x64\claude.exe",
                    r"claude-code\node_modules\@anthropic-ai\claude-code-win32-x64\claude.exe",
                ] {
                    choices.push(dir.join(path));
                }
            }
        }
        "ollama" => {
            if let Some(root) = env::var_os("LOCALAPPDATA") {
                choices.push(PathBuf::from(root).join(r"Programs\Ollama\ollama.exe"));
            }
        }
        _ => return None,
    }
    if let Some(path) = env::var_os("PATH") {
        choices.extend(
            env::split_paths(&path)
                .filter(|p| p.is_absolute())
                .map(|p| p.join(&file)),
        );
    }
    choices.into_iter().find(usable).or_else(|| {
        if provider != "codex" {
            return None;
        }
        crate::platform::codex_package().filter(usable)
    })
}

/// Reports native executable discovery only. Auth and local model eligibility
/// are independently checked for every user-requested launch.
pub fn available(provider: &str) -> bool {
    client::healthy().is_ok() && find(provider).is_some()
}

pub(crate) fn environment(provider: &str) -> Result<BTreeMap<String, String>, String> {
    let mut vars = BTreeMap::new();
    #[cfg(windows)]
    {
        for key in [
            "SystemRoot",
            "WINDIR",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "ProgramData",
            "HOMEDRIVE",
            "HOMEPATH",
            "USERNAME",
            "SYSTEMDRIVE",
            "ProgramFiles",
            "TEMP",
            "TMP",
        ] {
            if let Ok(val) = env::var(key) {
                vars.insert(key.to_ascii_uppercase(), val);
            }
        }
        let root = vars.get("SYSTEMROOT").ok_or(UNSAFE)?;
        vars.insert("PATH".into(), format!(r"{root}\System32"));
    }
    #[cfg(target_os = "linux")]
    {
        let home = env::var("HOME").map_err(|_| UNSAFE)?;
        if !normal(Path::new(&home)) {
            return Err(UNSAFE.into());
        }
        vars.insert("HOME".into(), home);
        vars.insert("PATH".into(), "/usr/local/bin:/usr/bin:/bin".into());
        vars.insert("LANG".into(), "C.UTF-8".into());
    }
    vars.insert("TERM".into(), "xterm-256color".into());
    vars.insert("COLORTERM".into(), "truecolor".into());
    match provider {
        "codex" => {
            if let Some(home) = env::var("CODEX_HOME").ok().filter(|s| !s.is_empty()) {
                if !normal(Path::new(&home)) {
                    return Err(UNSAFE.into());
                }
                vars.insert("CODEX_HOME".into(), home);
            }
        }
        "claude" => {
            for key in [
                "CLAUDE_CODE_SAFE_MODE",
                "DISABLE_AUTOUPDATER",
                "DISABLE_TELEMETRY",
                "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
                "CLAUDE_CODE_SKIP_PROMPT_HISTORY",
            ] {
                vars.insert(key.into(), "1".into());
            }
        }
        "ollama" => {
            vars.insert("OLLAMA_HOST".into(), "127.0.0.1:11434".into());
            vars.insert("OLLAMA_NO_CLOUD".into(), "1".into());
            vars.insert("OLLAMA_NOHISTORY".into(), "1".into());
        }
        _ => return Err(HANDOFF.into()),
    }
    Ok(vars)
}

pub(crate) struct Launch {
    pub exe: PathBuf,
    pub dir: PathBuf,
    pub args: Vec<String>,
    pub env: BTreeMap<String, String>,
}

// CreateProcessW + CRT quoting, including empty args and trailing backslashes.
// No shell, interpolation, .cmd shim, executable script or PATH lookup at spawn.
#[cfg(windows)]
fn quote(arg: &str) -> String {
    let mut out = String::from("\"");
    let mut slashes = 0;
    for c in arg.chars() {
        if c == '\\' {
            slashes += 1;
            continue;
        }
        let n = if c == '"' { 2 * slashes + 1 } else { slashes };
        out.extend(std::iter::repeat_n('\\', n));
        slashes = 0;
        out.push(c);
    }
    out.extend(std::iter::repeat_n('\\', 2 * slashes));
    out.push('"');
    out
}

impl Launch {
    pub(crate) fn packet(&self, job_ms: Option<u32>) -> Result<Vec<u8>, String> {
        let exe = self.exe.to_str().ok_or(UNSAFE)?;
        let dir = self.dir.to_str().ok_or(UNSAFE)?;
        #[cfg(windows)]
        let cmd = {
            let mut cmd = quote(exe);
            for arg in &self.args {
                if arg.contains('\0') {
                    return Err(UNSAFE.into());
                }
                cmd.push(' ');
                cmd.push_str(&quote(arg));
            }
            cmd
        };
        #[cfg(target_os = "linux")]
        let cmd = {
            use std::os::unix::fs::MetadataExt;
            let meta = pin(&self.exe)?.metadata().map_err(|_| UNSAFE)?;
            if self.args.iter().any(|s| s.contains('\0')) {
                return Err(UNSAFE.into());
            }
            serde_json::to_string(&(meta.dev(), meta.ino(), &self.args)).map_err(|_| UNSAFE)?
        };
        let mut env = String::new();
        for (key, value) in &self.env {
            if key.contains(['=', '\0']) || key.is_empty() || value.contains('\0') {
                return Err(UNSAFE.into());
            }
            env.push_str(key);
            env.push('=');
            env.push_str(value);
            env.push('\0');
        }
        env.push('\0');
        let mut data = Vec::new();
        if let Some(ms) = job_ms {
            data.extend(b"DDJ6");
            data.extend(ms.to_le_bytes())
        }
        for text in [exe, &cmd, dir, &env] {
            let len = text.encode_utf16().count() * 2;
            if len > 65532 {
                return Err(UNSAFE.into());
            }
            data.extend((len as u32).to_le_bytes());
            data.extend(text.encode_utf16().flat_map(u16::to_le_bytes));
        }
        if job_ms.is_some() {
            data.extend(0u32.to_le_bytes());
        } else {
            data.extend(120u16.to_le_bytes());
            data.extend(32u16.to_le_bytes());
        }
        Ok(data)
    }
}

pub(crate) const FLAGS: &[&str] = &[
    "hooks",
    "apps",
    "plugins",
    "shell_tool",
    "shell_snapshot",
    "unified_exec_tty",
    "computer_use",
    "browser_use",
    "image_generation",
    "view_image",
    "code_mode",
    "multi_agent",
    "multi_agent_v2",
    "memories",
    "skill_mcp_dependency_install",
    "workspace_dependencies",
    "host_skills_read",
];
pub(crate) fn disabled() -> impl Iterator<Item = &'static str> {
    FLAGS.iter().flat_map(|&f| ["--disable", f])
}
fn arguments(provider: &str, model: &str) -> Result<Vec<String>, String> {
    if provider == "ollama" {
        local::validate_name(model)?;
        return Ok(["run", model, "--hidethinking", "--think=false"]
            .map(String::from)
            .to_vec());
    }
    let mut args = match provider {
        "codex" => {
            let mut v = vec![
                "--no-daemon",
                "--sandbox",
                "read-only",
                "--ask-for-approval",
                "never",
            ];
            v.extend(disabled());
            v.extend([
                "-c",
                "mcp_servers={}",
                "-c",
                "project_doc_max_bytes=0",
                "-c",
                r#"model_provider="openai""#,
                "-c",
                r#"web_search="disabled""#,
                "-c",
                r#"history.persistence="none""#,
            ]);
            v
        }
        "claude" => vec![
            "--safe-mode",
            "--setting-sources",
            "",
            "--strict-mcp-config",
            "--permission-mode",
            "dontAsk",
            "--disable-slash-commands",
            "--tools",
            "",
        ],
        _ => return Err(HANDOFF.into()),
    };
    if !model.is_empty() {
        if model.len() > 128
            || !model.as_bytes()[0].is_ascii_alphanumeric()
            || model.starts_with("sk-")
            || crate::looks_secret(model)
            || !model
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b"._-".contains(&b))
            || (provider == "claude" && !probe::claude_model(model))
        {
            return Err(MODEL.into());
        }
        args.extend(["--model", model]);
    }
    Ok(args.into_iter().map(String::from).collect())
}

/// One explicit, PC-only, non-serializable Claude Code session. No directory
/// scanning, provider transcript access, import or arbitrary session identifier.
#[derive(Clone)]
pub struct Conversation {
    dir: PathBuf,
    started: std::time::Instant,
    session: String,
    owner: Option<String>,
}
impl Conversation {
    pub fn new(dir: PathBuf, mut random: [u8; 16]) -> Self {
        random[6] = (random[6] & 0x0f) | 0x40;
        random[8] = (random[8] & 0x3f) | 0x80;
        let id = format!("{:032x}", u128::from_be_bytes(random));
        Self {
            dir,
            started: std::time::Instant::now(),
            owner: None,
            session: format!(
                "{}-{}-{}-{}-{}",
                &id[..8],
                &id[8..12],
                &id[12..16],
                &id[16..20],
                &id[20..]
            ),
        }
    }
    pub fn expired(&self) -> bool {
        self.started.elapsed().as_secs() >= 7200
    }
    fn bind(&mut self, owner: String, args: &mut Vec<String>) -> Result<(), String> {
        if self.expired()
            || self
                .owner
                .as_ref()
                .is_some_and(|expected| *expected != owner)
        {
            return Err("CLAUDE_RESUME_CHANGED".into());
        }
        args.push(
            if self.owner.is_some() {
                "--resume"
            } else {
                "--session-id"
            }
            .into(),
        );
        args.push(self.session.clone());
        self.owner = Some(owner);
        Ok(())
    }
    pub fn open(&mut self, helper: &Path, model: &str) -> Result<Terminal, String> {
        self.open_with_effort(helper, model, "")
    }
    pub fn open_with_effort(
        &mut self,
        helper: &Path,
        model: &str,
        effort: &str,
    ) -> Result<Terminal, String> {
        open_manual(
            helper,
            "claude",
            model,
            effort,
            &self.dir.clone(),
            Some(self),
        )
    }
}
/// Open a manual terminal only after PC-side authorization. The caller owns
/// the empty private working folder. No model input is sent at startup.
pub fn launch(helper: &Path, provider: &str, model: &str, dir: &Path) -> Result<Terminal, String> {
    launch_with_effort(helper, provider, model, "", dir)
}
pub fn launch_with_effort(
    helper: &Path,
    provider: &str,
    model: &str,
    effort: &str,
    dir: &Path,
) -> Result<Terminal, String> {
    open_manual(helper, provider, model, effort, dir, None)
}
fn configured(provider: &str, model: &str, effort: &str) -> Result<Vec<String>, String> {
    let mut args = arguments(provider, model)?;
    if effort.is_empty() {
        return Ok(args);
    }
    if model.is_empty() || !matches!(effort, "low" | "medium" | "high" | "xhigh" | "max") {
        return Err("UNSUPPORTED_EFFORT".into());
    }
    match provider {
        "codex" if effort != "max" => {
            args.extend(["-c".into(), format!(r#"model_reasoning_effort="{effort}""#)])
        }
        "claude" => args.extend(["--effort".into(), effort.into()]),
        _ => return Err("UNSUPPORTED_EFFORT".into()),
    }
    Ok(args)
}
#[test]
fn effort_is_an_explicit_provider_option() {
    assert_eq!(
        configured("claude", "opus", "high")
            .unwrap()
            .last()
            .unwrap(),
        "high"
    );
    assert!(
        configured("codex", "gpt-5", "medium")
            .unwrap()
            .contains(&r#"model_reasoning_effort="medium""#.into())
    );
    assert!(configured("codex", "gpt-5", "max").is_err());
    assert!(configured("claude", "opus", "--tools").is_err());
    assert!(configured("codex", "", "medium").is_err());
}
fn open_manual(
    helper: &Path,
    provider: &str,
    model: &str,
    effort: &str,
    dir: &Path,
    session: Option<&mut Conversation>,
) -> Result<Terminal, String> {
    client::healthy()?;
    let args = configured(provider, model, effort)?;
    empty(dir)?;
    let owner = if provider == "ollama" {
        Some(local::verify(model)?)
    } else {
        None
    };
    let exe = match &owner {
        Some(owner) => owner.exe.clone(),
        None => find(provider).ok_or("PROFILE_UNAVAILABLE")?,
    };
    let _pin = pin(&exe)?;
    let mut spec = Launch {
        exe,
        dir: dir.into(),
        args,
        env: environment(provider)?,
    };
    if let Some(session) = session {
        let identity = probe::authorize_scoped(helper, provider, model, &spec, true)?
            .ok_or("CLAUDE_RESUME_UNAVAILABLE")?;
        session.bind(identity, &mut spec.args)?;
    } else if owner.is_none() {
        probe::authorize(helper, provider, model, &spec)?
    }
    empty(dir)?;
    Terminal::open(helper, &spec, || {
        empty(dir)?;
        if let Some(owner) = owner {
            owner.reconfirm()?
        }
        client::healthy()
    })
}

#[cfg(test)]
mod tests {
    #[test]
    fn voluntary_session_identifier_is_generated_and_owner_locked() {
        let mut session = super::Conversation::new("empty".into(), [0u8; 16]);
        let mut args = super::arguments("claude", "").unwrap();
        assert!(!args.iter().any(|s| s == "--session-id" || s == "--resume"));
        session.bind("alice".into(), &mut args).unwrap();
        assert_eq!(
            &args[args.len() - 2..],
            ["--session-id", "00000000-0000-4000-8000-000000000000"]
        );
        assert!(session.bind("bob".into(), &mut args).is_err());
        session.bind("alice".into(), &mut args).unwrap();
        assert_eq!(args[args.len() - 2], "--resume");
        session.started -= std::time::Duration::from_secs(7200);
        assert!(session.bind("alice".into(), &mut args).is_err());
    }
    use super::*;
    #[cfg(windows)]
    #[test]
    #[ignore = "read-only installed executable discovery, no provider invocation"]
    fn packaged_codex_without_path() {
        if let Some(path) = env::var_os("CODEX_APP_RUNTIME_CLI_PATH")
            && path
                .to_string_lossy()
                .to_ascii_lowercase()
                .contains(r"\windowsapps\openai.codex_")
        {
            let exe = crate::platform::codex_package().expect("registered Codex desktop package");
            assert!(exe.as_os_str().eq_ignore_ascii_case(&path));
            assert!(pin(&exe).is_ok());
        }
        for name in ["codex", "claude", "ollama"] {
            if let Some(path) = find(name) {
                assert!(path.is_absolute());
                assert!(path.extension().unwrap().eq_ignore_ascii_case("exe"));
            }
        }
    }
    #[cfg(windows)]
    #[test]
    #[ignore = "requires native daydream-pty.exe and daydream-job.exe siblings"]
    fn native_conpty_roundtrip() {
        use std::time::{Duration, Instant};
        let bin = env::current_exe()
            .unwrap()
            .ancestors()
            .find(|dir| dir.join("daydream-pty.exe").is_file())
            .expect("build the native pty binary first")
            .to_owned();
        let helper = bin.join("daydream-pty.exe");
        let job = bin.join("daydream-job.exe");
        let dir = env::temp_dir().join(format!("dd-pty-roundtrip-{}", std::process::id()));
        fs::create_dir(&dir).unwrap();
        let env = environment("ollama").unwrap();
        let exe = PathBuf::from(env.get("SYSTEMROOT").unwrap())
            .join(r"System32\WindowsPowerShell\v1.0\powershell.exe");
        let script = "[Console]::WriteLine('DD-READY');$line=[Console]::ReadLine();[Console]::WriteLine('DD-ECHO-'+$line);exit 7";
        let spec = Launch {
            exe,
            dir: dir.clone(),
            env,
            args: [
                "-NoLogo",
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                script,
            ]
            .map(String::from)
            .to_vec(),
        };
        let (out, _) = probe::run(
            &job,
            &spec,
            &spec.exe,
            &[
                "-NoProfile",
                "-NonInteractive",
                "-Command",
                "[Console]::WriteLine('DD-PROBE');exit 0",
            ],
        )
        .unwrap();
        assert_eq!(out.trim(), "DD-PROBE");
        let mut terminal = Terminal::open(&helper, &spec, || empty(&dir)).unwrap();
        assert!(terminal.pid() > 0);
        assert!(terminal.resize(0, 30).is_err());
        terminal.resize(100, 30).unwrap();
        let mut data = String::new();
        let deadline = Instant::now() + Duration::from_secs(12);
        let mut sent = false;
        loop {
            let (s, exit) = terminal.poll().unwrap();
            data.push_str(&s);
            if let Some(code) = exit {
                assert_eq!(code, 7);
                assert!(data.contains("DD-ECHO-ok"), "{data:?}");
                break;
            }
            assert!(Instant::now() < deadline, "no PTY response {data:?}");
            if data.contains("DD-READY") && !sent {
                terminal.input("ok\r").unwrap();
                sent = true;
            }
            std::thread::sleep(Duration::from_millis(10));
        }
        assert!(terminal.input("ignored").is_err());
        assert_eq!(terminal.poll(), Ok((String::new(), Some(7))));
        let mut stopped = Terminal::open(&helper, &spec, || empty(&dir)).unwrap();
        stopped.cancel();
        assert_eq!(stopped.poll().unwrap().1, Some(130));
        client::healthy().unwrap();
        fs::remove_dir(&dir).unwrap();
    }
    #[test]
    fn only_manual_harnesses() {
        for provider in ["gemini", "lmstudio", "cmd", "powershell", ""] {
            assert!(!available(provider));
            assert_eq!(arguments(provider, "").unwrap_err(), HANDOFF);
        }
        for model in ["--help", "x y", "sk-secrets", "x\"", "a\r", "../a"] {
            for provider in ["codex", "claude", "ollama"] {
                assert!(arguments(provider, model).is_err());
            }
        }
    }
    #[cfg(windows)]
    #[test]
    fn command_framing() {
        let spec = Launch {
            exe: r"C:\Program Files\Claude\claude.exe".into(),
            dir: r"C:\테스트".into(),
            args: arguments("claude", "sonnet").unwrap(),
            env: environment("claude").unwrap(),
        };
        assert!(
            !spec
                .env
                .keys()
                .any(|k| k.contains("TOKEN") || k.contains("API_KEY") || k.contains("PROXY"))
        );
        let bytes = spec.packet(None).unwrap();
        let config = crate::Config::read(&mut bytes.as_slice()).unwrap();
        let cmd = String::from_utf16_lossy(&config.command);
        assert!(cmd.contains(r#""--tools" "" "--model" "sonnet""#));
        assert_eq!(quote("a\\\"bc\\"), "\"a\\\\\\\"bc\\\\\"");
    }
}
