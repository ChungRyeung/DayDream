use super::*;
use crate::inference;

fn note(s: &str) -> Result<String> {
    if s.len() > 131072 || s.trim().is_empty() || s.contains('\0') {
        return Err("NOTE_REQUIRED".into());
    }
    if dd_pty::looks_secret(s) {
        return Err("SECRET_BLOCKED".into());
    }
    Ok(s.to_string())
}
impl Run {
    fn preview(&self, i: usize) -> Result<(String, String, Option<crate::budget::Plan>)> {
        let rec = &self.record;
        let n = &rec.flow.nodes[i];
        if !rec.bot.is_empty()
            || rec.flow.local_only
            || !rec.steps[i].ready()
            || !self.active.is_empty()
            || n.kind != "Agent"
            || rec.calls >= rec.flow.max_calls
            || !crate::direct::supported(n.field("provider"))
            || !n.allows_mode("paid")
        {
            return Err("PAID_BLOCKED".into());
        }
        let task = self.task(i)?;
        let (run_notice, cap) = rec.cost_quote(i)?;
        let preview = crate::direct::preview(n.field("provider"), n.field("model"), &task, cap)?;
        let (notice, budget) = crate::budget::quote(self, n, preview.len(), cap)?;
        Ok((task, format!("{run_notice}{notice}\n\n{preview}"), budget))
    }
    fn paid(&mut self, i: usize, ticket: &str) -> Result<String> {
        let q = self.quotes.remove(&i).ok_or("CONSENT_REQUIRED")?;
        if ticket != q.id
            || q.created.elapsed().as_secs() >= 120
            || q.attempt != self.record.steps[i].attempt
        {
            return Err("STALE_CONFIRMATION".into());
        }
        let (task, preview, budget) = self.preview(i)?;
        if q.preview != preview {
            return Err("STALE_CONFIRMATION".into());
        }
        let n = &self.record.flow.nodes[i];
        let (provider, model) = (
            n.field("provider").to_string(),
            n.field("model").to_string(),
        );
        let attempt = nonce()?;
        let (_, cap) = self.record.cost_quote(i)?;
        let reserved = budget.map(|plan| plan.reserve(&attempt)).transpose()?;
        self.record.charge_call(i, &attempt, false)?;
        let s = &mut self.record.steps[i];
        s.attempt = attempt;
        s.set("running");
        s.log.clear();
        self.advance()?;
        // Reserve durably before a billable request. No restart or stop ever retries.
        self.save()?;
        if let Some(reservation) = reserved {
            self.reservations.insert(i, reservation);
        }
        let job =
            Job::spawn(move |stop| crate::direct::generate(&provider, &model, &task, cap, stop));
        self.active.insert(
            i,
            Active {
                kind: Activity::Worker(job),
                start: Instant::now(),
                cancel: false,
            },
        );
        Ok("OK".into())
    }
    pub(super) fn start(&mut self, i: usize, root: &Path, op: &str, values: &[&str]) -> Result<()> {
        let rec = &self.record;
        if self.active.len() >= rec.flow.max_parallel
            || self.active.contains_key(&i)
            || self.checking.is_some()
        {
            return Err("BUSY".into());
        }
        if !rec.steps[i].ready() {
            return Err("NOT_READY".into());
        }
        let n = &rec.flow.nodes[i];
        let agent = n.kind == "Agent";
        if agent
            && (op == "launch" && !n.allows_mode("interactive")
                || op == "generate" && !n.allows_mode("local"))
        {
            return Err("ROLE_ROUTE_BLOCKED".into());
        }
        if rec.flow.scope == "read_only" && matches!(op, "launch" | "check") {
            return Err("READ_ONLY".into());
        }
        if agent && rec.calls >= rec.flow.max_calls {
            return Err("MAX_CALLS".into());
        }
        let provider = n.field("provider").to_owned();
        let model = n.field("model").to_owned();
        let attempt = nonce()?;
        let kind = match (op, values) {
            ("launch", _) if agent && !rec.flow.cost_plan.is_null() => {
                return Err("비용 계획이 있는 실행에서는 대화형 CLI를 정산할 수 없습니다.".into());
            }
            ("launch", _) if agent => self.open_terminal(i, root, values)?,
            ("generate", [] | [_])
                if agent && matches!(provider.as_str(), "ollama" | "lmstudio") =>
            {
                let limit = inference::output_tokens(n);
                let prompt = self.local_prompt(i, values)?;
                self.record.charge_call(i, &attempt, false)?;
                if self.record.flow.nodes[i].config.get("localSteps").is_some() {
                    self.record.steps[i].tools.generated();
                }
                if !self.record.flow.cost_plan.is_null() {
                    self.save()?;
                }
                Activity::Worker(Job::spawn(move |stop| {
                    inference::generate(&provider, &model, &prompt, limit, stop)
                }))
            }
            ("check", [tool, target @ ..])
                if n.kind == "Check" && self.active.is_empty() && target.len() <= 1 =>
            {
                self.start_check(root, tool, target.first().copied())?
            }
            _ => return Err("ACTION_UNAVAILABLE".into()),
        };
        if agent && op == "launch" {
            self.record.charge_call(i, &attempt, false)?
        }
        let s = &mut self.record.steps[i];
        s.log.clear();
        s.attempt = attempt;
        s.set("running");
        self.screens.remove(&i);
        self.active.insert(
            i,
            Active {
                kind,
                start: Instant::now(),
                cancel: false,
            },
        );
        Ok(())
    }
    pub(super) fn console(&mut self, i: usize) -> Result<&mut Live> {
        match self.active.get_mut(&i).map(|a| &mut a.kind) {
            Some(Activity::Pty(p)) if p.parked.is_some() => Err("TERMINAL_PARKED".into()),
            Some(Activity::Pty(p)) => Ok(p),
            _ => Err("TERMINAL_CLOSED".into()),
        }
    }
    pub(super) fn step(&mut self, root: &Path, op: &str, args: &[&str]) -> Result<String> {
        let [id, values @ .., attempt] = args else {
            return Err("NODE_AND_ATTEMPT_REQUIRED".into());
        };
        let i = self.record.flow.idx(id)?;
        let s = &self.record.steps[i];
        if s.attempt != *attempt {
            return Err("STALE_ATTEMPT".into());
        }
        let node = &self.record.flow.nodes[i];
        // A parked console is not a saved conversation. Keep its attempt ID
        // and only rotate the live PC attachment so stale input cannot cross.
        let mut values = values;
        if let Some(Active {
            kind: Activity::Pty(p),
            start,
            ..
        }) = self.active.get_mut(&i)
        {
            if matches!(op, "input" | "resize" | "park" | "reattach") && !p.lease.is_empty() {
                let Some((&key, rest)) = values.split_last() else {
                    return Err("STALE_ATTACHMENT".into());
                };
                if key != p.lease {
                    return Err("STALE_ATTACHMENT".into());
                }
                values = rest;
            }
            if matches!(op, "park" | "reattach") && values.is_empty() {
                let detach = op == "park";
                let now = Instant::now();
                if p.parked.is_some() == detach
                    || p.parked.is_some_and(|t| t <= now)
                    || p.attempt != *attempt
                    || !self.record.bot.is_empty()
                {
                    return Err("STALE_ATTACHMENT".into());
                }
                let limit = *start + std::time::Duration::from_secs(self.record.flow.timeout_sec);
                if now >= limit {
                    return Err("TIMEOUT".into());
                }
                p.lease = nonce()?;
                p.parked = detach.then_some(limit.min(now + std::time::Duration::from_secs(300)));
                self.excerpts.remove(&i);
                self.record.team.log(
                    if detach { "parked" } else { "reattached" },
                    "PC",
                    id,
                    if detach {
                        "참여 CLI 보관"
                    } else {
                        "참여 CLI 재연결"
                    },
                    attempt,
                );
                self.save()?;
                return Ok("OK".into());
            }
            if p.parked.is_some() && !matches!(op, "stop" | "task") {
                return Err("TERMINAL_PARKED".into());
            }
        }
        let can_write =
            s.ready() || matches!(self.active.get(&i).map(|a| &a.kind), Some(Activity::Pty(_)));
        match (op, values) {
            ("terminal", []) => {
                let mut text = self.screens.get(&i).cloned().unwrap_or_default();
                for part in [&s.log, &s.note, &s.answer] {
                    if !part.is_empty() && !text.ends_with(part) {
                        if !text.is_empty() {
                            text.push('\n')
                        }
                        text.push_str(part)
                    }
                }
                return Ok(text);
            }
            ("task", []) => return self.task(i),
            _ if self.auto_step.is_some() && op != "stop" => return Err("AUTO_RUNNING".into()),
            _ if self.workspace.state() != "draft" || self.record.state == "cancelled" => {
                return Err("RUN_CLOSED".into());
            }
            _ if self.team_paused() && !matches!(op, "stop" | "resize") => {
                return Err("TEAM_PAUSED".into());
            }
            ("quote", []) => {
                let (_, preview, _) = self.preview(i)?;
                let id = nonce()?;
                let response = format!("{id}\n{preview}");
                self.quotes.insert(
                    i,
                    Quote {
                        id,
                        attempt: s.attempt.clone(),
                        created: Instant::now(),
                        preview,
                    },
                );
                return Ok(response);
            }
            ("paid", [id]) => return self.paid(i, id),
            ("advice-options", []) => return self.advice_options(i),
            ("advice-preview", [choice, text]) => return self.advice_preview(i, choice, text),
            ("advice-send", [ticket, "approve-once"]) => return self.advice_send(i, ticket),
            ("excerpt", []) if can_write => return self.capture_excerpt(i),
            ("local-info", []) => return self.local_info(i),
            ("local-plan", [tool]) if can_write => return self.local_plan(i, tool),
            ("local-run", [key]) if can_write => return self.local_execute(root, i, key),
            ("adopt-preview", [key, mode, text]) if can_write => {
                return self.review_excerpt(i, key, mode, text);
            }
            ("adopt", [key]) if can_write => return self.adopt_excerpt(root, i, key),
            ("launch" | "generate" | "check", _) => self.start(i, root, op, values)?,
            ("input", [text]) => {
                if dd_pty::looks_secret(text) {
                    return Err("SECRET_BLOCKED".into());
                }
                // Keep the interrupt key available even when a local pin
                // has expired. Do not infer approval from a task match.
                if *text != "\x03" {
                    self.guard_role_input(i, text)?;
                }
                let packet = text.strip_suffix('\r').filter(|v| !v.is_empty()).map(|v| {
                    v.strip_prefix("\x1b[200~")
                        .and_then(|s| s.strip_suffix("\x1b[201~"))
                        .unwrap_or(v)
                });
                let exact = packet.is_some_and(|p| self.task(i).is_ok_and(|body| body == p));
                let live = self.console(i)?;
                if live.placed && text.len() > 1 && text.ends_with('\r') {
                    return Err("TTY_ALREADY_STAGED".into());
                }
                live.console.input(text)?;
                let submitted = exact || live.placed && live.task_placed && *text == "\r";
                live.task_placed = false;
                if live.placed && matches!(*text, "\r" | "\x03") {
                    live.placed = false;
                    self.record.team.log(
                        "key",
                        "PC",
                        id,
                        if *text == "\r" {
                            "Enter 입력 전송"
                        } else {
                            "Ctrl+C 입력 전송"
                        },
                        attempt,
                    );
                    self.save()?;
                }
                if text.ends_with('\r') || *text == "\x03" {
                    self.record.local_event(
                        i,
                        if *text == "\x03" { "interrupt" } else { "sent" },
                        false,
                    );
                    if submitted {
                        self.record.dispatch(i, "sent", None)
                    }
                    self.save()?;
                }
                return Ok("OK".into());
            }
            ("resize", [cols, rows]) => {
                let c = cols.parse::<u16>().map_err(|_| "SIZE")?;
                let r = rows.parse::<u16>().map_err(|_| "SIZE")?;
                let p = self.console(i)?;
                p.console.resize(c, r)?;
                p.screen.resize(c, r);
                self.record.steps[i].cols = c;
                self.record.steps[i].rows = r;
                return Ok("OK".into());
            }
            ("stop", []) if self.active.contains_key(&i) => {
                self.stop(i);
                let s = &mut self.record.steps[i];
                s.reset()?;
                s.set("waiting")
            }
            ("rewind", []) => self.rewind(i)?,
            ("skip-review", [])
                if node.kind == "Agent"
                    && node.role() == "review"
                    && node.config["required"] == false
                    && self.record.flow.stop_at.as_ref() != Some(&node.id)
                    && matches!(s.state.as_str(), "ready" | "waiting" | "failed")
                    && !self.active.contains_key(&i) =>
            {
                let s = &mut self.record.steps[i];
                s.reset()?;
                s.note.clear();
                s.answer.clear();
                s.set("skipped");
                self.quotes.remove(&i);
                self.bookmarks.remove(&i);
                self.record
                    .team
                    .log("skip-review", "PC", id, "선택 리뷰 생략", attempt);
            }
            ("retry", [])
                if matches!(node.kind.as_str(), "Agent" | "Check")
                    && !matches!(
                        s.log.as_str(),
                        "NO_SELECTED_WRITER" | "NO_SELECTED_TEST" | "REPAIR_TIMEOUT"
                    )
                    && matches!(s.state.as_str(), "failed" | "waiting")
                    && !self.active.contains_key(&i) =>
            {
                let s = &mut self.record.steps[i];
                s.reset()?;
                s.log.clear();
                self.screens.remove(&i);
            }
            ("question", [text]) if s.ready() && node.kind == "Agent" => {
                let s = &mut self.record.steps[i];
                s.question = note(text)?;
                s.attempt = nonce()?;
                self.record.team.log("request", id, "PC", text, &s.attempt);
                s.set("question")
            }
            ("answer", [text]) if s.state == "question" => {
                let human = node.kind == "Human";
                if human {
                    crate::expand::response(node, text)?;
                }
                let s = &mut self.record.steps[i];
                s.answer = note(text)?;
                self.record.team.log("answer", "PC", id, text, &s.attempt);
                if human {
                    s.question.clear();
                    s.note = s.answer.clone();
                    s.set("done")
                } else {
                    s.set("ready")
                }
                self.record.local_event(i, "answer", false);
            }
            ("edit" | "propose", _) if can_write => self.edit(i, op, values)?,
            ("complete", [text])
                if can_write
                    && !self.active.values().any(|a| a.cancel)
                    && matches!(node.kind.as_str(), "Agent" | "Check") =>
            {
                if node.kind == "Check"
                    && (node.config["requireTool"] == true
                        || !targets::ids(&self.record.flow)?.is_empty()
                        || node.config["redGreen"] == true
                        || !self.record.groups.is_empty()
                        || self.record.flow.sources(id, "retry").iter().any(|&(j, _)| {
                            self.record.flow.nodes[j].config["limit"]
                                .as_u64()
                                .unwrap_or(0)
                                > 0
                        }))
                {
                    return Err("EXTERNAL_CHECK_REQUIRED".into());
                }
                let note = note(text)?;
                self.record.require_assignments(i)?;
                self.stop(i);
                self.finish(i, note)?
            }
            _ => return Err("NOT_READY".into()),
        }
        self.advance()?;
        self.save()?;
        Ok("OK".into())
    }
    pub fn call(&mut self, root: &Path, op: &str, args: &[&str]) -> Result<String> {
        self.finish_rejection()?;
        if matches!(self.state(), "reject_pending" | "rejected")
            && !matches!(
                op,
                "status"
                    | "decision"
                    | "targets"
                    | "withdraw"
                    | "events"
                    | "read"
                    | "files"
                    | "diff"
                    | "graph"
                    | "cost"
                    | "candidate"
                    | "candidates"
            )
        {
            return Err("REJECTION_ACTIVE".into());
        }
        self.policy_action(op, args)?;
        if op == "team" {
            return self.team_command(args);
        }
        if op == "advice-result" {
            return self.advice_result(args);
        }
        if self.team_busy()
            && !matches!(
                op,
                "events"
                    | "status"
                    | "targets"
                    | "cost"
                    | "cost_pending"
                    | "terminal"
                    | "task"
                    | "graph"
                    | "input"
                    | "resize"
                    | "cancel"
                    | "read"
                    | "files"
                    | "candidate"
                    | "candidates"
                    | "diff"
            )
        {
            return Err("TEAM_CONSULTING".into());
        }
        if self.team_paused() && matches!(op, "choose" | "apply" | "auto") {
            return Err("TEAM_PAUSED".into());
        }
        let rec = &self.record;
        match (op, args) {
            ("status", []) => return Ok(self.status(false)),
            ("status", ["tui"]) => {
                let status = self.status(false);
                let mut lines = status.lines();
                let mut result = lines.next().unwrap_or_default().to_owned();
                for ((line, step), node) in lines.zip(&rec.steps).zip(&rec.flow.nodes) {
                    let detail = if step.state == "question" {
                        &step.question
                    } else {
                        &step.log
                    };
                    result.push_str(&format!(
                        "\n{line}\t{}\t{}",
                        node.kind,
                        one(&detail.chars().take(1024).collect::<String>())
                    ));
                }
                return Ok(result);
            }
            ("decision", []) => return self.decision_info(),
            (action @ ("reject" | "renew" | "withdraw"), [key]) => return self.decide(action, key),
            ("targets", []) => return self.target_report(),
            ("offline", []) => return Ok(jobs::offline::summary()),
            ("accept-existing", [key]) => return self.accept_existing(key),
            ("status", ["ports"]) => return Ok(self.status(true)),
            ("cost", []) => return rec.cost_history(),
            ("cost_pending", []) => return self.pending_costs(),
            ("cost_settle", [key, amount]) => return self.reconcile_cost(key, amount),
            ("candidates", []) => return Ok(self.candidates()),
            ("candidate", [id]) => return self.candidate(id, None),
            ("candidate", [id, path]) => return self.candidate(id, Some(path)),
            ("choose", [id, digest]) => self.choose(id, digest)?,
            ("choose", [id, digest, raw]) => {
                let paths = raw.lines().map(String::from).collect::<Vec<_>>();
                self.choose_files(id, digest, Some(&paths))?
            }
            ("candidate-plan", [id, digest, raw]) => {
                let group = self.group_idx(id)?;
                if self.group_work[group].preview()?.0 != *digest {
                    return Err("CANDIDATE_CHANGED".into());
                }
                let paths = raw.lines().map(String::from).collect::<Vec<_>>();
                return self.selection_summary(Some(group), &paths);
            }
            ("events", []) => return Ok(rec.history()),
            ("transfers", []) => return Ok(rec.delivery_log()),
            ("graph", []) => {
                return serde_json::to_string_pretty(&rec.flow).map_err(|_| "INVALID_FLOW".into());
            }
            ("auto", []) => return self.auto(root),
            ("files", []) => return Ok(rec.flow.files()?.1.join("\n")),
            ("read", [name]) => return self.workspace.read_selected(name),
            ("diff", []) => {
                let (hash, diff) = self.workspace.preview()?;
                let key = if matches!(self.workspace.state(), "applied" | "undone")
                    || (matches!(rec.state.as_str(), "review" | "reject_pending" | "rejected")
                        && rec.checked == hash)
                {
                    &rec.digest
                } else {
                    &hash
                };
                return Ok(format!("{key}\n{diff}"));
            }
            ("cancel", []) if self.workspace.state() == "draft" => {
                self.interrupt_team();
                self.bookmarks.clear();
                for i in self.active.keys().copied().collect::<Vec<_>>() {
                    self.stop(i)
                }
                for s in &mut self.record.steps {
                    if s.state != "done" {
                        s.set("cancelled")
                    }
                }
                self.record.state = "cancelled".into();
            }
            ("apply", [digest])
                if rec.flow.scope == "applicable"
                    && rec.state == "review"
                    && self.active.is_empty()
                    && rec.digest == *digest =>
            {
                let (key, diff) = self.workspace.preview()?;
                if key != rec.checked || diff.is_empty() {
                    return Err("STALE_OR_EMPTY".into());
                }
                rec.require_targets(&key)?;
                rec.require_existing_consent()?;
                rec.require_decision()?;
                let result = self.workspace.apply(&key);
                if result.is_ok()
                    && let Some(i) = self.flow().nodes.iter().position(|n| n.kind == "Apply")
                {
                    self.record.dispatch(i, "applied", None);
                }
                self.advance()?;
                self.save()?;
                result?
            }
            ("undo", [] | [_])
                if rec.state == "applied" && args.first().is_none_or(|d| *d == rec.digest) =>
            {
                let result = self.workspace.undo();
                self.advance()?;
                self.save()?;
                result?
            }
            ("recover", []) if self.workspace.state() == "recovery_required" => {
                self.workspace.recover()?
            }
            ("apply" | "undo" | "recover" | "cancel", _) => {
                return Err("CONFIRMATION_REQUIRED".into());
            }
            _ => return self.step(root, op, args),
        }
        self.advance()?;
        self.save()?;
        Ok(self.record.state.clone())
    }
}
