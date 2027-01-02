//! All competing writers operate on separate transaction workspaces. A
//! successful tool result binds one immutable draft. Only a user selection
//! copies it into the ordinary staging area, where a final check is mandatory.
use super::*;
use std::collections::BTreeMap;

const INVALID: &str = "INVALID_CANDIDATE_GROUP";
const REQUIRED: &str = "CANDIDATE_SELECTION_REQUIRED";
const STALE: &str = "CANDIDATE_CHANGED";

#[derive(Serialize, Deserialize)]
pub(crate) struct Candidate {
    id: String,
    writers: Vec<usize>,
    verdict: String,
    seal: String,
    summary: String,
    // Digest of the main staging copy immediately after selection.
    staged: String,
}

impl Flow {
    pub(crate) fn groups(&self) -> Result<Vec<Candidate>> {
        let Some(check) = self.nodes.iter().find(|n| n.kind == "Check") else {
            return Ok(vec![]);
        };
        let min = check
            .config
            .get("minSuccess")
            .map_or(Some(1), |v| v.as_u64())
            .ok_or(INVALID)?;
        let join = check.field("join");
        if check.field("mode") != "compete" {
            if !matches!(check.field("mode"), "" | "integrate")
                || !matches!(join, "" | "all_succeeded")
                || min != 1
            {
                return Err(INVALID.into());
            }
            return Ok(vec![]);
        }
        if !matches!(
            join,
            "" | "all_succeeded" | "all_settled" | "first_succeeded"
        ) || (join == "first_succeeded" && min != 1)
            || min == 0
            || !self.sources(&check.id, "retry").is_empty()
        {
            return Err(INVALID.into());
        }
        let mut writers: BTreeMap<String, Vec<usize>> = BTreeMap::new();
        let patches = self.sources(&check.id, "patches");
        for (i, n) in self
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| matches!(n.role(), "code" | "test"))
        {
            let id = match n.field("groupId") {
                "" => &n.id,
                id => id,
            };
            if !crate::valid_id(id)
                || !patches.iter().any(|p| p.0 == i)
                || n.config
                    .get("groupAttempts")
                    .is_some_and(|v| !matches!(v.as_u64(), Some(0..=3)))
            {
                return Err(INVALID.into());
            }
            writers.entry(id.to_owned()).or_default().push(i);
        }
        if !(2..=16).contains(&writers.len()) || min > writers.len() as u64 {
            return Err(INVALID.into());
        }
        let mut out = vec![];
        for (id, members) in writers {
            if !members.iter().any(|&i| self.nodes[i].role() == "code")
                || (check.config["requireTest"] == true
                    && !members.iter().any(|&i| self.nodes[i].role() == "test"))
            {
                return Err(INVALID.into());
            }
            for &i in &members {
                for edge in self.edges.iter().filter(|e| {
                    e.from
                        .split_once('.')
                        .is_some_and(|x| x.0 == self.nodes[i].id)
                }) {
                    let (target, port) = edge.to.split_once('.').ok_or(INVALID)?;
                    if !(target == check.id && port == "patches"
                        || port == "reference" && members.contains(&self.idx(target)?))
                    {
                        return Err("CROSS_CANDIDATE".into());
                    }
                }
            }
            out.push(Candidate {
                id,
                writers: members,
                verdict: String::new(),
                seal: String::new(),
                summary: String::new(),
                staged: String::new(),
            })
        }
        Ok(out)
    }
}

