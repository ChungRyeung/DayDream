//! DayDream portable desktop service. A single dispatcher owns the profile,
//! scheduling, approvals, and all input routing. Never replay on disconnect.
#![forbid(unsafe_code)]
mod bots;
mod budget;
mod catalog;
mod compat;
mod console;
mod decisions;
mod direct;
mod expand;
mod flow;
mod http;
mod inference;
mod jobs;
mod mobile;
mod operations;
mod outbox;
mod preferences;
mod project;
mod project_policy;
mod resources;
mod review;
mod run;
mod sessions;
mod usage;

use dd_storage::Profile;
use flow::Flow;
use http::{Listener, Request, Response};
use run::Run;
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::mpsc,
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};
type Result<T> = std::result::Result<T, String>;

#[cfg(target_os = "linux")]
const JOB_BIN: &str = "daydream-job";
#[cfg(target_os = "linux")]
const PTY_BIN: &str = "daydream-pty";
#[cfg(not(target_os = "linux"))]
const JOB_BIN: &str = r"dist\DayDream-Job-windows-x64.exe";
#[cfg(not(target_os = "linux"))]
const PTY_BIN: &str = r"dist\DayDream-Pty-windows-x64.exe";

#[cfg(target_os = "linux")]
fn canonical_text(path: &Path) -> Option<&str> {
    path.to_str()
}
#[cfg(not(target_os = "linux"))]
fn canonical_text(path: &Path) -> Option<&str> {
    path.to_str()?.strip_prefix(r"\\?\")
}

fn read_options() -> fs::OpenOptions {
    let mut opts = fs::OpenOptions::new();
    opts.read(true);
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        opts.custom_flags(0x0020_0000);
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    opts
}

/// Check an inline canvas with the same expansion and validation used by the
/// host, without opening a profile or starting an agent. A stored reference
/// must first be resolved by the host's profile-aware preview operation.
pub fn validate_canvas(raw: &str) -> std::result::Result<(), String> {
    expand::expand(raw)?.validate()
}

fn epoch() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs()
}
fn nonce() -> Result<String> {
    let mut b = [0; 16];
    getrandom::fill(&mut b).map_err(|_| "NO_ENTROPY")?;
    Ok(format!("{:032x}", u128::from_be_bytes(b)))
}
fn valid_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:".contains(&b))
}
fn one(s: &str) -> String {
    s.chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .take(4096)
        .collect()
}
fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<T> {
    let m = fs::symlink_metadata(path).map_err(|_| "RECORD_MISSING")?;
    if !m.is_file() || m.len() > 32 * 1024 * 1024 {
        return Err("INVALID_RECORD".into());
    }
    serde_json::from_slice(&fs::read(path).map_err(|_| "RECORD_IO")?)
        .map_err(|_| "INVALID_RECORD".into())
}
fn write(path: &Path, bytes: &[u8]) -> Result<()> {
    let _pin = dd_owner::ntfs::pin_parent(path.to_str().ok_or("INVALID_PATH")?)
        .map_err(|_| "PRIVATE_PATH")?;
    let temp = path.with_file_name(format!(".{}.tmp", nonce()?));
    let mut f = fs::File::create_new(&temp).map_err(|_| "SAVE_FAILED")?;
    f.write_all(bytes)
        .and_then(|_| f.sync_all())
        .map_err(|_| "SAVE_FAILED")?;
    drop(f);
    fs::rename(&temp, path).map_err(|_| "SAVE_FAILED".into())
}
fn save<T: serde::Serialize>(p: &Path, value: &T) -> Result<()> {
    let b = serde_json::to_vec(value).map_err(|_| "INVALID_RECORD")?;
    if b.len() > 32 * 1024 * 1024 {
        return Err("RECORD_LIMIT".into());
    }
    write(p, &b)
}

