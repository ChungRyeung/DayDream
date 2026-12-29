//! Executable + argument vectors are fixed by the checker selection. The
//! helper holds a Windows Job or a Linux process group and subreaper.
use crate::Result;
use std::{
    env,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    thread,
    time::Duration,
};

const FAIL: &str = "CHECK_FAILED";
pub type Output = Result<(String, u64, u64)>;
pub struct Job {
    stop: Arc<AtomicBool>,
    result: mpsc::Receiver<Output>,
}
impl Job {
    pub fn spawn(f: impl FnOnce(&AtomicBool) -> Output + Send + 'static) -> Self {
        let stop = Arc::new(AtomicBool::new(false));
        let flag = stop.clone();
        let (tx, rx) = mpsc::channel();
        thread::spawn(move || {
            let _ = tx.send(f(&flag));
        });
        Self { stop, result: rx }
    }
    pub fn poll(&self) -> Option<Output> {
        match self.result.try_recv() {
            Ok(x) => Some(x),
            Err(mpsc::TryRecvError::Empty) => None,
            Err(_) => Some(Err("WORKER_LOST".into())),
        }
    }
    pub fn stop(&self) {
        self.stop.store(true, Ordering::Release)
    }
}
impl Drop for Job {
    fn drop(&mut self) {
        self.stop()
    }
}
pub(super) fn resolve(name: &str) -> Result<PathBuf> {
    #[cfg(target_os = "linux")]
    let name = name.strip_suffix(".exe").unwrap_or(name);
    #[cfg(target_os = "linux")]
    if name == "python" {
        return resolve("python3").or_else(|_| resolve_exact(name));
    }
    resolve_exact(name)
}
fn resolve_exact(name: &str) -> Result<PathBuf> {
    for dir in env::split_paths(&env::var_os("PATH").unwrap_or_default()) {
        let path = dir.join(name);
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::PermissionsExt;
            if !path
                .metadata()
                .is_ok_and(|m| m.permissions().mode() & 0o111 != 0)
            {
                continue;
            }
        }
        if dir.is_absolute()
            && path.is_file()
            && path
                .to_str()
                .is_some_and(|s| !s.contains(['"', '\n', '\r']))
        {
            return Ok(path);
        }
    }
    Err(format!("TOOL_NOT_INSTALLED {name}"))
}
fn wide(data: &mut Vec<u8>, s: &str) {
    let bytes: Vec<u8> = s.encode_utf16().flat_map(u16::to_le_bytes).collect();
    data.extend((bytes.len() as u32).to_le_bytes());
    data.extend(bytes)
}
fn collect(s: impl Read + Send + 'static) -> thread::JoinHandle<Vec<u8>> {
    thread::spawn(move || {
        let mut pipe = s;
        let mut out = Vec::new();
        let mut buf = [0; 8192];
        while let Ok(n) = pipe.read(&mut buf) {
            if n == 0 {
                break;
            }
            if out.len() + n > 131072 {
                out.drain(..n);
            }
            out.extend(&buf[..n])
        }
        out
    })
}
pub fn check(helper: &Path, cwd: &Path, tool: &str, timeout: u64, stop: &AtomicBool) -> Output {
    let (exe, args) = match tool {
        "python" => ("python.exe", "-B -m unittest discover"),
        "pytest" => {
            return run(
                helper,
                cwd,
                &pytest_python()?,
                "-B -X utf8 -m pytest -p no:cacheprovider",
                timeout,
                stop,
            );
        }
        "vitest" => return vitest(helper, cwd, "", false, timeout, stop),
        "cargo" => ("cargo.exe", "test --offline --locked"),
        "node" => ("node.exe", "--test"),
        _ => return Err("CHECK_TOOL".into()),
    };
    run(helper, cwd, &resolve(exe)?, args, timeout, stop)
}
/// Prefer the interpreter that owns pytest's Scripts directory. Never invoke
/// a package manager or a runner from the submitted working copy.
fn pytest_python() -> Result<PathBuf> {
    #[cfg(target_os = "linux")]
    if let Ok(path) = resolve("pytest")
        && let Some(bin) = path.parent()
    {
        for py in ["python3", "python"] {
            if bin.join(py).is_file() {
                return Ok(bin.join(py));
            }
        }
    }
    #[cfg(windows)]
    if let Ok(path) = resolve("pytest.exe")
        && let Some(scripts) = path.parent()
        && scripts
            .file_name()
            .is_some_and(|n| n.eq_ignore_ascii_case("Scripts"))
        && let Some(home) = scripts.parent()
        && home.join("python.exe").is_file()
    {
        return Ok(home.join("python.exe"));
    }
    resolve("python.exe")
}
fn vitest(
    helper: &Path,
    cwd: &Path,
    files: &str,
    proof: bool,
    timeout: u64,
    stop: &AtomicBool,
) -> Output {
    // The operator must explicitly designate an already installed module.
    let path = PathBuf::from(env::var_os("DAYDREAM_VITEST").ok_or("VITEST_PATH_REQUIRED")?);
    let js = path.to_str().ok_or("INVALID_VITEST_PATH")?;
    if !path.is_absolute()
        || !path.is_file()
        || path.file_name() != Some("vitest.mjs".as_ref())
        || js.contains(['"', '\n', '\r'])
        || js.starts_with(r"\\")
    {
        return Err("INVALID_VITEST_PATH".into());
    }
    let report = if proof { " --reporter=json" } else { "" };
    run(
        helper,
        cwd,
        &resolve("node.exe")?,
        &format!("\"{js}\" run --globals{report}{files}"),
        timeout,
        stop,
    )
}
pub(super) fn proof(
    helper: &Path,
    cwd: &Path,
    tool: &str,
    tests: &[String],
    timeout: u64,
    stop: &AtomicBool,
) -> Output {
    let mut files = String::new();
    for file in tests {
        if !file
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b"/._-".contains(&c))
            || file
                .split('/')
                .any(|part| part.is_empty() || part == "." || part == "..")
        {
            return Err("UNSAFE_TEST_NAME".into());
        }
        files.push_str(&format!(" ./{file}"));
    }
    let (exe, args) = match tool {
        "node" => (resolve("node.exe")?, "--test --test-reporter=tap"),
        "python" => (
            resolve("python.exe")?,
            if tests.is_empty() {
                "-B -X utf8 -m unittest discover -v"
            } else {
                "-B -X utf8 -m unittest -v"
            },
        ),
        "pytest" => (
            pytest_python()?,
            "-B -X utf8 -m pytest -p no:cacheprovider --color=no --tb=short -v -o console_output_style=classic",
        ),
        "vitest" => return vitest(helper, cwd, &files, true, timeout, stop),
        _ => return Err("CHECK_TOOL".into()),
    };
    run(helper, cwd, &exe, &format!("{args}{files}"), timeout, stop)
}
pub fn script(helper: &Path, cwd: &Path, ext: &str, timeout: u64, stop: &AtomicBool) -> Output {
    #[cfg(windows)]
    let sys = PathBuf::from(env::var_os("SystemRoot").ok_or(FAIL)?).join("System32");
    let (path, args) = match ext {
        "py" => (resolve("python.exe")?, "-I -B daydream-hook.py"),
        #[cfg(target_os = "linux")]
        "ps1" => (
            resolve("pwsh")?,
            "-NoLogo -NoProfile -NonInteractive -File ./daydream-hook.ps1",
        ),
        #[cfg(windows)]
        "ps1" => (
            sys.join(r"WindowsPowerShell\v1.0\powershell.exe"),
            "-NoLogo -NoProfile -NonInteractive -File .\\daydream-hook.ps1",
        ),
        #[cfg(windows)]
        "bat" => (sys.join("cmd.exe"), "/d /c .\\daydream-hook.bat"),
        #[cfg(windows)]
        "cmd" => (sys.join("cmd.exe"), "/d /c .\\daydream-hook.cmd"),
        "sh" => (resolve("sh.exe")?, "./daydream-hook.sh"),
        "js" => (resolve("node.exe")?, "daydream-hook.js"),
        "cjs" => (resolve("node.exe")?, "daydream-hook.cjs"),
        "mjs" => (resolve("node.exe")?, "daydream-hook.mjs"),
        _ => return Err("HOOK_TYPE".into()),
    };
    run(helper, cwd, &path, args, timeout, stop)
}
#[cfg(target_os = "linux")]
fn linux_args(args: &str) -> Result<Vec<&str>> {
    // Only Vitest has a path supplied separately from the fixed switches.
    // It can contain spaces. No shell, variable expansion or interpolation.
    let mut argv = Vec::new();
    let rest = if let Some(tail) = args.strip_prefix('"') {
        let (module, rest) = tail.split_once("\" ").ok_or(FAIL)?;
        if !Path::new(module).is_absolute() {
            return Err(FAIL.into());
        }
        argv.push(module);
        rest
    } else {
        args
    };
    if rest.contains(['"', '\0', '\r', '\n']) {
        return Err(FAIL.into());
    }
    argv.extend(rest.split_ascii_whitespace());
    Ok(argv)
}