pub(super) fn open(
    dir: &Path,
    main: &Workspace,
    flow: &Flow,
    groups: &[Candidate],
    create: bool,
) -> Result<Vec<Workspace>> {
    let expected = flow.groups()?;
    if groups.len() != expected.len() || groups.iter().filter(|g| !g.staged.is_empty()).count() > 1
    {
        return Err(INVALID.into());
    }
    let (root, files) = flow.files()?;
    let mut work = vec![];
    for (index, (g, want)) in groups.iter().zip(expected).enumerate() {
        if g.id != want.id
            || g.writers != want.writers
            || !matches!(g.verdict.as_str(), "" | "passed" | "failed")
            || (!g.staged.is_empty() && g.verdict != "passed")
        {
            return Err(INVALID.into());
        }
        // The path is generated from an internal ordinal, never a graph label.
        let folder = dir.join(format!("candidate-{index}"));
        let ws = if create {
            fs::create_dir(&folder).map_err(|_| "CANDIDATE_CREATE")?;
            let ws = Workspace::create(&root, &folder, &files)?;
            if ws.selected_images()? != main.selected_images()? {
                return Err(STALE.into());
            }
            ws
        } else {
            Workspace::load(&folder)?
        };
        if ws.root() != main.root() || ws.state() != "draft" {
            return Err(INVALID.into());
        }
        work.push(ws)
    }
    Ok(work)
}
impl Record {
    fn check_node(&self) -> Result<usize> {
        self.flow
            .nodes
            .iter()
            .position(|n| n.kind == "Check")
            .ok_or(INVALID.into())
    }
    pub(super) fn selected(&self) -> Option<usize> {
        self.groups.iter().position(|g| !g.staged.is_empty())
    }
    pub(super) fn group_for(&self, i: usize) -> Option<usize> {
        self.groups.iter().position(|g| g.writers.contains(&i))
    }
    fn group_state(&self, g: &Candidate) -> &str {
        if !g.verdict.is_empty() {
            return if g.verdict == "passed" {
                "passed"
            } else {
                "failed"
            };
        }
        let any = |state: &str| g.writers.iter().any(|&i| self.steps[i].state == state);
        if any("failed") {
            return "failed";
        }
        if any("running") {
            return "running";
        }
        if g.writers
            .iter()
            .any(|&i| !matches!(self.steps[i].state.as_str(), "skipped" | "done"))
        {
            return "pending";
        }
        if !any("done") {
            return "skipped";
        }
        let has = |role: &str| {
            g.writers
                .iter()
                .any(|&i| self.flow.nodes[i].role() == role && self.steps[i].state == "done")
        };
        if !has("code")
            || (!has("test")
                && self
                    .check_node()
                    .is_ok_and(|i| self.flow.nodes[i].config["requireTest"] == true))
        {
            return "failed";
        }
        "ready"
    }
    fn can_choose(&self, idx: usize) -> Result<bool> {
        let check = &self.flow.nodes[self.check_node()?];
        let min = check.config["minSuccess"].as_u64().unwrap_or(1);
        let passed = self
            .groups
            .iter()
            .filter(|g| self.group_state(g) == "passed")
            .count() as u64;
        if self.group_state(&self.groups[idx]) != "passed" || passed < min {
            return Ok(false);
        }
        Ok(match check.field("join") {
            "first_succeeded" => true,
            "all_settled" => self
                .groups
                .iter()
                .all(|g| matches!(self.group_state(g), "passed" | "failed" | "skipped")),
            _ => self
                .groups
                .iter()
                .all(|g| matches!(self.group_state(g), "passed" | "skipped")),
        })
    }
    pub(super) fn offer_check(&mut self) -> Result<()> {
        if self.groups.is_empty() || self.selected().is_some() {
            return Ok(());
        }
        let i = self.check_node()?;
        if self.steps[i].state == "queued"
            && self.groups.iter().any(|g| self.group_state(g) == "ready")
        {
            self.steps[i].set("ready")
        }
        Ok(())
    }
}