struct Core {
    consoles: console::Pool,
    bot_polls: bots::poll::Polls,
    ops: operations::Ops,
    profile: Profile,
    root: PathBuf,
    dir: PathBuf,
    runs: HashMap<String, Run>,
    bots: bots::Bots,
    missing: Vec<String>,
    shutdown: bool,
}
impl Core {
    fn open(root: &Path, base: &Path) -> Result<Self> {
        let profile = Profile::acquire()?;
        let id = profile.generation();
        if !valid_id(id) {
            return Err("INVALID_PROFILE_ID".into());
        }
        let dir = base.join(id);
        for folder in [base, &dir] {
            if !folder.try_exists().map_err(|_| "PROFILE_IO")? {
                fs::create_dir(folder).map_err(|_| "PROFILE_IO")?
            }
            dd_owner::ntfs::pin_parent(folder.join("endpoint").to_str().ok_or("PROFILE_IO")?)
                .map_err(|_| "PROFILE_IO")?;
        }
        let mut runs = HashMap::new();
        let mut missing = vec![];
        for item in fs::read_dir(&dir).map_err(|_| "PROFILE_IO")? {
            let item = item.map_err(|_| "PROFILE_IO")?;
            let name = item.file_name().to_string_lossy().into_owned();
            if name.len() != 32
                || !name.bytes().all(|c| c.is_ascii_hexdigit())
                || !item.file_type().is_ok_and(|f| f.is_dir())
            {
                continue;
            }
            match Run::load(item.path()) {
                Ok(run) => {
                    runs.insert(name, run);
                }
                Err(_) => missing.push(name),
            }
        }
        let bots = bots::Bots::load(&dir)?;
        Ok(Self {
            consoles: Default::default(),
            ops: operations::Ops::default(),
            bot_polls: Default::default(),
            profile,
            root: root.into(),
            dir,
            runs,
            bots,
            missing,
            shutdown: false,
        })
    }
    fn active(&self) -> usize {
        self.runs.values().map(Run::count).sum::<usize>() + self.ops.count() + self.consoles.count()
    }
    fn create(&mut self, mut flow: Flow, bot: String) -> Result<String> {
        flow.bind(&self.dir)?;
        if !bot.is_empty() && flow.paid() {
            return Err("PAID_BLOCKED".into());
        }
        let id = nonce()?;
        let run = Run::create(self.dir.join(&id), flow, bot)?;
        self.runs.insert(id.clone(), run);
        Ok(id)
    }
    fn list(&self, receipts: bool) -> String {
        let mut rows = self
            .runs
            .iter()
            .filter(|(_, r)| {
                !receipts
                    || matches!(
                        r.state(),
                        "review" | "applied" | "undone" | "recovery_required" | "restored"
                    )
            })
            .collect::<Vec<_>>();
        rows.sort_by_key(|(_, r)| std::cmp::Reverse(r.created()));
        rows.iter()
            .map(|(id, r)| r.line(id))
            .collect::<Vec<_>>()
            .join("\n")
    }
    fn shareable(&self, args: &[&str]) -> Result<()> {
        if !args
            .first()
            .and_then(|id| self.runs.get(*id))
            .is_some_and(Run::shareable)
        {
            return Err("PC_ONLY".into());
        }
        Ok(())
    }
    fn call(&mut self, op: &str, args: &[&str]) -> Result<String> {
        if op == "studio" {
            if args.first() == Some(&"open") && self.active() >= 16 {
                return Err("CAPACITY".into());
            }
            return self.consoles.call(&self.root, &self.dir, args);
        }
        if op == "outbox" {
            return outbox::command(self, args);
        }
        match (op, args) {
            ("request", [key]) if key.len() == 32 => outbox::command(self, &["get", key]),
            ("request", [key]) => Ok(compat::control::Controls::load(self)?
                .receipt(self, key)?
                .to_string()),
            ("preview", [raw, "routes"]) => {
                let flow = expand::resolve(&self.dir, &self.profile, raw)?;
                project_policy::bind(&self.dir, &flow)?;
                flow.route_preview()
            }
            ("start", [raw, choices]) => {
                let mut flow = expand::resolve(&self.dir, &self.profile, raw)?;
                flow.select_routes(choices)?;
                let id = self.create(flow, String::new())?;
                self.runs.get_mut(&id).ok_or("RUN_NOT_FOUND")?.arm_routes();
                Ok(id)
            }
            ("start", [raw]) => self.create(
                expand::resolve(&self.dir, &self.profile, raw)?,
                String::new(),
            ),
            ("list", []) => Ok(self.list(false)),
            ("list", ["interruptions"]) => {
                let mut rows = self.runs.iter().collect::<Vec<_>>();
                rows.sort_by_key(|(_, run)| std::cmp::Reverse(run.created()));
                Ok(rows
                    .into_iter()
                    .flat_map(|(id, run)| run.interruptions(id))
                    .take(500)
                    .collect::<Vec<_>>()
                    .join("\n"))
            }
            ("preview", [raw]) => {
                let flow = expand::resolve(&self.dir, &self.profile, raw)?;
                project_policy::bind(&self.dir, &flow)?;
                serde_json::to_string_pretty(&flow).map_err(|_| "INVALID_FLOW".into())
            }
            ("project-output", [raw, id]) => {
                let output = expand::project_output(raw, id)?;
                let flow = expand::resolve(&self.dir, &self.profile, &output)?;
                project_policy::bind(&self.dir, &flow)?;
                Ok(output)
            }
            ("info", []) => {
                let names = ["codex", "claude", "ollama"]
                    .iter()
                    .map(|p| {
                        format!(
                            "{p}  {}",
                            if dd_pty::available(p) {
                                "설치됨"
                            } else {
                                "확인 필요"
                            }
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                Ok(format!(
                    "DayDream {} · Rust · HTTP / {}\n실행 기록 {} · 활동 중 {} / 16\n{names}\n기록 확인 필요 {}\n{}",
                    env!("CARGO_PKG_VERSION"),
                    if cfg!(windows) { "ConPTY" } else { "Linux PTY" },
                    self.runs.len(),
                    self.active(),
                    self.missing.len(),
                    self.missing.join("\n")
                ))
            }
            ("models", [name]) if direct::supported(name) => Ok(direct::models(name)?.join("\n")),
            ("models", [name]) => Ok(inference::models(name)?.join("\n")),
            ("resource", fields) => resources::command(&self.dir, op, fields),
            // `decision RUN` is the approval record. Board commands always
            // include a verb and a project, never shadow the run query.
            ("board", fields) | ("decision", fields @ [_, _, ..]) => self.decisions(fields),
            ("bot", fields) => self.bot_command(fields),
            ("subflow", fields) => expand::library(&self.dir, &self.profile, fields),
            ("preferences", fields) => preferences::command(&self.dir, fields),
            ("policy", fields) => project_policy::command(self, fields),
            ("session", fields) => self.session(fields),
            ("replay", fields) => self.replay(fields),
            ("usage", fields) if !fields.is_empty() => usage::command(self, fields),
            ("legacy" | "library", fields) => self.library(op, fields),
            ("git", fields) => self.project(fields),
            ("workspace", fields) => self.workspace_command(fields),
            ("review", fields) => self.review_command(fields),
            ("team", [_, "consult", ..]) if self.active() >= 16 => Err("CAPACITY".into()),
            ("read", [id, node, file]) => self
                .runs
                .get(*id)
                .ok_or("RUN_NOT_FOUND")?
                .node_workspace(node)?
                .read_selected(file),
            ("jobs" | "jobstop" | "hook" | "post", fields) => self.operation(op, fields),
            (
                "history" | "usage" | "skills" | "devices" | "bots" | "automation" | "receipts",
                [],
            ) => {
                let native = match op {
                    "bots" | "automation" => self.bots.summary(),
                    "receipts" => self.list(true),
                    "history" => self.list(false),
                    "skills" => resources::command(&self.dir, "resource", &["list"])?,
                    _ => String::new(),
                };
                let usage = if op == "usage" {
                    self.runs.values().flat_map(Run::usage).collect()
                } else {
                    vec![]
                };
                let old = catalog::summary(&self.profile, op, usage)?;
                Ok(format!("{native}\n{old}").trim().to_string())
            }
            ("down", []) => {
                if self.active() > 0 {
                    return Err("ACTIVE_JOBS".into());
                }
                self.shutdown = true;
                Ok("OK".into())
            }
            (
                "generate" | "launch" | "paid" | "check" | "auto" | "local-run" | "advice-send",
                _,
            ) if self.active() >= 16 => Err("CAPACITY".into()),
            (_, [id, fields @ ..]) => self.action(id, op, fields),
            _ => Err("INVALID_REQUEST".into()),
        }
    }
}
fn authorize(req: &Request, port: u16, key: &str) -> bool {
    let h = &req.headers;
    let rpc = req.method == "POST"
        && (req.target == "/rpc" || compat::control::matches(&req.target))
        && h.get("content-type")
            .is_some_and(|s| s == "application/json");
    let watch = req.method == "GET" && req.body.is_empty() && req.target.starts_with("/api/");
    (rpc || watch)
        && !h.contains_key("origin")
        && !h.contains_key("sec-fetch-site")
        && h.get("host") == Some(&format!("127.0.0.1:{port}"))
        && h.get("authorization") == Some(&format!("Bearer {key}"))
}
fn rpc(req: &Request, call: impl FnOnce(&str, &[&str]) -> Result<String>) -> Response {
    let result = match serde_json::from_slice::<(String, Vec<String>)>(&req.body) {
        // The dashboard adds call purpose and local hour after the page.
        // Only its read-only desk query has this larger wire format.
        Ok((op, args))
            if args.len() <= 12 || (op == "usage" && args.len() == 14 && args[0] == "desk") =>
        {
            call(&op, &args.iter().map(String::as_str).collect::<Vec<_>>())
        }
        _ => Err("INVALID_RPC".into()),
    };
    let reply = match result {
        Ok(text) => (true, text),
        Err(text) => (false, text),
    };
    Response::json(serde_json::to_vec(&reply).expect("string response"))
}
struct Endpoint(PathBuf);
impl Drop for Endpoint {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}
pub fn serve(root: &Path) -> Result<()> {
    #[cfg(target_os = "linux")]
    #[allow(deprecated)] // rustls ring provider is available in the Linux cross build
    let _ = rustls::crypto::ring::default_provider().install_default();
    let folder = dd_client::folder()?;
    let mut core = Core::open(root, &folder)?;
    let (tx, rx) = mpsc::sync_channel(16);
    let listener = Listener::bind(0, false, tx.clone())?;
    let snapshot_epoch = nonce()?;
    let mut controls = compat::control::Controls::load(&core)?;
    let mut feed = compat::events::Feed::default();
    let port = listener.port()?;
    let key = nonce()? + &nonce()?;
    let path = folder.join("endpoint");
    write(
        &path,
        format!("{port} {} {key}", std::process::id()).as_bytes(),
    )?;
    let _guard = Endpoint(path);
    let mut mobile = mobile::Mobile::default();
    let mut phone: Option<Listener> = None;
    let mut idle = Instant::now();
    let mut last = epoch();
    while !core.shutdown {
        listener.accept();
        if let Some(server) = &phone {
            server.accept()
        }
        let active = core.active() > 0;
        if active || mobile.enabled() || core.bots.enabled() {
            idle = Instant::now()
        }
        if idle.elapsed().as_secs() >= 600 && listener.idle() {
            break;
        }
        if epoch() != last {
            last = epoch();
            if !core.profile.valid() {
                return Err("PROFILE_CHANGED".into());
            }
            mobile.tick(&core);
            if core.bots.enabled() {
                core.schedules()?
            }
        }
        core.consoles.poll();
        core.poll_operations();
        core.poll_routes()?;
        for run in core
            .runs
            .values_mut()
            .filter(|r| r.count() > 0 || r.state() == "reject_pending")
        {
            run.tick(&core.root)?
        }
        let Ok(d) = rx.recv_timeout(Duration::from_millis(if active { 14 } else { 65 })) else {
            continue;
        };
        let req = d.request;
        let response = if d.mobile {
            mobile.dispatch(req, &mut core)
        } else if authorize(&req, port, &key) {
            idle = Instant::now();
            if req.method == "GET" {
                feed.get(&core, &req, &snapshot_epoch, &controls)
            } else if req.target != "/rpc" {
                controls.dispatch(&mut core, &req, &snapshot_epoch)
            } else {
                rpc(&req, |op, args| {
                    outbox::deliver(
                        &mut core,
                        req.headers.get("x-daydream-request"),
                        op,
                        |core| {
                            if op == "mobile" {
                                let (cmd, fields) = args.split_first().ok_or("MOBILE_COMMAND")?;
                                if *cmd == "share" {
                                    core.shareable(fields)?
                                }
                                let first = *cmd == "enable" && phone.is_none();
                                if first {
                                    phone = Some(Listener::bind(8766, true, tx.clone())?)
                                }
                                let result = mobile.owner(cmd, fields, core);
                                if !mobile.enabled() {
                                    phone = None
                                }
                                return result;
                            }
                            core.call(op, args)
                        },
                    )
                })
            }
        } else {
            Response::plain(403, "DENIED")
        };
        let _ = d.send.send(response);
    }
    let wait = Instant::now();
    while !listener.idle() && wait.elapsed().as_secs() < 4 {
        std::thread::sleep(Duration::from_millis(5))
    }
    Ok(())
}
