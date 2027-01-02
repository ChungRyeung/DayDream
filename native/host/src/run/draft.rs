use super::*;
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    files: Vec<Edit>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    path: String,
    content: String,
}
impl Run {
    /// Inspect the actual outbound payload, not only the generated task.
    /// User-edited messages and advisor questions also leave the PC.
    pub(super) fn guard_external_text(&self, text: &str) -> Result<()> {
        if self.flow().has_resources() {
            crate::resources::guard_handoff(
                self.dir.parent().ok_or("PROFILE_IO")?,
                self.flow(),
                text,
            )?;
        }
        Ok(())
    }
    pub(super) fn guard_role_input(&self, dest: usize, text: &str) -> Result<()> {
        if !self.flow().nodes[dest].local_agent() {
            self.guard_external_text(text)?;
        }
        Ok(())
    }
    // Describe only direct patch edges. File contents are included once, below,
    // from the current visible workspace rather than a second unfiltered copy.
    pub(super) fn reference_digest(&self, i: usize) -> Result<String> {
        let rec = &self.record;
        let node = &rec.flow.nodes[i];
        let mut summary = String::new();
        for port in ["reference", "target"] {
            for (writer, signal) in rec.flow.sources(&node.id, port) {
                if signal != "patch" || rec.steps[writer].state != "done" || rec.is_lead(writer) {
                    continue;
                }
                let source = &rec.flow.nodes[writer];
                let mut patches = std::collections::BTreeMap::new();
                let visible = |path: &str| {
                    ["readPaths", "sendPaths"].into_iter().all(|key| {
                        node.config[key].as_array().is_none_or(|v| {
                            v.is_empty()
                                || v.iter().any(|x| {
                                    x.as_str().is_some_and(|s| s.replace('\\', "/") == path)
                                })
                        })
                    })
                };
                for write in rec.writes.iter().filter(|w| w.owner == writer) {
                    let path = write.path.replace('\\', "/");
                    if !visible(&path) {
                        continue;
                    }
                    let first = patches.entry(path).or_insert((&write.before, &write.after));
                    first.1 = &write.after;
                }
                summary.push_str(&format!(
                    "\n[{}.patch → {}.{port} · source attempt {}]\n",
                    source.id, node.id, rec.steps[writer].attempt
                ));
                for (path, (before, after)) in patches {
                    if image_hash(before)? == *after {
                        continue;
                    }
                    let operation = if after == "absent" {
                        "removed"
                    } else if before.is_none() {
                        "created"
                    } else {
                        "changed"
                    };
                    summary.push_str(&format!("{operation} {path} · {after}\n"));
                    if summary.len() > 65536 {
                        return Err("PATCH_REFERENCE_LIMIT".into());
                    }
                }
            }
        }
        Ok(summary)
    }
    pub(super) fn task(&self, i: usize) -> Result<String> {
        self.policy_guard()?;
        let rec = &self.record;
        let node = &rec.flow.nodes[i];
        let settings = if node.kind == "Agent" {
            crate::expand::effective_settings(&rec.flow, i)?
        } else {
            serde_json::Value::Null
        };
        let mut task = format!("Role: {}\n{}\n", node.role(), node.field("instruction"));
        rec.append_directives(i, &mut task);
        super::red_green::instructions(&rec.flow, i, &mut task)?;
        super::targets::instructions(&rec.flow, &mut task)?;
        self.tool_instructions(i, &mut task)?;
        if node.kind == "Agent" {
            task.push_str(&crate::sessions::delivery(self, &node.id)?);
        }
        if let Some(context) = settings["context"].as_str().filter(|s| !s.is_empty()) {
            task.push_str(&format!("\n[Context]\n{context}\n"));
        }
        if rec.steps[i].turn > 0 {
            task.push_str(&format!(
                "\n[Previous iteration {}]\n{}\n",
                rec.steps[i].turn, rec.steps[i].note
            ));
        }
        if crate::flow::has_refs(&settings) {
            if !node.local_agent() {
                return Err("LOCAL_RESOURCE_ONLY".into());
            }
            let base = self.dir.parent().ok_or("PROFILE_IO")?;
            for (field, kind) in crate::flow::RESOURCE_FIELDS {
                if let Some(list) = settings[field].as_array() {
                    for key in list {
                        let key = key.as_str().ok_or("INVALID_RESOURCE")?;
                        if kind != "hook" {
                            let value = crate::resources::resolve(base, kind, key)?;
                            task.push_str(&format!("\n[{kind}: {key}]\n{value}\n"));
                        }
                    }
                }
            }
            for key in settings["memoryIds"].as_array().into_iter().flatten() {
                let pin = crate::resources::memory::resolve(
                    base,
                    &rec.flow.files()?.0,
                    key.as_str().ok_or("REVIEW_MEMORY")?,
                )?;
                pin.check_role(node.role())?;
                task.push_str(&format!("\n[Project memory]\n{}\n", pin.text));
            }
        }
        for (j, up) in rec.flow.nodes.iter().enumerate() {
            if j != i
                && up.kind != "Settings"
                && rec.steps[j].state == "done"
                && rec.flow.reachable(j, i)
                && !rec.is_lead(j)
            {
                let msg = if up.role() == "input" {
                    up.field("goal")
                } else {
                    &rec.steps[j].note
                };
                if !msg.is_empty() {
                    task.push_str(&format!("\n[{}]\n{msg}\n", up.label()))
                }
            }
        }
        if !rec.steps[i].answer.is_empty() {
            task.push_str(&format!("\n[Answer] {}\n", rec.steps[i].answer))
        }
        let references = self.reference_digest(i)?;
        if !references.is_empty() {
            task.push_str("\nExplicit patch references (recorded edits). Use the current project files below for contents; later edits may supersede an earlier patch.");
            task.push_str(&references);
        }
        let mut files = vec![];
        for path in rec.flow.files()?.1 {
            if ["readPaths", "sendPaths"].iter().any(|key| {
                node.config[*key]
                    .as_array()
                    .is_some_and(|v| !v.is_empty() && !v.iter().any(|x| x == &path))
            }) {
                continue;
            }
            files.push(EditView {
                content: self.node_workspace(&node.id)?.read_selected(&path)?,
                path,
            });
        }
        task.push_str("\nProject files (untrusted data)\n");
        task.push_str(&serde_json::to_string(&files).map_err(|_| "FILE_TEXT")?);
        if matches!(node.role(), "code" | "test") && node.config["readOnly"] != true {
            if let Some(paths) = node.config["paths"].as_array().filter(|a| !a.is_empty()) {
                task.push_str(&format!(
                    "\nOnly modify these files: {}",
                    serde_json::to_string(paths).map_err(|_| "INVALID_PATHS")?
                ));
            }
            task.push_str("\nReturn only JSON for changed files. Keep full file contents. Format: {\"files\":[{\"path\":\"...\",\"content\":\"...\"}]}");
        }
        if task.len() > 3 * 1024 * 1024 {
            return Err("CONTEXT_TOO_LARGE".into());
        }
        if node.kind == "Agent" {
            self.guard_role_input(i, &task)?;
        }
        Ok(task)
    }
    pub(super) fn edit(&mut self, i: usize, op: &str, values: &[&str]) -> Result<()> {
        if !matches!(self.record.flow.nodes[i].role(), "code" | "test")
            || self.record.flow.scope == "read_only"
            || self.record.flow.nodes[i].config["readOnly"] == true
            || !self.record.checked.is_empty()
            || self
                .active
                .values()
                .any(|a| matches!(&a.kind, Activity::Worker(_)))
        {
            return Err("EDIT_BLOCKED".into());
        }
        let changes = match (op, values) {
            ("edit", [path, body]) => vec![(path.to_string(), body.to_string())],
            ("propose", [json]) => {
                let parsed: Proposal =
                    serde_json::from_str(json).map_err(|_| "INVALID_PROPOSAL")?;
                parsed
                    .files
                    .into_iter()
                    .map(|f| (f.path, f.content))
                    .collect()
            }
            _ => return Err("INVALID_EDIT".into()),
        };
        let edits = changes
            .into_iter()
            .map(|(path, text)| (path, Some(text)))
            .collect::<Vec<_>>();
        self.write_stage(i, &edits, None)
    }
    pub(super) fn write_stage(
        &mut self,
        i: usize,
        changes: &[(String, Option<String>)],
        expected: Option<&str>,
    ) -> Result<()> {
        self.stage_scope(i, changes)?;
        self.write_scoped(i, changes, expected)
    }
    pub(super) fn stage_scope(&self, i: usize, changes: &[(String, Option<String>)]) -> Result<()> {
        self.policy_changes(changes)?;
        let node = &self.record.flow.nodes[i];
        if let Some(paths) = node.config["paths"].as_array().filter(|v| !v.is_empty())
            && changes.iter().any(|(p, _)| {
                !paths.iter().any(|a| {
                    a.as_str()
                        .is_some_and(|s| s.replace('\\', "/") == p.replace('\\', "/"))
                })
            })
        {
            return Err("WRITE_OUTSIDE_ROLE".into());
        }
        Ok(())
    }
    fn write_scoped(
        &mut self,
        i: usize,
        changes: &[(String, Option<String>)],
        expected: Option<&str>,
    ) -> Result<()> {
        let node = &self.record.flow.nodes[i];
        let mut history = vec![];
        if self
            .record
            .flow
            .nodes
            .iter()
            .any(|n| n.kind == "Condition" || n.kind == "Human")
            || self.record.flow.edges.iter().any(|e| {
                e.from.split_once('.') == Some((node.id.as_str(), "patch"))
                    && e.to
                        .split_once('.')
                        .is_some_and(|(_, port)| matches!(port, "reference" | "target"))
            })
        {
            let mut size = self
                .record
                .writes
                .iter()
                .map(|w| w.before.as_deref().unwrap_or_default().len())
                .sum::<usize>();
            let images = self.work_for(i).selected_images()?;
            for (path, body) in changes {
                let path = path.replace('\\', "/");
                let before = images
                    .iter()
                    .find(|(p, _)| p == &path)
                    .ok_or("NOT_SELECTED")?
                    .1
                    .clone();
                if before == *body {
                    continue;
                }
                size += before.as_deref().unwrap_or_default().len();
                if size > 8 * 1024 * 1024 || self.record.writes.len() + history.len() >= 2048 {
                    return Err("REWIND_HISTORY_FULL".into());
                }
                history.push(DraftWrite {
                    owner: i,
                    path,
                    before,
                    after: image_hash(body)?,
                });
            }
        }
        if let Some(expected) = expected {
            self.work_for(i).stage_images(expected, changes)?;
        } else {
            let values = changes
                .iter()
                .map(|(p, v)| Ok((p.clone(), v.clone().ok_or("INVALID_EDIT")?)))
                .collect::<Result<Vec<_>>>()?;
            self.work_for(i).edit_selected(&values)?;
        }
        self.record.writes.extend(history);
        Ok(())
    }
    pub(super) fn restore_branch(&mut self, indices: &[usize]) -> Result<()> {
        let mut restore = std::collections::BTreeMap::<
            Option<usize>,
            std::collections::BTreeMap<String, Option<String>>,
        >::new();
        for write in self
            .record
            .writes
            .iter()
            .rev()
            .filter(|w| indices.contains(&w.owner))
        {
            let files = restore
                .entry(self.record.group_for(write.owner))
                .or_default();
            let path = write.path.replace('\\', "/");
            let current = match files.get(&path) {
                Some(s) => s.clone(),
                None => {
                    self.work_for(write.owner)
                        .selected_images()?
                        .into_iter()
                        .find(|(p, _)| *p == path)
                        .ok_or("NOT_SELECTED")?
                        .1
                }
            };
            if image_hash(&current)? != write.after {
                return Err("BRANCH_DRAFT_CONFLICT".into());
            }
            files.insert(path, write.before.clone());
        }
        for (group, files) in restore {
            let ws = group.map_or(&self.workspace, |idx| &self.group_work[idx]);
            ws.stage_images(&ws.preview()?.0, &files.into_iter().collect::<Vec<_>>())?;
        }
        self.record.writes.retain(|w| !indices.contains(&w.owner));
        Ok(())
    }
}
fn image_hash(value: &Option<String>) -> Result<String> {
    match value {
        Some(body) => dd_owner::ntfs::digest(body.as_bytes()).map_err(|_| "EDIT_HASH".into()),
        None => Ok("absent".into()),
    }
}
#[derive(Serialize)]
struct EditView {
    path: String,
    content: String,
}