fn cancel(mut child: std::process::Child, input: std::process::ChildStdin) {
    // Let the Linux helper receive EOF and kill the process group, including
    // adopted grandchildren, before resorting to terminating the helper.
    drop(input);
    #[cfg(target_os = "linux")]
    {
        let until = std::time::Instant::now() + Duration::from_secs(5);
        while std::time::Instant::now() < until {
            match child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => thread::sleep(Duration::from_millis(20)),
                Err(_) => break,
            }
        }
    }
    let _ = child.kill();
    let _ = child.wait();
}
fn run(
    helper: &Path,
    cwd: &Path,
    path: &Path,
    args: &str,
    timeout: u64,
    stop: &AtomicBool,
) -> Output {
    if !path.is_absolute() || !path.is_file() {
        return Err(FAIL.into());
    }
    let exe = path.to_str().ok_or(FAIL)?;
    #[cfg(target_os = "linux")]
    let command = {
        use std::os::unix::fs::MetadataExt;
        let meta = path.metadata().map_err(|_| FAIL)?;
        serde_json::to_string(&(meta.dev(), meta.ino(), linux_args(args)?)).map_err(|_| FAIL)?
    };
    #[cfg(windows)]
    let command = format!("\"{exe}\" {args}");
    let mut packet = b"DDJ6".to_vec();
    packet.extend(((timeout.min(300) * 1000) as u32).to_le_bytes());
    wide(&mut packet, exe);
    wide(&mut packet, &command);
    wide(&mut packet, cwd.to_str().ok_or(FAIL)?);
    let mut block = String::new();
    #[cfg(target_os = "linux")]
    {
        block.push_str("LANG=C.UTF-8\0");
        let dirs = env::var_os("PATH").unwrap_or_default();
        let path = env::join_paths(env::split_paths(&dirs).filter(|p| p.is_absolute()))
            .map_err(|_| FAIL)?;
        block.push_str(&format!("PATH={}\0", path.to_str().ok_or(FAIL)?));
        for name in ["HOME", "CARGO_HOME", "RUSTUP_HOME", "TMPDIR", "VIRTUAL_ENV"] {
            if let Ok(s) = env::var(name)
                && Path::new(&s).is_absolute()
            {
                block.push_str(&format!("{name}={s}\0"))
            }
        }
    }
    #[cfg(windows)]
    for name in [
        "CARGO_HOME",
        "LOCALAPPDATA",
        "PATH",
        "PATHEXT",
        "RUSTUP_HOME",
        "SystemRoot",
        "TEMP",
        "TMP",
        "USERPROFILE",
        "WINDIR",
    ] {
        if let Ok(s) = env::var(name) {
            block.push_str(&format!("{name}={s}\0"))
        }
    }
    block.push('\0');
    wide(&mut packet, &block);
    packet.extend(0u32.to_le_bytes());
    let mut cmd = Command::new(helper);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x08000000);
    }
    #[cfg(target_os = "linux")]
    cmd.env_clear();
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .current_dir(cwd)
        .spawn()
        .map_err(|_| FAIL)?;
    let mut input = child.stdin.take().ok_or(FAIL)?;
    let mut out = child.stdout.take().ok_or(FAIL)?;
    let err = collect(child.stderr.take().ok_or(FAIL)?);
    let mut id = [0; 8];
    if input.write_all(&packet).is_err()
        || out.read_exact(&mut id).is_err()
        || &id[..4] != b"DDRG"
        || stop.load(Ordering::Acquire)
    {
        cancel(child, input);
        return Err(FAIL.into());
    }
    if input.write_all(&[1]).is_err() {
        cancel(child, input);
        return Err(FAIL.into());
    }
    let stdout = collect(out);
    loop {
        if stop.load(Ordering::Acquire) {
            cancel(child, input);
            return Err("CANCELLED".into());
        }
        if let Some(exit) = child.try_wait().map_err(|_| FAIL)? {
            // Never let a failed helper's output forge a success receipt.
            match exit.code() {
                Some(0) => break,
                Some(45) => return Err("CHECK_TIMEOUT".into()),
                _ => return Err(FAIL.into()),
            }
        }
        thread::sleep(Duration::from_millis(40))
    }
    let mut bytes = stdout.join().map_err(|_| FAIL)?;
    let end = bytes.len().checked_sub(8).ok_or(FAIL)?;
    if bytes.get(end..end + 4) != Some(b"ACJW") {
        return Err(FAIL.into());
    }
    let code = u32::from_le_bytes(bytes[end + 4..].try_into().map_err(|_| FAIL)?);
    bytes.truncate(end);
    bytes.extend(err.join().map_err(|_| FAIL)?);
    let log = String::from_utf8_lossy(&bytes).to_string();
    if code == 0 {
        Ok((log, 0, 0))
    } else {
        Err(format!("{FAIL} {code}\n{log}"))
    }
}