impl Run {
    pub fn candidate_running(&self) -> bool {
        self.group_check.is_some()
    }
    pub fn pending_selection(&self) -> bool {
        !self.record.groups.is_empty() && self.record.selected().is_none()
    }
    pub fn node_workspace(&self, id: &str) -> Result<&Workspace> {
        let i = self.record.flow.idx(id)?;
        Ok(self.work_for(i))
    }
    pub(super) fn work_for(&self, i: usize) -> &Workspace {
        self.record
            .group_for(i)
            .map_or(&self.workspace, |j| &self.group_work[j])
    }
    pub(super) fn group_idx(&self, name: &str) -> Result<usize> {
        self.record
            .groups
            .iter()
            .position(|g| g.id == name)
            .ok_or("UNKNOWN_CANDIDATE".into())
    }
    pub(super) fn candidates(&self) -> String {
        self.record
            .groups
            .iter()
            .map(|g| {
                let ids = g
                    .writers
                    .iter()
                    .map(|&i| self.record.flow.nodes[i].id.as_str())
                    .collect::<Vec<_>>()
                    .join(",");
                format!(
                    "{}\t{}\t{}\t{}\t{}\t{}",
                    g.id,
                    self.record.group_state(g),
                    g.seal,
                    u8::from(!g.staged.is_empty()),
                    ids,
                    one(&g.summary)
                )
            })
            .collect::<Vec<_>>()
            .join("\n")
    }
    pub(super) fn candidate(&self, id: &str, path: Option<&str>) -> Result<String> {
        let idx = self.group_idx(id)?;
        let ws = &self.group_work[idx];
        if let Some(p) = path {
            return ws.read_selected(p);
        }
        let (key, diff) = ws.preview()?;
        Ok(format!("{key}\n{diff}"))
    }
    fn check_target(&self, target: Option<&str>) -> Result<Option<usize>> {
        let rec = &self.record;
        if rec.groups.is_empty() || rec.selected().is_some() {
            if target.is_some() {
                return Err(INVALID.into());
            }
            if let Some(j) = rec.selected()
                && self.workspace.preview()?.0 != rec.groups[j].staged
            {
                return Err(STALE.into());
            }
            return Ok(None);
        }
        let idx = if let Some(id) = target {
            self.group_idx(id)?
        } else {
            rec.groups
                .iter()
                .position(|g| rec.group_state(g) == "ready")
                .ok_or(REQUIRED)?
        };
        let g = &rec.groups[idx];
        if !(rec.group_state(g) == "ready" || g.verdict == "failed") {
            return Err("CANDIDATE_NOT_READY".into());
        }
        if self.group_work[idx].preview()?.1.is_empty() {
            return Err("EMPTY_CANDIDATE".into());
        }
        Ok(Some(idx))
    }
    pub(super) fn start_check(
        &mut self,
        root: &Path,
        tool: &str,
        target: Option<&str>,
    ) -> Result<Activity> {
        let tool = jobs::offline::runner(tool)?;
        if !matches!(tool, "python" | "pytest" | "cargo" | "node" | "vitest") {
            return Err("CHECK_TOOL".into());
        }
        let idx = self.check_target(target)?;
        if self
            .record
            .flow
            .nodes
            .iter()
            .any(|n| n.kind == "Check" && n.config["redGreen"] == true)
        {
            return self.start_proof(root, tool, idx);
        }
        let (ws, base) = match idx {
            Some(j) => (&self.group_work[j], self.dir.join(format!("candidate-{j}"))),
            None => (&self.workspace, self.dir.clone()),
        };
        let folder = base.join(format!("verify-{}", nonce()?));
        let copy = ws.test_copy(&folder, false)?;
        let selected = self.policy_check(tool, &folder).inspect_err(|_| {
            let _ = fs::remove_dir_all(&folder);
        })?;
        let hash = copy.hash.clone();
        let original = if super::targets::ids(self.flow())?.is_empty() {
            None
        } else {
            let dir = base.join(format!("verify-{}", nonce()?));
            let snapshot = ws.proof_copy(&dir, &[], &hash).inspect_err(|_| {
                let _ = fs::remove_dir_all(&folder);
            })?;
            let suite = self.policy_check(tool, &dir).inspect_err(|_| {
                let _ = fs::remove_dir_all(&dir);
                let _ = fs::remove_dir_all(&folder);
            })?;
            Some((dir, snapshot, suite))
        };
        let reporter = self.reporter(tool, &hash)?;
        let helper = root.join(crate::JOB_BIN);
        let timeout = self.record.flow.timeout_sec;
        let tool = tool.to_string();
        self.checking = Some(hash);
        self.group_check = idx;
        Ok(Activity::Worker(Job::spawn(move |stop| {
            let result = (|| -> jobs::Output {
                let started = Instant::now();
                let prior = if let Some((dir, snapshot, suite)) = &original {
                    snapshot.verify_inputs()?;
                    let out = jobs::policy_check(&helper, dir, &tool, suite, timeout, stop);
                    snapshot.verify_inputs()?;
                    Some((
                        &snapshot.hash,
                        super::targets::inspect(&tool, &suite.tests, dir, out)?.0,
                    ))
                } else {
                    None
                };
                copy.verify_inputs()?;
                let left = timeout.saturating_sub(started.elapsed().as_secs());
                if left == 0 || stop.load(std::sync::atomic::Ordering::Acquire) {
                    return Err("CHECK_CANCELLED".into());
                }
                let log = jobs::policy_check(&helper, &folder, &tool, &selected, left, stop);
                copy.verify_inputs()?;
                if let (Some((base_hash, before)), Some(reporter)) = (prior, reporter) {
                    let (after, text) =
                        super::targets::inspect(&tool, &selected.tests, &folder, log)?;
                    let summary = reporter.compare(base_hash, before, after)?;
                    return Ok((format!("{summary}\n{text}"), 0, 0));
                }
                log
            })();
            if let Some((dir, _, _)) = original
                && dir.parent() == Some(&base)
            {
                let _ = fs::remove_dir_all(dir);
            }
            // Only this invocation's fresh, private test copy.
            if folder.parent() == Some(&base) {
                let _ = fs::remove_dir_all(&folder);
            }
            result
        })))
    }
    pub(super) fn complete_candidate(&mut self, i: usize, ok: bool) -> Result<()> {
        let j = self.group_check.take().ok_or(INVALID)?;
        let expected = self.checking.take();
        let g = &mut self.record.groups[j];
        let s = &mut self.record.steps[i];
        let same = expected.is_some()
            && self.group_work[j]
                .preview()
                .is_ok_and(|(key, diff)| Some(key) == expected && !diff.is_empty());
        let pass = ok && same;
        g.verdict = if pass { "passed" } else { "failed" }.into();
        g.seal = if pass {
            expected.unwrap_or_default()
        } else {
            String::new()
        };
        g.summary = if ok && !same {
            STALE.into()
        } else {
            s.log
                .lines()
                .next()
                .unwrap_or_default()
                .chars()
                .take(512)
                .collect()
        };
        s.set(if pass { "done" } else { "failed" });
        self.record.capture();
        self.record.steps[i].reset()?;
        self.record.steps[i].log = self.candidates();
        Ok(())
    }
    pub(super) fn choose(&mut self, id: &str, digest: &str) -> Result<()> {
        self.choose_files(id, digest, None)
    }
    pub(super) fn choose_files(
        &mut self,
        id: &str,
        digest: &str,
        paths: Option<&[String]>,
    ) -> Result<()> {
        let j = self.group_idx(id)?;
        let rec = &self.record;
        let g = &rec.groups[j];
        if self.workspace.state() != "draft"
            || rec.state == "cancelled"
            || rec.selected().is_some()
            || !self.active.is_empty()
            || self.auto_step.is_some()
            || rec.steps.iter().any(|s| s.state == "question")
            || !rec.can_choose(j)?
        {
            return Err("CANDIDATE_NOT_SELECTABLE".into());
        }
        let source = &self.group_work[j];
        if g.seal != digest
            || source.preview()?.0 != digest
            || !self.workspace.preview()?.1.is_empty()
        {
            return Err(STALE.into());
        }
        let mut images = source.selected_images()?;
        if let Some(names) = paths {
            let needed = self.dependencies(Some(j), names)?;
            if names.is_empty() || needed.keys().any(|p| !names.contains(p)) {
                return Err("DEPENDENCY_REQUIRED".into());
            }
            let baseline = source.baseline_images()?;
            for (name, value) in &mut images {
                if !names.contains(name) {
                    *value = baseline
                        .iter()
                        .find(|(p, _)| p == name)
                        .ok_or(STALE)?
                        .1
                        .clone();
                }
            }
        }
        if source.preview()?.0 != digest {
            return Err(STALE.into());
        }
        self.copy_staging(&images)?;
        if self.workspace.selected_images()? != images {
            return Err(STALE.into());
        }
        let staged = self.workspace.preview()?.0;
        let i = rec.check_node()?;
        self.record.groups[j].staged = staged;
        self.record.target_receipt = None;
        for (k, grp) in self.record.groups.iter().enumerate() {
            if j != k {
                for &idx in &grp.writers {
                    self.record.steps[idx].set("skipped");
                }
            }
        }
        self.record.steps[i].reset()?;
        self.record.steps[i].log = format!("Selected {id}. Final check required.");
        self.record.digest.clear();
        self.record.checked.clear();
        self.quotes.clear();
        Ok(())
    }
    pub(super) fn restage_selected(&mut self) -> Result<()> {
        if let Some(j) = self.record.selected() {
            self.record.groups[j].staged = self.workspace.preview()?.0;
        }
        Ok(())
    }
    fn copy_staging(&self, images: &[(String, Option<String>)]) -> Result<()> {
        let edits = images
            .iter()
            .filter_map(|(p, s)| s.as_ref().map(|v| (p.clone(), v.clone())))
            .collect::<Vec<_>>();
        if !edits.is_empty() {
            self.workspace.edit_selected(&edits)?
        }
        for (path, body) in images {
            if body.is_none() {
                self.workspace.unstage_file(path)?
            }
        }
        Ok(())
    }
    pub(super) fn reset_candidates(&mut self, indices: &mut Vec<usize>) -> Result<()> {
        if self.record.groups.is_empty()
            || !indices.iter().any(|&i| self.record.group_for(i).is_some())
        {
            return Ok(());
        }
        if let Some(j) = self.record.selected() {
            if self.workspace.preview()?.0 != self.record.groups[j].staged {
                return Err(STALE.into());
            }
            self.copy_staging(&self.workspace.baseline_images()?)?;
            for g in &mut self.record.groups {
                g.staged.clear();
                for &idx in &g.writers {
                    if !indices.contains(&idx) && self.record.steps[idx].state == "skipped" {
                        if g.verdict == "passed" {
                            self.record.steps[idx].set("done")
                        } else {
                            indices.push(idx)
                        }
                    }
                }
            }
        }
        for g in &mut self.record.groups {
            if g.writers.iter().any(|i| indices.contains(i)) {
                g.seal.clear();
                g.verdict.clear();
                g.summary.clear()
            }
        }
        Ok(())
    }
}
