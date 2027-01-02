//! Live studio's independent PC consoles. The four roles are fixed like the
//! web studio. No workflow inputs, project files, credentials or user-chosen
//! process names cross this boundary. History contains only role and outcome.
use super::{Duration, Instant, Path, PathBuf, Result, fs, mpsc, nonce, one};
use std::fmt::Write as _;

const ROLES: [(&str, &str, &str); 4] = [
    ("plan", "ollama", "계획"),
    ("code", "codex", "코딩"),
    ("test", "claude", "테스트"),
    ("review", "codex", "리뷰"),
];
const WINDOW: Duration = Duration::from_secs(30 * 60);
const GONE: &str = "TERMINAL_CLOSED";
const STALE: &str = "TERMINAL_CHANGED";
pub(crate) fn remaining(until: Instant) -> u64 {
    until
        .saturating_duration_since(Instant::now())
        .as_millis()
        .div_ceil(1000) as u64
}
// Only the opaque PC-local reference appears in the selector. The provider
// conversation ID and account binding are kept by dd_pty in memory.
#[derive(Clone)]
struct Bookmark {
    reference: String,
    model: String,
    directory: PathBuf,
    saved: dd_pty::Conversation,
    expires: Instant,
}
type Opened = (dd_pty::Terminal, Option<Bookmark>);
enum Job {
    Opening(mpsc::Receiver<Result<Opened>>),
    Live(Box<dd_pty::Terminal>),
    Closed(&'static str),
}
struct Session {
    linked: bool,
    bookmark: Option<Bookmark>,
    key: String,
    model: String,
    dir: PathBuf,
    job: Job,
    parked: Option<Instant>,
    screen: dd_terminal::Terminal,
    cols: u16,
    rows: u16,
    touched: Instant,
    staged: bool,
}
impl Session {
    fn close(&mut self, reason: &'static str) {
        if let Job::Live(p) = &mut self.job {
            p.cancel();
        }
        self.job = Job::Closed(reason);
        self.parked = None;
        self.screen = dd_terminal::Terminal::new(self.cols, self.rows);
        // Never traverse or remove files that may have been created in it.
        if !self.linked {
            let _ = fs::remove_dir(&self.dir);
        }
    }
    fn poll(&mut self) {
        if let Job::Opening(rx) = &self.job {
            match rx.try_recv() {
                Ok(Ok((p, saved))) => {
                    self.linked = saved.is_some();
                    self.bookmark = saved;
                    self.job = Job::Live(Box::new(p));
                }
                Err(mpsc::TryRecvError::Empty) if self.touched.elapsed().as_secs() < 60 => return,
                _ => return self.close("CLI_OPEN_FAILED"),
            }
        }
        if let Job::Live(p) = &mut self.job {
            if let Some(until) = self.parked {
                if Instant::now() >= until {
                    return self.close("EXPIRED");
                }
            } else if self.touched.elapsed().as_secs() >= 120 {
                return self.close("DISCONNECTED");
            }
            match p.poll() {
                Ok((text, None)) => {
                    if !text.is_empty() {
                        self.screen.feed(text.as_bytes());
                    }
                }
                Ok((_, Some(0))) => self.close("EXITED"),
                _ => self.close("CLI_EXIT"),
            }
        }
    }
    fn tty(&mut self) -> Result<&mut dd_pty::Terminal> {
        if self.parked.is_some() {
            return Err("TERMINAL_PARKED".into());
        }
        self.touched = Instant::now();
        match &mut self.job {
            Job::Live(p) => Ok(p),
            _ => Err(GONE.into()),
        }
    }
    fn park(&mut self, detach: bool) -> Result<()> {
        if !matches!(self.job, Job::Live(_))
            || self.parked.is_some() == detach
            || self.parked.is_some_and(|t| Instant::now() >= t)
        {
            return Err(STALE.into());
        }
        // Rotate even when reconnecting to the same process. Queued frames
        // from the previous attachment must not reach a newly focused pane.
        self.key = nonce()?;
        self.touched = Instant::now();
        self.parked = detach.then(|| self.touched + WINDOW);
        Ok(())
    }
}
struct Ticket {
    nonce: String,
    source: String,
    target: usize,
    key: String,
    text: String,
    issued: Instant,
}
#[derive(Default)]
pub(super) struct Pool {
    slots: [Option<Session>; 4],
    history: Vec<Bookmark>,
    preview: Option<Ticket>,
}
fn role(id: &str) -> Result<usize> {
    ROLES
        .iter()
        .position(|r| r.0 == id)
        .ok_or_else(|| "INDEPENDENT_ROLE".into())
}
fn transfer(raw: &str) -> Result<String> {
    // One plain sentence only. Some provider consoles do not negotiate
    // bracketed paste and treat even an embedded newline as submission.
    let text = raw.replace("\r\n", "\n");
    if text.chars().any(|c| {
        (c.is_control() && !matches!(c, '\n' | '\t'))
            || matches!(c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
    }) || text
        .lines()
        .any(|s| s.trim_start().starts_with(['/', '!', '>', '@', '\\']))
    {
        return Err("PLAIN_TEXT_REQUIRED".into());
    }
    let text = text.replace(['\n', '\t'], " ").trim().to_owned();
    let lower = text.to_ascii_lowercase();
    let sensitive = [
        "token",
        "passwd",
        "cookie",
        "authorization",
        "비밀번호",
        "시크릿",
    ]
    .iter()
    .any(|key| {
        lower.match_indices(key).any(|(i, _)| {
            lower[i + key.len()..]
                .trim_start_matches([' ', '\'', '"'])
                .starts_with([':', '='])
        })
    });
    let hidden = [
        "<think",
        "</think",
        "<analysis",
        "</analysis",
        "<reasoning",
        "</reasoning",
        "bearer ",
    ]
    .iter()
    .any(|s| lower.contains(s));
    let jwt = lower
        .split(|c: char| !(c.is_ascii_alphanumeric() || "._-".contains(c)))
        .any(|chunk| {
            let mut parts = chunk.split('.');
            [12, 12, 8]
                .iter()
                .all(|&n| parts.next().is_some_and(|part| part.len() >= n))
        });
    if text.encode_utf16().count() > 2048
        || text.is_empty()
        || sensitive
        || hidden
        || jwt
        || dd_pty::looks_secret(&text)
    {
        return Err("PLAIN_TEXT_REQUIRED".into());
    }
    Ok(text)
}
impl Pool {
    pub fn count(&self) -> usize {
        self.slots
            .iter()
            .flatten()
            .filter(|s| !matches!(s.job, Job::Closed(_)))
            .count()
    }
    pub fn pids(&self) -> impl Iterator<Item = u32> + '_ {
        self.slots.iter().flatten().filter_map(|s| {
            if let Job::Live(p) = &s.job {
                Some(p.pid())
            } else {
                None
            }
        })
    }
    pub fn poll(&mut self) {
        for s in self.slots.iter_mut().flatten() {
            s.poll();
            if let Some(entry) = s.bookmark.take() {
                self.history.retain(|b| b.reference != entry.reference);
                self.history.insert(0, entry);
            }
        }
        self.history.retain(|b| {
            if !b.saved.expired() {
                return true;
            }
            if !self
                .slots
                .iter()
                .flatten()
                .any(|s| s.dir == b.directory && !matches!(s.job, Job::Closed(_)))
            {
                let _ = fs::remove_dir(&b.directory);
            }
            false
        });
        if self
            .preview
            .as_ref()
            .is_some_and(|p| p.issued.elapsed().as_secs() >= 60)
        {
            self.preview = None;
        }
    }
    fn open(
        &mut self,
        root: &Path,
        base: &Path,
        i: usize,
        model: &str,
        action: &str,
    ) -> Result<String> {
        if let Some(s) = &self.slots[i]
            && !matches!(s.job, Job::Closed(_))
        {
            return Err("TTY_IN_USE".into());
        }
        let provider = ROLES[i].1;
        if !action.is_empty() && provider != "claude" {
            return Err("CLAUDE_RESUME_UNAVAILABLE".into());
        }
        if model.len() > 128
            || (provider == "ollama" && model.is_empty())
            || !model
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".-_:/".contains(&c))
            || dd_pty::looks_secret(model)
        {
            return Err("INVALID_MODEL".into());
        }
        let key = nonce()?;
        let (dir, mut saved) = match action {
            "" | "remember" => {
                let dir = base.join(format!("ac-console-{}", nonce()?));
                let entry = if action == "remember" {
                    if self.history.len() >= 8 {
                        return Err("FORGET_OLD_CONVERSATION".into());
                    }
                    let mut random = [0; 16];
                    getrandom::fill(&mut random).map_err(|_| "NO_ENTROPY")?;
                    Some(Bookmark {
                        reference: nonce()?,
                        model: model.into(),
                        directory: dir.clone(),
                        saved: dd_pty::Conversation::new(dir.clone(), random),
                        expires: Instant::now() + Duration::from_secs(7200),
                    })
                } else {
                    None
                };
                fs::create_dir(&dir).map_err(|_| "CONSOLE_CREATE")?;
                (dir, entry)
            }
            reference => {
                let prior = self
                    .history
                    .iter()
                    .find(|b| b.reference == reference && b.model == model && !b.saved.expired())
                    .ok_or("CLAUDE_RESUME_UNAVAILABLE")?;
                (prior.directory.clone(), Some(prior.clone()))
            }
        };
        let helper = root.join(crate::PTY_BIN);
        let private = dir.clone();
        let name = model.to_string();
        let (tx, rx) = mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let opened = match &mut saved {
                Some(b) => b.saved.open(&helper, &name),
                None => dd_pty::launch(&helper, provider, &name, &private),
            }
            .and_then(|mut p| {
                p.resize(100, 28)?;
                Ok((p, saved))
            });
            let _ = tx.send(opened);
        });
        self.slots[i] = Some(Session {
            linked: !matches!(action, "" | "remember"),
            bookmark: None,
            key,
            model: model.into(),
            dir,
            job: Job::Opening(rx),
            parked: None,
            screen: dd_terminal::Terminal::new(100, 28),
            cols: 100,
            rows: 28,
            touched: Instant::now(),
            staged: false,
        });
        Ok("OK".into())
    }
    fn status(&self) -> String {
        let mut out = "running\t\t독립 CLI".to_string();
        for (index, (role, provider, name)) in ROLES.iter().enumerate() {
            let mut cols = 100;
            let mut rows = 28;
            let mut key = "";
            let mut model = "";
            let mut held = String::new();
            let (state, mode, label) = match self.slots[index].as_ref() {
                None => ("ready", "", name.to_string()),
                Some(s) => {
                    cols = s.cols;
                    rows = s.rows;
                    model = &s.model;
                    key = &s.key;
                    match s.job {
                        Job::Opening(_) => ("running", "job", format!("{name} · 연결 중")),
                        Job::Closed(reason) => ("done", "", format!("{name} · 종료 ({reason})")),
                        Job::Live(_) => {
                            if let Some(until) = s.parked {
                                held = format!("\tlease={key}:{}", remaining(until));
                            }
                            ("running", "pty", format!("{name} · {provider}"))
                        }
                    }
                }
            };
            let x = index % 2 * 310;
            let y = index / 2 * 185;
            let _ = write!(
                out,
                "\n{role}\t{state}\t{provider}\t{label}\t{role}\t{x}\t{y}\t\t{key}\t{}\t{cols}\t{rows}\t{mode}{held}",
                one(model)
            );
        }
        out
    }
    fn session(&mut self, i: usize, key: &str) -> Result<&mut Session> {
        let s = self.slots[i].as_mut().ok_or(GONE)?;
        if s.key != key {
            return Err(STALE.into());
        }
        Ok(s)
    }
    pub fn call(&mut self, root: &Path, dir: &Path, args: &[&str]) -> Result<String> {
        self.poll();
        if args == ["status"] {
            return Ok(self.status());
        }
        if let ["open", id, model, mode @ ..] = args
            && mode.len() <= 1
        {
            return self.open(
                root,
                dir,
                role(id)?,
                model,
                mode.first().copied().unwrap_or(""),
            );
        }
        if args == ["conversations"] {
            return Ok(self
                .history
                .iter()
                .map(|b| format!("{}\t{}\t{}", b.reference, b.model, remaining(b.expires)))
                .collect::<Vec<_>>()
                .join("\n"));
        }
        if let ["forget", reference] = args {
            let idx = self
                .history
                .iter()
                .position(|b| b.reference == *reference)
                .ok_or("CLAUDE_RESUME_UNAVAILABLE")?;
            if self
                .slots
                .iter()
                .flatten()
                .any(|s| s.dir == self.history[idx].directory && !matches!(s.job, Job::Closed(_)))
            {
                return Err("TTY_IN_USE".into());
            }
            let _ = fs::remove_dir(&self.history.remove(idx).directory);
            return Ok("OK".into());
        }
        let [op, id, values @ .., key] = args else {
            return Err("CONSOLE_ACTION".into());
        };
        let i = role(id)?;
        let s = self.session(i, key)?;
        match (*op, values) {
            ("close", []) if !matches!(s.job, Job::Closed(_)) => s.close("STOPPED"),
            ("detach", []) => s.park(true)?,
            ("attach", []) => s.park(false)?,
            ("terminal", []) => {
                s.tty()?;
                return Ok(s.screen.lines().join("\n"));
            }
            ("resize", [c, r]) => {
                let c = c
                    .parse::<u16>()
                    .ok()
                    .filter(|n| (20..=420).contains(n))
                    .ok_or("SIZE")?;
                let r = r
                    .parse::<u16>()
                    .ok()
                    .filter(|n| (6..=190).contains(n))
                    .ok_or("SIZE")?;
                s.tty()?.resize(c, r)?;
                s.screen.resize(c, r);
                s.cols = c;
                s.rows = r;
            }
            ("input", [text]) if !text.is_empty() && text.encode_utf16().count() <= 8192 => {
                if dd_pty::looks_secret(text) {
                    return Err("SECRET_BLOCKED".into());
                }
                s.tty()?.input(text)?;
                if matches!(*text, "\r" | "\x03") {
                    s.staged = false;
                }
            }
            ("preview", [dest, attempt, raw]) => {
                s.tty()?;
                let target = role(dest)?;
                if target == i {
                    return Err("SAME_TERMINAL".into());
                }
                let to = self.session(target, attempt)?;
                to.tty()?;
                if to.staged {
                    return Err("TTY_ALREADY_STAGED".into());
                }
                let ticket = nonce()?;
                let text = transfer(raw)?;
                let response = format!("{ticket}\n{text}");
                self.preview = Some(Ticket {
                    nonce: ticket,
                    source: key.to_string(),
                    target,
                    key: attempt.to_string(),
                    text,
                    issued: Instant::now(),
                });
                return Ok(response);
            }
            ("place", [ticket]) => {
                s.tty()?;
                let pending = self
                    .preview
                    .take()
                    .filter(|t| {
                        t.nonce == *ticket && t.source == *key && t.issued.elapsed().as_secs() < 60
                    })
                    .ok_or(STALE)?;
                let to = self.session(pending.target, &pending.key)?;
                if to.staged {
                    return Err("TTY_ALREADY_STAGED".into());
                }
                to.tty()?
                    .input(&format!("\x1b[200~{}\x1b[201~", pending.text))?;
                to.staged = true;
            }
            _ => return Err("CONSOLE_ACTION".into()),
        }
        Ok("OK".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fixed_roles_and_reviewed_text() {
        assert!(role("shell").is_err());
        assert_eq!(ROLES[role("test").unwrap()].1, "claude");
        let pool = Pool::default();
        assert_eq!(pool.status().lines().count(), 5);
        assert!(transfer("/login").is_err());
        assert!(transfer("source\n !command").is_err());
        assert!(transfer("first\x1b[201~").is_err());
        for msg in [
            "@file",
            "<analysis>hidden",
            "Bearer private",
            "cookie = data",
            "token: value",
            "a\u{202a}",
        ] {
            assert!(transfer(msg).is_err())
        }
        assert!(transfer(&"a".repeat(2049)).is_err());
        assert_eq!(transfer("a\r\nb").unwrap(), "a b");
    }
    #[test]
    fn closed_console_cannot_rejoin_or_receive_stale_keys() {
        let mut pool = Pool::default();
        pool.slots[1] = Some(Session {
            linked: false,
            bookmark: None,
            key: "current".into(),
            model: String::new(),
            dir: PathBuf::new(),
            job: Job::Closed("STOPPED"),
            parked: None,
            screen: dd_terminal::Terminal::new(100, 28),
            cols: 100,
            rows: 28,
            touched: Instant::now(),
            staged: false,
        });
        assert_eq!(pool.count(), 0);
        assert!(pool.session(1, "old").is_err());
        assert!(pool.session(1, "current").unwrap().park(false).is_err());
        assert_eq!(remaining(Instant::now() - Duration::from_secs(1)), 0);
        assert!(pool.status().contains("STOPPED"));
    }
}
