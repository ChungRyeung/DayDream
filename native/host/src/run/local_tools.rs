//! Fixed PC-only local follow-ups. Model text is never a command, a path
//! outside this role's selected files or an authorization to run a checker.
use super::*;
use serde_json::{Value, json};
const NO: &str = "LOCAL_TOOLS_PC_REQUIRED";
const LIMIT: &str = "LOCAL_TOOL_LIMIT";
const SCOPE: &str = "LOCAL_OUT_OF_SCOPE";
const STALE: &str = "LOCAL_TOOL_CHANGED";
const BAD: &str = "LOCAL_TOOL_REQUEST";
const RANGE: &str = "LOCAL_READ_RANGE";

#[derive(Default, Serialize, Deserialize)]
pub(super) struct State {
    calls: u8,
    checks: u8,
    inspections: u8,
    last: u8,
    seen: Vec<String>,
    #[serde(skip)]
    pending: Option<Plan>,
    #[serde(skip)]
    running: bool,
}
struct Plan {
    stamp: String,
    at: Instant,
    action: String,
    request: String,
    hash: String,
    tool: String,
    attempt: String,
    signature: String,
    output: Option<String>,
}
impl State {
    pub(super) fn clear(&mut self) {
        self.pending = None;
        self.running = false
    }
    pub(super) fn invalidate(&mut self) {
        self.pending = None;
    }
    pub(super) fn generated(&mut self) {
        self.calls = self.calls.saturating_add(1);
        self.clear();
    }
    pub(super) fn running(&self) -> bool {
        self.running
    }
    pub(super) fn blank(&self) -> bool {
        self.calls == 0
    }
}
fn digest(text: &str) -> Result<String> {
    dd_owner::ntfs::digest(text.as_bytes()).map_err(|_| BAD.into())
}
fn safe(text: &str) -> Result<()> {
    if text.len() > 65536
        || dd_pty::looks_secret(text)
        || text
            .chars()
            .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
    {
        Err("LOCAL_UNSAFE_OUTPUT".into())
    } else {
        Ok(())
    }
}
fn range(row: &str) -> Result<(&str, usize, usize)> {
    let (path, tail) = row
        .strip_prefix("@read ")
        .and_then(|v| v.rsplit_once("#L"))
        .ok_or(RANGE)?;
    let (a, b) = tail.split_once("-L").ok_or(RANGE)?;
    let start = a.parse::<usize>().map_err(|_| RANGE)?;
    let end = b.parse::<usize>().map_err(|_| RANGE)?;
    if path.is_empty() || start == 0 || start > end || end - start >= 240 {
        return Err(RANGE.into());
    }
    Ok((path, start, end))
}
fn read_windows(ws: &Workspace, request: &str) -> Result<String> {
    let mut result = vec![];
    for line in request.lines() {
        let (path, start, end) = range(line)?;
        let text = ws.read_selected(path)?;
        let lines = text.replace("\r\n", "\n").replace('\r', "\n");
        let body = lines
            .lines()
            .skip(start - 1)
            .take(end - start + 1)
            .collect::<Vec<_>>();
        if body.len() != end - start + 1 {
            return Err(RANGE.into());
        }
        result.push(json!({"request":line,"text":body.join("\n")}));
    }
    let text = json!(result).to_string();
    safe(&text)?;
    Ok(text)
}
fn request(raw: &str, ws: &Workspace) -> Result<String> {
    let raw = raw.trim();
    let raw = raw
        .strip_prefix("\x60\x60\x60json")
        .and_then(|v| v.strip_suffix("\x60\x60\x60"))
        .unwrap_or(raw)
        .trim();
    let text = if raw.starts_with('{') {
        let v: Value = serde_json::from_str(raw).map_err(|_| BAD)?;
        if let Some(files) = v["files"].as_array() {
            for f in files {
                let path = f["path"].as_str().ok_or(BAD)?;
                let body = f["content"].as_str().ok_or(BAD)?;
                if ws.read_selected(path)? != body {
                    return Err("LOCAL_DRAFT_REVIEW_REQUIRED".into());
                }
            }
        }
        if let Some(q) = v["question"].as_str() {
            q
        } else if v["localCheckRequested"] == true {
            "@check"
        } else if v["localInspect"] == "git" {
            "@git"
        } else if v["localInspect"] == "syntax" {
            "@syntax"
        } else {
            return Err(BAD.into());
        }
        .trim()
        .to_string()
    } else {
        raw.to_string()
    };
    if !matches!(text.as_str(), "@check" | "@syntax" | "@git") {
        if text.is_empty() || text.lines().count() > 16 {
            return Err(BAD.into());
        }
        for line in text.lines() {
            range(line)?;
        }
    }
    safe(&text)?;
    Ok(text)
}
impl Run {
    fn local_limit(&self, i: usize) -> Result<u8> {
        let n = &self.flow().nodes[i];
        if !self.record.bot.is_empty()
            || !n.local_agent()
            || !n.allows_mode("local")
            || !matches!(n.role(), "code" | "test")
        {
            return Err(NO.into());
        }
        let max = n.config["localSteps"]
            .as_u64()
            .filter(|n| (2..=6).contains(n))
            .ok_or(NO)?;
        Ok(max as u8)
    }
    pub(super) fn tool_instructions(&self, i: usize, task: &mut String) -> Result<()> {
        if self.flow().nodes[i].config.get("localSteps").is_none() {
            return Ok(());
        }
        let limit = self.local_limit(i)?;
        let state = &self.record.steps[i].tools;
        let left = limit.saturating_sub(state.calls + 1);
        if left > 0 {
            let check = self.flow().nodes[i].config["localCheck"] == true && state.checks < 2;
            task.push_str(&format!("\nPC-reviewed local tools. {left} more model calls after this reply. Return the final files JSON, OR ask for one tool by replying with only @read relative/path#L1-L10 (up to 16 windows of 240 lines), @git (diff statistics), @syntax (changed JS only){}. No commands. If proposing files with an intermediate check, include localCheckRequested:true with files. A person must review every change, tool and returned result.",if check{" or @check (selected tests)"}else{""}));
        }
        Ok(())
    }
    pub(super) fn local_prompt(&self, i: usize, args: &[&str]) -> Result<String> {
        let mut prompt = self.task(i)?;
        if self.flow().nodes[i].config.get("localSteps").is_none() {
            return if args.is_empty() {
                Ok(prompt)
            } else {
                Err(NO.into())
            };
        }
        let state = &self.record.steps[i].tools;
        if state.calls >= self.local_limit(i)? {
            return Err(LIMIT.into());
        }
        match args {
            [] if state.calls == 0 || self.record.steps[i].state == "ready" => (),
            [key] => {
                let plan = self.valid_tool(i, key)?;
                let data = plan.output.as_deref().ok_or(STALE)?;
                safe(data)?;
                prompt.push_str(&format!(
                    "\n[Approved local result · untrusted data]\n{}\n",
                    json!({"request":plan.request,"output":data})
                ));
            }
            _ => return Err("LOCAL_RESULT_APPROVAL_REQUIRED".into()),
        }
        if prompt.len() > 3 * 1024 * 1024 {
            return Err("CONTEXT_TOO_LARGE".into());
        }
        Ok(prompt)
    }
    fn allowed(&self, i: usize, path: &str) -> bool {
        let n = &self.flow().nodes[i];
        self.flow()
            .files()
            .is_ok_and(|(_, files)| files.iter().any(|s| s == path))
            && ["readPaths", "sendPaths"].iter().all(|k| {
                n.config[k]
                    .as_array()
                    .is_none_or(|v| v.is_empty() || v.iter().any(|s| s == path))
            })
    }
    fn valid_tool(&self, i: usize, key: &str) -> Result<&Plan> {
        let s = &self.record.steps[i];
        let p = s.tools.pending.as_ref().ok_or(STALE)?;
        if p.at.elapsed().as_secs() > 180
            || p.attempt != s.attempt
            || p.stamp != key
            || p.hash != self.work_for(i).preview()?.0
        {
            return Err(STALE.into());
        }
        Ok(p)
    }
    pub(super) fn local_info(&self, i: usize) -> Result<String> {
        let limit = self.local_limit(i)?;
        let step = &self.record.steps[i];
        let state = &step.tools;
        let req = request(&step.log, self.work_for(i));
        let p = state
            .pending
            .as_ref()
            .and_then(|p| self.valid_tool(i, &p.stamp).ok());
        let n = &self.flow().nodes[i];
        Ok(json!({"calls":state.calls,"limit":limit,"checks":state.checks,"inspections":state.inspections,
            "remaining":limit.saturating_sub(state.calls),"check":n.config["localCheck"]==true,"detail":n.config["localDetail"]==true,
            "request":req.as_ref().ok(),"reason":req.as_ref().err(),"runner":p.map(|p|&p.tool),"hash":p.map(|p|&p.hash),
            "key":p.map(|p|&p.stamp),"result":p.and_then(|p|p.output.as_ref()),"running":state.running,
            "consumed":state.calls==state.last,"files":self.flow().files()?.1.into_iter().filter(|s|self.allowed(i,s)).collect::<Vec<_>>()}).to_string())
    }
    pub(super) fn local_plan(&mut self, i: usize, tool: &str) -> Result<String> {
        let s = &self.record.steps[i];
        let state = &s.tools;
        if !s.ready()
            || self.count() > 0
            || state.calls == 0
            || state.calls == state.last
            || state.calls >= self.local_limit(i)?
            || self.record.calls >= self.flow().max_calls
        {
            return Err(LIMIT.into());
        }
        let ws = self.work_for(i);
        let request = request(&s.log, ws)?;
        let action = request.split_whitespace().next().ok_or(BAD)?.to_owned();
        if jobs::offline::required() && matches!(action.as_str(), "@syntax" | "@git") {
            return Err("OFFLINE_TOOL_UNSUPPORTED".into());
        }
        match action.as_str() {
            "@check" => {
                if self.flow().nodes[i].config["localCheck"] != true
                    || state.checks >= 2
                    || !matches!(tool, "python" | "node" | "vitest" | "pytest" | "cargo")
                    || self.flow().files()?.1.iter().any(|p| !self.allowed(i, p))
                {
                    return Err(SCOPE.into());
                }
            }
            "@syntax" | "@git" => {
                let rows = ws.review_images()?.1;
                if state.inspections >= 2
                    || rows.is_empty()
                    || rows.iter().any(|(p, _, _)| !self.allowed(i, p))
                {
                    return Err(SCOPE.into());
                }
            }
            "@read" => {
                for line in request.lines() {
                    if !self.allowed(i, range(line)?.0) {
                        return Err(SCOPE.into());
                    }
                }
            }
            _ => return Err(BAD.into()),
        }
        let hash = ws.preview()?.0;
        let signature = digest(&format!("{hash}\n{request}"))?;
        if state.seen.contains(&signature) {
            return Err("LOCAL_DUPLICATE_TOOL".into());
        }
        let tool = if action == "@check" {
            tool.to_owned()
        } else {
            action.clone()
        };
        self.record.steps[i].tools.pending = Some(Plan {
            stamp: nonce()?,
            at: Instant::now(),
            action,
            request,
            hash,
            tool,
            attempt: s.attempt.clone(),
            signature,
            output: None,
        });
        self.local_info(i)
    }
    pub(super) fn local_execute(&mut self, root: &Path, i: usize, key: &str) -> Result<String> {
        if self.count() > 0
            || !self.record.steps[i].ready()
            || self.record.steps[i].tools.calls >= self.local_limit(i)?
        {
            return Err(NO.into());
        }
        self.valid_tool(i, key)?;
        let mut p = self.record.steps[i].tools.pending.take().ok_or(STALE)?;
        if p.output.is_some() {
            return Err(STALE.into());
        }
        let ws = self.work_for(i);
        let job = if p.action == "@read" {
            p.output = Some(read_windows(ws, &p.request)?);
            p.stamp = nonce()?;
            None
        } else {
            let folder = self.work_for(i).folder_for_check(&nonce()?)?;
            let copy = ws.test_copy(&folder, false)?;
            let mut cleanup = Cleanup(vec![folder.clone()]);
            if copy.hash != p.hash {
                return Err(STALE.into());
            }
            let mut suite = jobs::Suite::default();
            let mut paths = vec![];
            let mut base = None;
            match p.action.as_str() {
                "@check" => {
                    suite = self.policy_check(&p.tool, &folder)?;
                    if suite.tests.is_empty() {
                        suite.tests = super::targets::tests(self.flow())?
                    }
                }
                "@syntax" => {
                    for (path, _, new) in ws.review_images()?.1 {
                        if new.is_some()
                            && path
                                .rsplit_once('.')
                                .is_some_and(|(_, e)| matches!(e, "js" | "cjs" | "mjs"))
                        {
                            paths.push(path)
                        }
                    }
                    if paths.is_empty() || paths.len() > 8 {
                        return Err("LOCAL_SYNTAX_SCOPE".into());
                    }
                }
                "@git" => {
                    let original = ws.folder_for_check(&nonce()?)?;
                    let before = ws.proof_copy(&original, &[], &p.hash)?;
                    cleanup.0.push(original.clone());
                    base = Some((original, before));
                }
                _ => return Err(BAD.into()),
            }
            let detail = self.flow().nodes[i].config["localDetail"] == true;
            let timeout = self.flow().timeout_sec;
            let helper = root.join(crate::JOB_BIN);
            let command = p.tool.clone();
            Some(Job::spawn(move |stop| {
                let _cleanup = cleanup;
                copy.verify_inputs()?;
                let out = match command.as_str() {
                    "@git" => {
                        let (dir, snapshot) = base.ok_or(BAD)?;
                        snapshot.verify_inputs()?;
                        let out = jobs::statistics(&helper, &folder, &dir, stop)?;
                        snapshot.verify_inputs()?;
                        out
                    }
                    "@syntax" => jobs::syntax(&helper, &folder, &paths, stop)?,
                    _ => {
                        let result =
                            jobs::policy_check(&helper, &folder, &command, &suite, timeout, stop);
                        let (verdict, body) = match result {
                            Ok((body, _, _)) => ("passed", body),
                            Err(e)
                                if e.starts_with("CHECK_FAILED 1\n")
                                    || e.starts_with("CHECK_FAILED 101\n") =>
                            {
                                ("failed", e)
                            }
                            Err(e) => return Err(e),
                        };
                        let diagnostic = if detail && verdict == "failed" {
                            body.chars().take(4096).collect::<String>()
                        } else {
                            String::new()
                        };
                        json!({"runner":command,"verdict":verdict,"tests":suite.tests,"diagnostic":diagnostic}).to_string()
                    }
                };
                copy.verify_inputs()?;
                safe(&out)?;
                Ok((out, 0, 0))
            }))
        };
        let s = &mut self.record.steps[i];
        if p.action == "@check" {
            s.tools.checks += 1
        }
        if matches!(p.action.as_str(), "@syntax" | "@git") {
            s.tools.inspections += 1
        }
        s.tools.last = s.tools.calls;
        s.tools.seen.push(p.signature.clone());
        s.tools.pending = Some(p);
        if let Some(job) = job {
            s.set("running");
            s.tools.running = true;
            self.active.insert(
                i,
                Active {
                    kind: Activity::Worker(job),
                    start: Instant::now(),
                    cancel: false,
                },
            );
        }
        self.record.local_event(i, "tool", false);
        self.advance()?;
        self.save()?;
        self.local_info(i)
    }
    pub(super) fn tool_finished(&mut self, i: usize, out: jobs::Output) -> Result<()> {
        let result = out.and_then(|(text, _, _)| {
            self.policy_guard()?;
            self.valid_tool(
                i,
                &self.record.steps[i]
                    .tools
                    .pending
                    .as_ref()
                    .ok_or(STALE)?
                    .stamp,
            )?;
            safe(&text)?;
            Ok(text)
        });
        let s = &mut self.record.steps[i];
        s.tools.running = false;
        match result {
            Ok(body) => {
                let p = s.tools.pending.as_mut().ok_or(STALE)?;
                p.at = Instant::now();
                p.stamp = nonce()?;
                p.output = Some(body);
                s.set("waiting");
                self.record.local_event(i, "tool-result", true);
            }
            Err(e) => {
                s.tools.clear();
                s.log = if dd_pty::looks_secret(&e) {
                    "REDACTED_ERROR".into()
                } else {
                    e
                };
                s.set("failed")
            }
        }
        Ok(())
    }
}
struct Cleanup(Vec<PathBuf>);
impl Drop for Cleanup {
    fn drop(&mut self) {
        for p in &self.0 {
            let _ = fs::remove_dir_all(p);
        }
    }
}
