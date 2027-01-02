//! User-authorized scripts and receipt-bound checks. Never re-run a process on restart.
use super::*;
use serde::{Deserialize, Serialize};
mod events;
#[derive(Default)]
pub(super) struct Ops {
    active: HashMap<String, Running>,
    tickets: HashMap<String, Ticket>,
}
struct Ticket {
    rule: events::Rule,
    run: String,
    node: String,
    key: String,
    attempt: String,
    hash: String,
    expires: Instant,
    ext: String,
}
struct Running {
    hook: Option<events::Rule>,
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
    if r.flow().scope == "read_only" || !r.bot().is_empty() {
        return Err("LOCAL_PC_ONLY".into());
    }
    let index = r.flow().idx(node)?;
    let n = &r.flow().nodes[index];
    if n.kind != "Agent" {
        return Err("SELECT_AGENT_NODE".into());
    }
    if !n.local_agent() {
        return Err("LOCAL_PC_ONLY".into());
    }
    for (i, _) in r.flow().sources(node, "settings") {
        let source = &r.flow().nodes[i];
        if source.kind != "Settings" || r.step_state(&source.id)? != "done" {
            return Err("SETTINGS_NOT_READY".into());
        }
    }
    Ok(crate::expand::effective_settings(r.flow(), index)?["hooks"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect())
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
        if matches!(
            op,
            "apply"
                | "undo"
                | "rewind"
                | "renew"
                | "reject"
                | "cancel"
                | "retry"
                | "edit"
                | "propose"
        ) {
            crate::review::guard_batch(
                &self.dir,
                self.runs.get(id).ok_or("RUN_NOT_FOUND")?.workspace().root(),
            )?;
        }
        self.scoped_action(id, op, args)
    }
    pub(crate) fn scoped_action(&mut self, id: &str, op: &str, args: &[&str]) -> Result<String> {
        if matches!(op, "quote" | "paid" | "advice-preview" | "advice-send") {
            crate::budget::allow(self, self.runs.get(id).ok_or("RUN_NOT_FOUND")?)?;
        }
        if self.ops.active.contains_key(id)
            && !matches!(
                op,
                "status" | "targets" | "cost" | "diff" | "read" | "files" | "terminal" | "events"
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
                | "advice-options"
                | "advice-preview"
                | "advice-send"
                | "auto"
                | "complete"
                | "edit"
                | "propose"
                | "apply"
                | "accept-existing"
                | "excerpt"
                | "adopt-preview"
                | "adopt"
                | "local-info"
                | "local-plan"
                | "local-run"
                | "renew"
                | "reject"
                | "withdraw"
                | "choose"
                | "answer"
                | "question"
                | "retry"
                | "rewind"
                | "skip-review"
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
                tool: if jobs::offline::configured(tool) && !tool.starts_with("docker-") {
                    format!("docker-{tool}")
                } else {
                    tool.to_string()
                },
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
        let tool = jobs::offline::runner(&tool)?.to_owned();
        if !matches!(
            tool.as_str(),
            "python" | "pytest" | "cargo" | "node" | "vitest"
        ) {
            return Err("CHECK_TOOL".into());
        }
        let folder = r.folder().join(format!("verify-{}", nonce()?));
        let copy = r.workspace().test_copy(&folder, true)?;
        let selected = r.policy_check(&tool, &folder).inspect_err(|_| {
            let _ = fs::remove_dir_all(&folder);
        })?;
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
        let helper = self.root.join(crate::JOB_BIN);
        let timeout = r.flow().timeout_sec;
        let targets = r.post_targets()?;
        let job = jobs::Job::spawn(move |stop| {
            let result = jobs::policy_check(&helper, &cwd, &tool, &selected, timeout, stop)?;
            copy.verify_inputs()?;
            crate::run::check_post_targets(&tool, &selected.tests, &result.0, &targets)?;
            Ok(result)
        });
        self.ops.active.insert(
            id.into(),
            Running {
                hook: None,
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
                events::list(&self.dir, self.runs.get(*id).ok_or("RUN_NOT_FOUND")?, node)
            }
            ("hook", ["policy", id, node, key, rest @ ..]) => {
                let r = self.runs.get(*id).ok_or("RUN_NOT_FOUND")?;
                events::config(&self.dir, r, node, key, rest)
            }
            ("hook", [mode, id, node, name, rest @ ..]) => {
                let r = self.runs.get(*id).ok_or("RUN_NOT_FOUND")?;
                r.policy_guard()?;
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
                let rule = events::check(&self.dir, r, node, &key, &hash)?;
                let attempt = r.attempt(node)?.to_owned();
                self.ops.tickets.retain(|_, t| t.expires > Instant::now());
                if *mode == "preview" && rest.is_empty() && self.ops.tickets.len() < 64 {
                    let ticket = nonce()?;
                    let display = format!(
                        "{ticket}\n{}\n{key} · {ext} · {hash}\n{src}",
                        rule.describe()
                    );
                    self.ops.tickets.insert(
                        ticket,
                        Ticket {
                            rule,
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
                    || t.rule != rule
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
                    source: format!("{} {key}", rule.describe()),
                    state: "running".into(),
                    hash,
                    time: epoch(),
                    log: String::new(),
                };
                events::record(&self.dir, r, &rule, "running", &record.hash)?;
                report(r, &record)?;
                let cwd = folder.clone();
                let helper = self.root.join(crate::JOB_BIN);
                let timeout = r.flow().timeout_sec.min(60);
                let job =
                    jobs::Job::spawn(move |stop| jobs::script(&helper, &cwd, &ext, timeout, stop));
                self.ops.active.insert(
                    id.to_string(),
                    Running {
                        hook: Some(rule),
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
            if let Some(rule) = &a.hook {
                let _ = events::record(&self.dir, r, rule, &rec.state, &rec.hash);
            }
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
