//! Explicit opt-in, memory-only continuation. A restart, question, cancellation,
//! invalid proposal, failing node or manual approval always stops continuation.
use super::*;
impl Run {
    /// Remote continuation never launches a signed-in CLI, billable provider
    /// or attached resource. The owner must explicitly grant run control.
    pub(crate) fn remote_eligible(&self) -> bool {
        self.shareable()
            && !self.team_busy()
            && !self.team_paused()
            && !self.record.team.has_briefs()
            && self.record.flow.nodes.iter().all(|node| {
                (node.kind != "Agent" || matches!(node.field("provider"), "ollama" | "lmstudio"))
                    && node.field("executionMode").is_empty()
                    && node.config.get("localSteps").is_none()
                    && crate::flow::RESOURCE_FIELDS.iter().all(|(field, _)| {
                        node.config
                            .get(field)
                            .is_none_or(|v| v.as_array().is_some_and(Vec::is_empty))
                    })
            })
    }
    pub(crate) fn remote_auto(&mut self, root: &Path) -> Result<String> {
        if !self.remote_eligible() {
            return Err("PC_ONLY".into());
        }
        self.continue_local(root)
    }
    pub(super) fn auto(&mut self, root: &Path) -> Result<String> {
        if self
            .record
            .flow
            .nodes
            .iter()
            .any(|n| !n.field("executionMode").is_empty())
        {
            return Err("ROLE_ROUTE_BLOCKED".into());
        }
        if !self.record.flow.local_only {
            return Err("LOCAL_READY_REQUIRED".into());
        }
        self.continue_local(root)
    }
    fn continue_local(&mut self, root: &Path) -> Result<String> {
        if self.count() != 0
            || self.team_paused()
            || self.workspace.state() != "draft"
            || self.record.state != "ready"
        {
            return Err("LOCAL_READY_REQUIRED".into());
        }
        if !self.next(root)? {
            return Err("MANUAL_STEP".into());
        }
        Ok("OK".into())
    }
    fn next(&mut self, root: &Path) -> Result<bool> {
        self.auto_step = None;
        if self.record.state != "ready" {
            return Ok(false);
        }
        let Some(i) = self.record.steps.iter().position(|s| s.state == "ready") else {
            return Ok(false);
        };
        let node = &self.record.flow.nodes[i];
        if node.kind != "Agent" || node.config.get("localSteps").is_some() {
            return Ok(false);
        }
        let digest = self.work_for(i).preview()?.0;
        self.start(i, root, "generate", &[])?;
        self.auto_step = Some((i, digest));
        self.advance()?;
        self.save()?;
        Ok(true)
    }
    pub(super) fn generated(&mut self, root: &Path, i: usize) -> Result<()> {
        let Some((idx, key)) = self.auto_step.take() else {
            return Ok(());
        };
        if i != idx || self.work_for(i).preview()?.0 != key {
            return Err("WORKSPACE_CHANGED".into());
        }
        let text = self.record.steps[i].log.clone();
        if text.trim().is_empty() || text.len() > 131072 || dd_pty::looks_secret(&text) {
            return Err("REVIEW_OUTPUT".into());
        }
        let summary = if matches!(self.record.flow.nodes[i].role(), "code" | "test")
            && self.record.flow.nodes[i].config["readOnly"] != true
        {
            let trimmed = text.trim();
            let json = trimmed
                .strip_prefix("\x60\x60\x60json")
                .and_then(|x| x.strip_suffix("\x60\x60\x60"))
                .unwrap_or(trimmed)
                .trim();
            self.edit(i, "propose", &[json])?;
            "로컬 변경 제안이 작업 사본에 반영되었습니다. 현재 파일을 검토하세요.".into()
        } else {
            text
        };
        self.finish(i, summary)?;
        if let Err(error) = self.next(root) {
            self.auto_step = None;
            self.record.steps[i].log.push_str(&format!("\n{error}"));
        }
        Ok(())
    }
    pub(super) fn rewind(&mut self, idx: usize) -> Result<()> {
        let flow = &self.record.flow;
        let node = &flow.nodes[idx];
        if self.workspace.state() != "draft"
            || self.record.state == "cancelled"
            || !self.active.is_empty()
            || !matches!(
                node.kind.as_str(),
                "Check" | "Agent" | "Human" | "Condition" | "Merge"
            )
            || flow.policy_helper(idx)
            || self.record.repair.is_some()
            || self.record.steps[idx].state == "queued"
        {
            return Err("REWIND_BLOCKED".into());
        }
        let mut indices = (0..flow.nodes.len())
            .filter(|&j| flow.reachable(idx, j))
            .collect::<Vec<_>>();
        let restore = indices.iter().any(|&j| {
            matches!(flow.nodes[j].kind.as_str(), "Human" | "Condition")
                && (flow.nodes[j].kind == "Human"
                    || flow
                        .sources(&flow.nodes[j].id, "source")
                        .iter()
                        .any(|&(i, _)| flow.nodes[i].kind != "Check"))
        });
        self.reset_candidates(&mut indices)?;
        if restore {
            self.restore_branch(&indices)?
        }
        if self.record.flow.nodes[idx].kind == "Human" {
            let id = self.record.flow.nodes[idx].id.clone();
            self.record.flow.answers.remove(&id);
        }
        self.reset_steps(&indices)?;
        self.record.capture();
        self.advance()
    }
    pub(super) fn reset_steps(&mut self, indices: &[usize]) -> Result<()> {
        let flow = &self.record.flow;
        let resets = indices
            .iter()
            .map(|&i| Step::new().map(|step| (i, step)))
            .collect::<Result<Vec<_>>>()?;
        let invalidates_check = resets.iter().any(|(j, _)| flow.nodes[*j].kind == "Check");
        for (i, mut fresh) in resets {
            let old = &self.record.steps[i];
            fresh.input = old.input;
            fresh.output = old.output;
            self.record.steps[i] = fresh;
            self.record.team.invalidate(i);
            self.bookmarks.remove(&i);
            self.screens.remove(&i);
        }
        self.record.digest.clear();
        if invalidates_check {
            self.record.checked.clear()
        }
        self.quotes.clear();
        self.checking = None;
        self.auto_step = None;
        Ok(())
    }
}
