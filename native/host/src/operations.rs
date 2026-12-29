//! User-authorized scripts and receipt-bound checks. Never re-run a process on restart.
use super::*;
use serde::{Deserialize, Serialize};
#[derive(Default)]
pub(super) struct Ops {
    active: HashMap<String, Running>,
    tickets: HashMap<String, Ticket>,
}
struct Ticket {
    run: String,
    node: String,
    key: String,
    attempt: String,
    hash: String,
    expires: Instant,
    ext: String,
}
struct Running {
    job: jobs::Job,
    folder: PathBuf,
    record: Report,
    stopped: bool,
}
#[derive(Serialize, Deserialize)]
struct Plan {
    node: String,
    attempt: String,
    tool: String,
}
#[derive(Serialize, Deserialize)]
struct Report {
    kind: String,
    source: String,
    state: String,
    hash: String,
    time: u64,
    log: String,
}
impl Ops {
    pub(super) fn busy(&self, id: &str) -> bool {
        self.active.contains_key(id)
    }
    pub fn count(&self) -> usize {
        self.active.len()
    }
}
fn report(r: &Run, v: &Report) -> Result<()> {
    save(&r.folder().join(format!("{}.json", v.kind)), v)
}
fn log(value: &str) -> String {
    if dd_pty::looks_secret(value) {
        return "[private output omitted]".into();
    }
    value
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .take(8192)
        .collect()
}
fn summary(r: &Run, running: bool) -> Result<String> {
    let mut out = vec![];
    for kind in ["post", "hook"] {
        let path = r.folder().join(format!("{kind}.json"));
        if !path.try_exists().map_err(|_| "REPORT_IO")? {
            continue;
        }
        let v: Report = read_json(&path)?;
        let status = if !running && v.state == "running" {
            "interrupted"
        } else {
            &v.state
        };
        out.push(format!(
            "{kind}  {status}  {}  {}\n{}\n{}",
            one(&v.source),
            v.time,
            v.hash,
            v.log
        ))
    }
    Ok(out.join("\n"))
}
pub(super) fn hooks(r: &Run, node: &str) -> Result<Vec<String>> {
    if r.pending_selection() {
        return Err("SELECT_CANDIDATE_FIRST".into());
    }
    if r.flow().scope == "read_only" || !r.bot().is_empty() || !r.flow().local_only {
        return Err("LOCAL_PC_ONLY".into());
    }
    let n = &r.flow().nodes[r.flow().idx(node)?];
    if n.kind != "Agent" {
        return Err("SELECT_AGENT_NODE".into());
    }
    let mut sources = vec![n];
    for (i, _) in r.flow().sources(node, "settings") {
        let source = &r.flow().nodes[i];
        if source.kind == "Settings" && r.step_state(&source.id)? == "done" {
            sources.push(source)
        }
    }
    let mut keys = vec![];
    for source in sources {
        for name in source.config["hooks"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str())
        {
            if !keys.contains(&name.to_string()) {
                keys.push(name.to_string())
            }
        }
    }
    Ok(keys)
}
fn configured(r: &Run) -> bool {
    r.bot().is_empty()
        && r.flow()
            .nodes
            .iter()
            .any(|n| n.kind == "Apply" && n.config["postTest"] == true)
}
impl Core {
    pub(super) fn action(&mut self, id: &str, op: &str, args: &[&str]) -> Result<String> {
        if matches!(op, "quote" | "paid") {
            crate::budget::allow(self, self.runs.get(id).ok_or("RUN_NOT_FOUND")?)?;
        }
        if self.ops.active.contains_key(id)
            && !matches!(
                op,
                "status" | "cost" | "diff" | "read" | "files" | "terminal" | "events"
            )
        {
            return Err("JOB_PENDING".into());
        }
        let r = self.runs.get_mut(id).ok_or("RUN_NOT_FOUND")?;
        if matches!(
            op,
            "check"
                | "launch"
                | "generate"
                | "paid"
                | "auto"
                | "complete"
                | "edit"
                | "propose"
                | "apply"
                | "choose"
                | "answer"
                | "question"
                | "retry"
                | "rewind"
        ) {
            sessions::require_open(r)?;
        }
        if op == "apply" && r.flow().scope != "applicable" {
            return Err("SCOPE_DENIED".into());
        }
        let reply = r.call(&self.root, op, args)?;
        if let ("check", [node, tool, _]) = (op, args)
            && configured(r)
            && !r.candidate_running()
        {
            let plan = Plan {
                node: node.to_string(),
                attempt: r.attempt(node)?.into(),
                tool: tool.to_string(),
            };
            save(&r.folder().join("post-plan.json"), &plan)?;
        }
        if op == "apply" && r.state() == "applied" {
            let auto = configured(r) && r.folder().join("post-plan.json").is_file();
            if auto {
                let result = self.post(id, None);
                if let Err(e) = result {
                    let v = Report {
                        kind: "post".into(),
                        source: "auto".into(),
                        state: "blocked".into(),
                        hash: String::new(),
                        time: epoch(),
                        log: log(&e),
                    };
                    let _ = report(&self.runs[id], &v);
                }
            } else {
                let _ = self.advance_queue(id);
            }
        }
        Ok(reply)
    }
    fn post(&mut self, id: &str, manual: Option<&str>) -> Result<String> {
        let r = self.runs.get(id).ok_or("RUN_NOT_FOUND")?;
        sessions::require_open(r)?;
        if self.active() >= 16
            || self.ops.active.contains_key(id)
            || r.count() > 0
            || r.state() != "applied"
            || !r.bot().is_empty()
        {
            return Err("POST_UNAVAILABLE".into());
        }
        let tool = if let Some(name) = manual {
            name.to_string()
        } else {
            let p: Plan = read_json(&r.folder().join("post-plan.json"))?;
            if !configured(r)
                || r.step_state(&p.node)? != "done"
                || r.attempt(&p.node)? != p.attempt
                || r.checked().is_empty()
                || r.key().is_empty()
            {
                return Err("POST_STALE".into());
            }
            p.tool
        };
        if !matches!(
            tool.as_str(),
            "python" | "pytest" | "cargo" | "node" | "vitest"
        ) {
            return Err("CHECK_TOOL".into());
        }
        let folder = r.folder().join(format!("verify-{}", nonce()?));
        let copy = r.workspace().test_copy(&folder, true)?;
        let hash = copy.hash.clone();
        let record = Report {
            kind: "post".into(),
            source: tool.clone(),
            state: "running".into(),
            hash,
            time: epoch(),
            log: String::new(),
        };
        report(r, &record)?;
        let cwd = folder.clone();
        let helper = self.root.join(r"dist\DayDream-Job-windows-x64.exe");
        let timeout = r.flow().timeout_sec;
        let job = jobs::Job::spawn(move |stop| {
            let result = jobs::check(&helper, &cwd, &tool, timeout, stop)?;
            copy.verify_inputs()?;
            Ok(result)
        });
        self.ops.active.insert(
            id.into(),
            Running {
                job,
                folder,
                record,
                stopped: false,
            },
        );
        Ok("running".into())
    }
    pub(super) fn operation(&mut self, op: &str, args: &[&str]) -> Result<String> {
        match (op, args) {
            ("post", [id, tool]) => self.post(id, Some(tool)),
            ("jobs", [id]) => summary(
                self.runs.get(*id).ok_or("RUN_NOT_FOUND")?,
                self.ops.active.contains_key(*id),
            ),
            ("jobstop", [id]) => {
                let active = self.ops.active.get_mut(*id).ok_or("NO_JOB")?;
                active.stopped = true;
                active.job.stop();
                Ok("stopping".into())
            }
            ("hook", ["list", id, node]) => {
                Ok(hooks(self.runs.get(*id).ok_or("RUN_NOT_FOUND")?, node)?.join("\n"))
            }
            ("hook", [mode, id, node, name, rest @ ..]) => {
                let r = self.runs.get(*id).ok_or("RUN_NOT_FOUND")?;
                sessions::require_open(r)?;
                if self.active() >= 16
                    || r.state() == "cancelled"
                    || self.ops.active.contains_key(*id)
                    || r.count() != 0
                    || r.workspace().state() != "draft"
                    || !matches!(r.step_state(node)?, "ready" | "waiting" | "done")
                {
                    return Err("HOOK_UNAVAILABLE".into());
                }
                let key = hooks(r, node)?
                    .into_iter()
                    .find(|k| k == name || k.split('@').next() == Some(*name))
                    .ok_or("HOOK_NOT_BOUND")?;
                let (ext, src) = resources::script(&self.dir, &key)?;
                let hash = r.workspace().preview()?.0;
                let attempt = r.attempt(node)?.to_owned();
                self.ops.tickets.retain(|_, t| t.expires > Instant::now());
                if *mode == "preview" && rest.is_empty() && self.ops.tickets.len() < 64 {
                    let ticket = nonce()?;
                    let display = format!("{ticket}\n{key} · {ext} · {hash}\n{src}");
                    self.ops.tickets.insert(
                        ticket,
                        Ticket {
                            run: id.to_string(),
                            node: node.to_string(),
                            key,
                            attempt,
                            hash,
                            ext,
                            expires: Instant::now() + Duration::from_secs(120),
                        },
                    );
                    return Ok(display);
                }
                let ("run", [ticket]) = (*mode, rest) else {
                    return Err("HOOK_APPROVAL".into());
                };
                let t = self.ops.tickets.remove(*ticket).ok_or("HOOK_APPROVAL")?;
                if t.run != *id
                    || t.node != *node
                    || t.key != key
                    || t.attempt != attempt
                    || t.hash != hash
                    || t.ext != ext
                {
                    return Err("HOOK_STALE".into());
                }
                let folder = r.folder().join(format!("verify-{}", nonce()?));
                if r.workspace().test_copy(&folder, false)?.hash != hash {
                    return Err("HOOK_STALE".into());
                }
                let path = folder.join(format!("daydream-hook.{ext}"));
                let mut script =
                    fs::File::create_new(path).map_err(|_| "HOOK_FILENAME_COLLISION")?;
                script
                    .write_all(src.as_bytes())
                    .and_then(|_| script.sync_all())
                    .map_err(|_| "HOOK_WRITE")?;
                drop(script);
                let record = Report {
                    kind: "hook".into(),
                    source: format!("{node} {key}"),
                    state: "running".into(),
                    hash,
                    time: epoch(),
                    log: String::new(),
                };
                report(r, &record)?;
                let cwd = folder.clone();
                let helper = self.root.join(r"dist\DayDream-Job-windows-x64.exe");
                let timeout = r.flow().timeout_sec.min(60);
                let job =
                    jobs::Job::spawn(move |stop| jobs::script(&helper, &cwd, &ext, timeout, stop));
                self.ops.active.insert(
                    id.to_string(),
                    Running {
                        job,
                        folder,
                        record,
                        stopped: false,
                    },
                );
                Ok("running".into())
            }
            _ => Err("JOB_COMMAND".into()),
        }
    }
    pub(super) fn poll_operations(&mut self) {
        let done: Vec<_> = self
            .ops
            .active
            .iter()
            .filter_map(|(id, a)| a.job.poll().map(|v| (id.clone(), v)))
            .collect();
        for (id, v) in done {
            let Some(mut a) = self.ops.active.remove(&id) else {
                continue;
            };
            let Some(r) = self.runs.get(&id) else {
                continue;
            };
            let rec = &mut a.record;
            let post = rec.kind == "post";
            let actual = if post {
                r.workspace().current_receipt()
            } else {
                r.workspace().preview().map(|x| x.0)
            };
            rec.state = if a.stopped {
                "cancelled"
            } else if actual.as_ref() != Ok(&rec.hash) {
                "stale"
            } else if v.is_err() {
                "failed"
            } else {
                "passed"
            }
            .into();
            rec.log = log(&v.map(|v| v.0).unwrap_or_else(|e| e));
            rec.time = epoch();
            // Only the freshly allocated sibling of this run's changes folder.
            if a.folder.parent() == Some(r.folder())
                && a.folder
                    .file_name()
                    .is_some_and(|s| s.to_string_lossy().starts_with("verify-"))
            {
                let _ = fs::remove_dir_all(&a.folder);
            }
            if report(r, rec).is_ok() && post && rec.state == "passed" {
                let _ = self.advance_queue(&id);
            }
        }
    }
}
