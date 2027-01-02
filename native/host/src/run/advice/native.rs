//! Official CLI pipes only. CLI login files and tokens never enter DayDream.
//! The PC owner pins the approved executable, and confirms entitlement.
//! Neither the selected project nor its process environment is inherited.
use super::*;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    env,
    io::{Read, Write},
    process::Command,
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};
mod acp;
mod gemini;
pub(super) const SYSTEM: &str = "Give a short text-only coding consultation in the owner's language. No tools, commands, external actions or approvals.";
const PIN: &str = "ADVISOR_PIN_REQUIRED";
const BLOCKED: &str = "ADVISOR_CONTROLS_UNCONFIRMED";
const FAILED: &str = "ADVISOR_CLI_FAILED";
const MODE: &str = "ADVISOR_PROFILE_CHANGED";
const MAX: usize = 1024 * 1024;
fn setting(s: &str) -> Result<String> {
    env::var(s).map_err(|_| format!("{s} required"))
}
fn home() -> Result<PathBuf> {
    let p = PathBuf::from(setting(if cfg!(windows) { "USERPROFILE" } else { "HOME" })?);
    if !p.is_absolute() || !p.is_dir() {
        return Err(BLOCKED.into());
    }
    Ok(p)
}
fn absent(p: &Path) -> Result<()> {
    if matches!(p.symlink_metadata(),Err(e) if e.kind()==std::io::ErrorKind::NotFound) {
        Ok(())
    } else {
        Err(BLOCKED.into())
    }
}
fn regular(path: &Path, limit: u64) -> Result<fs::File> {
    let meta = path.symlink_metadata().map_err(|_| PIN)?;
    if !meta.is_file()
        || meta.len() > limit
        || !path.is_absolute()
        || path.to_str().is_none()
        || crate::canonical_text(&path.canonicalize().map_err(|_| PIN)?) != path.to_str()
    {
        return Err(PIN.into());
    }
    let opts = crate::read_options();
    #[cfg(windows)]
    let opts = {
        use std::os::windows::fs::OpenOptionsExt;
        let mut opts = opts;
        opts.share_mode(1);
        opts
    };
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::PermissionsExt;
        if meta.permissions().mode() & 0o022 != 0 {
            return Err(PIN.into());
        }
    }
    opts.open(path).map_err(|_| PIN.into())
}
fn verify(path: &Path, hash: &str) -> Result<fs::File> {
    let mut file = regular(path, 512 * 1024 * 1024)?;
    let mut digest = Sha256::new();
    std::io::copy(&mut file, &mut digest).map_err(|_| PIN)?;
    if !format!("{:x}", digest.finalize()).eq_ignore_ascii_case(hash) {
        return Err(PIN.into());
    }
    Ok(file)
}
fn inspect(key: &str, names: &[&str]) -> Result<(PathBuf, String)> {
    let path = PathBuf::from(setting(key)?);
    if !names
        .iter()
        .any(|&name| path.file_name().and_then(|v| v.to_str()) == Some(name))
    {
        return Err(PIN.into());
    }
    regular(&path, 512 * 1024 * 1024)?;
    let hash = setting(&format!("{key}_SHA256"))?;
    if hash.len() != 64 || !hash.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(PIN.into());
    }
    Ok((path, hash))
}
#[derive(PartialEq, Eq)]
pub(super) struct Profile {
    provider: String,
    exe: (PathBuf, String),
    module: Option<(PathBuf, String)>,
    model: String,
    pin: String,
}
impl Profile {
    pub(super) fn resolve(provider: &str) -> Result<Self> {
        let mut module = None;
        let (exe, model, pin) = match provider {
            "antigravity" => {
                if env::var("DAYDREAM_ACP_OWNER").as_deref() != Ok("1") {
                    return Err("DAYDREAM_ACP_OWNER=1 · ACP entitlement required".into());
                }
                (
                    inspect(
                        "DAYDREAM_AGY",
                        if cfg!(windows) {
                            &["agy.exe"]
                        } else {
                            &["agy"]
                        },
                    )?,
                    "default".into(),
                    acp::policy()?,
                )
            }
            "gemini" => {
                let (project, model) = gemini::organization()?;
                let exe = inspect(
                    "DAYDREAM_GEMINI_EXE",
                    if cfg!(windows) {
                        &["node.exe", "gemini.exe"]
                    } else {
                        &["node", "gemini"]
                    },
                )?;
                if exe.0.file_stem() == Some("node".as_ref()) {
                    module = Some(inspect(
                        "DAYDREAM_GEMINI_MODULE",
                        &["index.js", "gemini.js"],
                    )?);
                }
                (exe, model, project)
            }
            _ => return Err(DENIED.into()),
        };
        Ok(Self {
            provider: provider.into(),
            exe,
            module,
            model,
            pin,
        })
    }
    pub(super) fn model(&self) -> &str {
        &self.model
    }
    pub(super) fn notice(&self) -> &str {
        if self.provider == "antigravity" {
            "Antigravity ACP · default · sandbox · strict deny · 새 세션 · 공급자에 기록될 수 있음"
        } else {
            "Gemini CLI · Code Assist Standard / Enterprise · 조직 프로젝트 · 새 세션 · 도구 차단"
        }
    }
    pub(super) fn execute(self, input: &str, stop: &AtomicBool) -> jobs::Output {
        if !valid(input) || Self::resolve(&self.provider)? != self || stop.load(Ordering::Acquire) {
            return Err(MODE.into());
        }
        let _file = verify(&self.exe.0, &self.exe.1)?;
        let _module = self
            .module
            .as_ref()
            .map(|(p, h)| verify(p, h))
            .transpose()?;
        let scratch = env::temp_dir().join(format!("daydream-advice-{}", nonce()?));
        let dir = fs::DirBuilder::new();
        #[cfg(target_os = "linux")]
        let dir = {
            use std::os::unix::fs::DirBuilderExt;
            let mut dir = dir;
            dir.mode(0o700);
            dir
        };
        dir.create(&scratch).map_err(|_| BLOCKED)?;
        let context = Context {
            profile: &self,
            cwd: &scratch,
            stop,
            started: Instant::now(),
        };
        let result = match self.provider.as_str() {
            "antigravity" => acp::request(&context, input),
            "gemini" => gemini::request(&context, input),
            _ => Err(DENIED.into()),
        };
        let _ = fs::remove_dir_all(&scratch);
        result
    }
}
struct Context<'a> {
    profile: &'a Profile,
    cwd: &'a Path,
    stop: &'a AtomicBool,
    started: Instant,
}
impl Context<'_> {
    fn check(&self) -> Result<()> {
        if self.stop.load(Ordering::Acquire) || self.started.elapsed().as_secs() >= 100 {
            return Err("ADVISOR_CANCELLED".into());
        }
        Ok(())
    }
    fn open(&self, args: &[&str]) -> Result<Pipe<'_>> {
        self.check()?;
        let p = self.profile;
        if &Profile::resolve(&p.provider)? != p {
            return Err(MODE.into());
        }
        let mut cmd = Command::new(&p.exe.0);
        cmd.env_clear().current_dir(self.cwd);
        for key in [
            "SystemRoot",
            "WINDIR",
            "USERPROFILE",
            "APPDATA",
            "LOCALAPPDATA",
            "ProgramData",
            "TEMP",
            "TMP",
            "HOME",
            "LANG",
            "XDG_RUNTIME_DIR",
            "DBUS_SESSION_BUS_ADDRESS",
        ] {
            if let Some(value) = env::var_os(key) {
                cmd.env(key, value);
            }
        }
        #[cfg(windows)]
        cmd.env(
            "PATH",
            PathBuf::from(setting("SystemRoot")?).join("System32"),
        );
        #[cfg(target_os = "linux")]
        cmd.env("PATH", "/usr/bin:/bin");
        if let Some((js, _)) = &p.module {
            cmd.arg(js);
        }
        if p.provider == "gemini" {
            cmd.env("GOOGLE_CLOUD_PROJECT", &p.pin)
                .env("NO_BROWSER", "1")
                .env("GEMINI_CLI_NO_RELAUNCH", "1")
                .env("GEMINI_CLI_TRUST_WORKSPACE", "true");
        }
        cmd.args(args);
        let mut child = dd_pty::adviser::Guard::spawn(&mut cmd).map_err(|_| FAILED)?;
        let (input, output, err) = child.pipes().map_err(|_| FAILED)?;
        let (tx, rx) = mpsc::sync_channel(16);
        let stderr = tx.clone();
        thread::spawn(move || {
            let mut b = [0u8; 1];
            let _ = stderr.send(if matches!(err.take(1).read(&mut b), Ok(0)) {
                Event::EndErr
            } else {
                Event::Block
            });
        });
        thread::spawn(move || {
            let mut out = output;
            let mut b = [0u8; 8192];
            let mut total = 0;
            loop {
                let Ok(n) = out.read(&mut b) else {
                    let _ = tx.send(Event::Block);
                    return;
                };
                if n == 0 {
                    let _ = tx.send(Event::EndOut);
                    return;
                }
                total += n;
                if total > MAX {
                    let _ = tx.send(Event::Block);
                    return;
                }
                if tx.send(Event::Bytes(b[..n].into())).is_err() {
                    return;
                }
            }
        });
        Ok(Pipe {
            ctx: self,
            child,
            rx,
            input: Some(input),
            pending: Vec::new(),
            out: false,
            err: false,
        })
    }
    fn once(&self, args: &[&str], input: &str) -> Result<String> {
        let mut p = self.open(args)?;
        p.write(input.as_bytes())?;
        p.finish()
    }
}
enum Event {
    EndOut,
    EndErr,
    Block,
    Bytes(Vec<u8>),
}
struct Pipe<'a> {
    ctx: &'a Context<'a>,
    child: dd_pty::adviser::Guard,
    input: Option<std::process::ChildStdin>,
    rx: mpsc::Receiver<Event>,
    pending: Vec<u8>,
    out: bool,
    err: bool,
}
impl Pipe<'_> {
    fn write(&mut self, b: &[u8]) -> Result<()> {
        self.ctx.check()?;
        let mut input = self.input.take().ok_or(FAILED)?;
        let data = b.to_vec();
        let (tx, rx) = mpsc::sync_channel(1);
        thread::spawn(move || {
            if input.write_all(&data).and_then(|_| input.flush()).is_ok() {
                let _ = tx.send(input);
            }
        });
        loop {
            self.ctx.check()?;
            match rx.recv_timeout(Duration::from_millis(40)) {
                Ok(input) => {
                    self.input = Some(input);
                    return Ok(());
                }
                Err(mpsc::RecvTimeoutError::Timeout) => {}
                _ => return Err(FAILED.into()),
            }
        }
    }
    fn pump(&mut self) -> Result<()> {
        self.ctx.check()?;
        match self.rx.recv_timeout(Duration::from_millis(40)) {
            Ok(Event::EndOut) => self.out = true,
            Ok(Event::EndErr) => self.err = true,
            Ok(Event::Bytes(data)) => self.pending.extend(data),
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            _ => return Err(BLOCKED.into()),
        }
        Ok(())
    }
    fn line(&mut self) -> Result<Value> {
        loop {
            if let Some(k) = self.pending.iter().position(|&v| v == b'\n') {
                let bytes = self.pending.drain(..=k).collect::<Vec<_>>();
                return serde_json::from_slice(&bytes).map_err(|_| BLOCKED.into());
            }
            if self.out {
                return Err(FAILED.into());
            }
            self.pump()?;
        }
    }
    fn finish(mut self) -> Result<String> {
        self.input.take();
        while !self.out || !self.err {
            self.pump()?;
        }
        loop {
            self.ctx.check()?;
            match self.child.finished().map_err(|_| FAILED)? {
                Some(true) => return String::from_utf8(self.pending).map_err(|_| FAILED.into()),
                Some(false) => return Err(FAILED.into()),
                None => thread::sleep(Duration::from_millis(30)),
            }
        }
    }
}
