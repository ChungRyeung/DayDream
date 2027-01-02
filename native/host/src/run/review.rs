//! PC-originated staging and revision. No original writes outside Workspace.
use super::*;
type Images = Vec<(String, Option<String>)>;
fn normalize(s: &str) -> String {
    s.replace('\\', "/")
}
impl Run {
    pub(crate) fn review_details(&self) -> String {
        let mut out = String::new();
        for (i, (node, s)) in self
            .record
            .flow
            .nodes
            .iter()
            .zip(&self.record.steps)
            .enumerate()
        {
            if let Ok(text) = self.reference_digest(i)
                && !text.is_empty()
            {
                out.push_str("참고 변경 배선 · 현재 입력 기준\n");
                out.push_str(&text);
            }
            let advisory = node.role() == "plan"
                && self.record.flow.edges.iter().any(|e| {
                    e.from.split_once('.').is_some_and(|(id, _)| id == node.id)
                        && e.to.ends_with(".summary")
                });
            if node.kind == "Check" || node.role() == "review" || advisory {
                if advisory {
                    out.push_str("리뷰 종합 · 참고 의견\n");
                }
                let detail = if dd_pty::looks_secret(&s.note) {
                    "[private]".into()
                } else {
                    one(&s.note)
                };
                out.push_str(&format!(
                    "{} · {} · {} · {} · {} · {}\n{}\n",
                    node.id,
                    node.label(),
                    one(node.field("provider")),
                    one(node.field("model")),
                    s.state,
                    s.attempt,
                    detail
                ))
            }
        }
        out
    }
    fn stage_owner(&self, node: &str, attempt: &str) -> Result<usize> {
        let idx = self.record.flow.idx(node)?;
        let n = &self.record.flow.nodes[idx];
        let s = &self.record.steps[idx];
        if !matches!(n.role(), "code" | "test")
            || n.config["readOnly"] == true
            || self.record.flow.scope == "read_only"
            || !s.ready()
            || s.attempt != attempt
            || self.count() != 0
            || self.team_paused()
            || !self.checked().is_empty()
            || self.record.state == "cancelled"
            || !self.bot().is_empty()
        {
            return Err("EDIT_BLOCKED".into());
        }
        Ok(idx)
    }
    pub(crate) fn move_plan(
        &self,
        node: &str,
        attempt: &str,
        key: &str,
        from: &str,
        to: &str,
    ) -> Result<(String, Images)> {
        let idx = self.stage_owner(node, attempt)?;
        let ws = self.work_for(idx);
        if ws.preview()?.0 != key {
            return Err("STALE_SELECTION".into());
        }
        let prefix = |s: &str| -> Result<String> {
            let s = normalize(s);
            let s = s.trim_end_matches('/');
            if s.is_empty()
                || s.len() > 512
                || s.contains(':')
                || s.split('/').any(|p| matches!(p, "" | "." | ".."))
            {
                return Err("INVALID_FOLDER".into());
            }
            Ok(format!("{s}/"))
        };
        let (src, dst) = (prefix(from)?, prefix(to)?);
        let (a, b) = (src.to_lowercase(), dst.to_lowercase());
        if a.starts_with(&b) || b.starts_with(&a) {
            return Err("겹치지 않는 서로 다른 두 폴더를 선택하세요.".into());
        }
        let files = ws.selected_images()?;
        let base = ws.baseline_images()?;
        let mut changes = vec![];
        let mut message = vec![];
        for (name, value) in &files {
            let (Some(tail), Some(body)) = (name.strip_prefix(&src), value) else {
                continue;
            };
            let target = format!("{dst}{tail}");
            if ![&files, &base]
                .iter()
                .all(|list| list.iter().any(|(p, v)| p == &target && v.is_none()))
            {
                return Err(format!(
                    "실행 전 비어 있는 이동 대상도 모두 지정하세요.   {target}"
                ));
            }
            message.push(format!("{name}  →  {target}   ({} B)", body.len()));
            changes.push((name.clone(), None));
            changes.push((target, Some(body.clone())));
        }
        if changes.is_empty() {
            return Err("선택한 원본 파일이 없습니다.".into());
        }
        self.stage_scope(idx, &changes)?;
        Ok((
            format!(
                "선택한 파일 {}개 · 원본 폴더와 선택하지 않은 파일은 유지됩니다.\n{}",
                message.len(),
                message.join("\n")
            ),
            changes,
        ))
    }
    pub(crate) fn review_stage(
        &mut self,
        node: &str,
        attempt: &str,
        key: &str,
        action: &str,
        args: &[&str],
    ) -> Result<()> {
        let idx = self.stage_owner(node, attempt)?;
        let ws = self.work_for(idx);
        let current = ws.selected_images()?;
        let find = |images: &Images, name: &str| {
            images
                .iter()
                .find(|(p, _)| p == &normalize(name))
                .map(|(_, v)| v.clone())
                .ok_or("NOT_SELECTED")
        };
        let edits = match (action, args) {
            ("move-tree", [from, to]) => self.move_plan(node, attempt, key, from, to)?.1,
            ("move", [from, to]) => {
                if normalize(from).to_lowercase() == normalize(to).to_lowercase() {
                    return Err(
                        "대소문자만 다른 경로는 별도 이동 대상으로 지정할 수 없습니다.".into(),
                    );
                }
                let value = find(&current, from)?.ok_or("SOURCE_MISSING")?;
                if find(&current, to)?.is_some() {
                    return Err("DESTINATION_EXISTS".into());
                }
                vec![(normalize(from), None), (normalize(to), Some(value))]
            }
            ("remove", [file]) if find(&current, file)?.is_some() => vec![(normalize(file), None)],
            ("restore", [file]) => vec![(normalize(file), find(&ws.baseline_images()?, file)?)],
            _ => return Err("STAGE_COMMAND".into()),
        };
        if matches!(action, "move" | "move-tree") {
            self.stage_scope(idx, &edits)?;
            if self.work_for(idx).preview()?.0 != key {
                return Err("STALE_SELECTION".into());
            }
            let original = self.record.moves.len();
            for [source, destination] in edits.as_chunks::<2>().0 {
                let link = (idx, source.0.clone(), destination.0.clone());
                if !self.record.moves.contains(&link) {
                    self.record.moves.push(link)
                }
            }
            // Remember both endpoints before staging. After interruption a
            // missing endpoint is harmless, a split approval is not.
            if self.record.moves.len() > 2048 {
                self.record.moves.truncate(original);
                return Err("MOVE_HISTORY_FULL".into());
            }
            if let Err(e) = self
                .save()
                .and_then(|_| self.write_stage(idx, &edits, Some(key)))
            {
                self.record.moves.truncate(original);
                self.save()?;
                return Err(e);
            }
        } else {
            self.write_stage(idx, &edits, Some(key))?;
        }
        self.save()
    }
    /// Close a selection under explicit move chains, including an intermediate
    /// draft name that no longer appears in the diff. Never guess from equal
    /// bytes or link a competing writer's discarded candidate.
    pub(crate) fn move_set(
        &self,
        paths: &[String],
        rows: &[(String, Option<String>, Option<String>)],
    ) -> Vec<String> {
        let mut connected = paths
            .iter()
            .map(String::as_str)
            .collect::<std::collections::BTreeSet<_>>();
        let selected = self.record.selected();
        loop {
            let len = connected.len();
            for (owner, from, to) in &self.record.moves {
                if let Some(group) = self.record.group_for(*owner)
                    && Some(group) != selected
                {
                    continue;
                }
                if connected.contains(from.as_str()) || connected.contains(to.as_str()) {
                    connected.insert(from);
                    connected.insert(to);
                }
            }
            if connected.len() == len {
                break;
            }
        }
        rows.iter()
            .filter(|(path, _, _)| connected.contains(path.as_str()))
            .map(|(path, _, _)| path.clone())
            .collect()
    }
    pub(crate) fn require_moves(
        &self,
        paths: &[String],
        rows: &[(String, Option<String>, Option<String>)],
    ) -> Result<()> {
        let linked = self.move_set(paths, rows);
        if linked.len() != paths.len() || linked.iter().any(|p| !paths.contains(p)) {
            return Err(format!(
                "이동한 파일은 출발·도착 경로를 함께 선택하세요. {}",
                linked.join(", ")
            ));
        }
        Ok(())
    }
    fn editable_review(&self) -> Result<()> {
        if self.state() != "review"
            || self.workspace.state() != "draft"
            || self.key().is_empty()
            || self.count() != 0
            || !self.bot().is_empty()
            || self.team_paused()
            || self.checked() != self.workspace.preview()?.0
        {
            return Err("STALE_REVIEW".into());
        }
        Ok(())
    }
    pub(crate) fn revise(&mut self, node: &str, text: &str) -> Result<()> {
        self.editable_review()?;
        let i = self.record.flow.idx(node)?;
        let agent = &self.record.flow.nodes[i];
        if !matches!(agent.role(), "code" | "test")
            || agent.config["readOnly"] == true
            || self.step_state(node)? != "done"
            || text.trim().is_empty()
            || text.len() > 4096
            || text.contains('\0')
            || dd_pty::looks_secret(text)
        {
            return Err("CORRECTION_TARGET".into());
        }
        self.rewind(i)?;
        self.record.steps[i].answer = format!("[수정 요청] {}", text.trim());
        self.save()
    }
    pub(crate) fn select_changes(&mut self, paths: &[String]) -> Result<()> {
        self.editable_review()?;
        if !self.record.groups.is_empty() && self.record.selected().is_none() {
            return Err("RESELECT_CANDIDATE".into());
        }
        if self
            .dependencies(None, paths)?
            .keys()
            .any(|p| !paths.contains(p))
        {
            return Err("DEPENDENCY_REQUIRED".into());
        }
        let (digest, changes) = self.workspace.review_images()?;
        self.require_moves(paths, &changes)?;
        if digest != self.checked()
            || paths.is_empty()
            || paths.len() >= changes.len()
            || paths
                .iter()
                .any(|p| !changes.iter().any(|(name, _, _)| name == p))
        {
            return Err("INVALID_SELECTION".into());
        }
        let removed = changes
            .into_iter()
            .filter_map(|(path, before, _)| (!paths.contains(&path)).then_some((path, before)))
            .collect::<Vec<_>>();
        let check = self
            .record
            .flow
            .nodes
            .iter()
            .position(|n| n.kind == "Check")
            .ok_or("CHECK_REQUIRED")?;
        // Rotate every check and review attempt before touching the draft.
        // A crash here leaves an unapproved copy, never an approved subset.
        let reset = (0..self.record.steps.len())
            .filter(|&i| {
                self.record.flow.reachable(check, i)
                    || i == check
                    || self.record.flow.nodes[i].role() == "review"
            })
            .collect::<Vec<_>>();
        self.reset_steps(&reset)?;
        self.record.capture();
        self.advance()?;
        self.save()?;
        self.workspace.stage_images(&digest, &removed)?;
        self.restage_selected()?;
        self.record
            .writes
            .retain(|w| !removed.iter().any(|(path, _)| path == &normalize(&w.path)));
        self.save()
    }
    pub(crate) fn undo_group(&mut self, digest: &str, paths: &[String]) -> Result<()> {
        if self.count() != 0 || self.state() != "applied" || self.workspace.state() != "applied" {
            return Err("UNDO_UNAVAILABLE".into());
        }
        self.require_moves(paths, &self.workspace.review_images()?.1)?;
        let result = self.workspace.undo_selected(digest, paths);
        self.advance()?;
        self.save()?;
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    struct Demo(PathBuf);
    impl Drop for Demo {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }
    fn act(r: &mut Run, op: &str, id: &str, fields: &[&str]) -> Result<String> {
        let attempt = r.attempt(id)?.to_owned();
        let mut args = vec![id];
        args.extend_from_slice(fields);
        args.push(&attempt);
        r.call(Path::new(""), op, &args)
    }
    #[test]
    fn tree_move_previews_all_targets_and_preserves_others() {
        let tmp = Demo(std::env::temp_dir().join(format!("dd-tree-{}", nonce().unwrap())));
        let project = tmp.0.join("project");
        for dir in ["old/nested", "new/nested"] {
            fs::create_dir_all(project.join(dir)).unwrap();
        }
        fs::write(project.join("old/one.txt"), "one").unwrap();
        fs::write(project.join("old/nested/two.txt"), "two").unwrap();
        fs::write(project.join("old/other.txt"), "leave").unwrap();
        let edge = |a: &str, b: &str| json!({"from":a,"to":b});
        let graph = json!({
            "schema":1,"name":"relocation","scope":"applicable","executionVersion":2,"localOnly":true,
            "nodes":[
                {"id":"start","kind":"Input","config":{"goal":"Move"}},
                {"id":"folder","kind":"Workspace","config":{"dir":project,"files":["old/one.txt","old/nested/two.txt"],"moveTargets":["new/one.txt","new/nested/two.txt"]}},
                {"id":"write","kind":"Agent","config":{"role":"code","provider":"ollama"}},
                {"id":"check","kind":"Check","config":{"requireTest":true}},
                {"id":"ok","kind":"Approval","config":{}},{"id":"apply","kind":"Apply","config":{}}
            ],
            "edges":[edge("start.request","write.request"),edge("folder.workspace","write.workspace"),
                     edge("write.patch","check.patches"),edge("check.final","ok.final"),edge("ok.approval","apply.approval")]
        });
        let flow = crate::expand::expand(&graph.to_string()).unwrap();
        let mut run = Run::create(tmp.0.join("run"), flow.clone(), String::new()).unwrap();
        let stamp = run.workspace.preview().unwrap().0;
        let attempt = run.attempt("write").unwrap().to_owned();
        for to in ["old", "OLD", "../outside", "old/another", "new/nested"] {
            assert!(
                run.review_stage("write", &attempt, &stamp, "move-tree", &["old", to])
                    .is_err()
            );
            assert_eq!(stamp, run.workspace.preview().unwrap().0);
        }
        let (text, images) = run
            .move_plan("write", &attempt, &stamp, "old", "new")
            .unwrap();
        assert_eq!(images.len(), 4);
        assert!(text.contains("new/nested/two.txt") && !text.contains("other.txt"));
        run.review_stage("write", &attempt, &stamp, "move-tree", &["old", "new"])
            .unwrap();
        assert_eq!(run.workspace.review_images().unwrap().1.len(), 4);
        assert_eq!(
            run.workspace.read_selected("new/nested/two.txt").unwrap(),
            "two"
        );
        assert!(
            run.review_stage("write", &attempt, &stamp, "move-tree", &["new", "old"])
                .is_err()
        );
        assert_eq!(fs::read(project.join("old/other.txt")).unwrap(), b"leave");
        assert_eq!(fs::read(project.join("old/one.txt")).unwrap(), b"one");
        fs::write(project.join("new/one.txt"), "late").unwrap();
        assert!(Run::create(tmp.0.join("other"), flow, String::new()).is_err());
    }
    #[test]
    fn changes_must_be_rechecked_and_correction_reaches_chosen_writer() {
        let tmp = Demo(std::env::temp_dir().join(format!("dd-file-review-{}", nonce().unwrap())));
        fs::create_dir(&tmp.0).unwrap();
        let project = tmp.0.join("project");
        fs::create_dir(&project).unwrap();
        fs::write(project.join("a.txt"), "original").unwrap();
        fs::write(project.join("b.txt"), "").unwrap();
        let wire = |a: &str, b: &str| json!({"from":a,"to":b});
        let graph = json!({
            "schema":1,"name":"revisions","scope":"applicable","executionVersion":2,"localOnly":true,
            "nodes":[
                {"id":"start","kind":"Input","config":{"goal":"Edit"}},
                {"id":"folder","kind":"Workspace","config":{"dir":project,"files":["a.txt","b.txt","c.txt"]}},
                {"id":"write","kind":"Agent","config":{"role":"code","provider":"ollama"}},
                {"id":"check","kind":"Check","config":{"requireTest":true}},
                {"id":"ok","kind":"Approval","config":{}},{"id":"apply","kind":"Apply","config":{}}
            ],
            "edges":[wire("start.request","write.request"),wire("folder.workspace","write.workspace"),
                     wire("write.patch","check.patches"),wire("check.final","ok.final"),wire("ok.approval","apply.approval")]
        });
        let flow = crate::expand::expand(&graph.to_string()).unwrap();
        let mut run = Run::create(tmp.0.join("run"), flow, String::new()).unwrap();
        let stamp = run.workspace.preview().unwrap().0;
        let attempt = run.attempt("write").unwrap().to_owned();
        assert!(
            run.review_stage("write", &attempt, &stamp, "move", &["a.txt", "b.txt"])
                .is_err()
        );
        run.review_stage("write", &attempt, &stamp, "move", &["a.txt", "c.txt"])
            .unwrap();
        assert!(
            run.review_stage("write", &attempt, &stamp, "remove", &["b.txt"])
                .is_err()
        );
        let current = run.workspace.preview().unwrap().0;
        run.review_stage("write", &attempt, &current, "remove", &["b.txt"])
            .unwrap();
        assert_eq!(run.workspace.review_images().unwrap().1.len(), 3);
        act(&mut run, "complete", "write", &["staged"]).unwrap();
        act(&mut run, "complete", "check", &["checked"]).unwrap();
        let key = run.key().to_owned();
        assert_eq!(run.state(), "review");
        assert!(run.select_changes(&["c.txt".into()]).is_err());
        assert_eq!(run.state(), "review");
        run.select_changes(&["c.txt".into(), "a.txt".into()])
            .unwrap();
        assert_eq!(run.state(), "ready");
        assert!(run.key().is_empty() && run.checked().is_empty());
        let mut run = Run::load(tmp.0.join("run")).unwrap();
        assert_eq!(
            run.workspace.review_images().unwrap().1,
            vec![
                ("a.txt".into(), Some("original".into()), None),
                ("c.txt".into(), None, Some("original".into()))
            ]
        );
        act(&mut run, "complete", "check", &["rechecked"]).unwrap();
        assert_ne!(run.key(), key);
        assert!(run.call(Path::new(""), "apply", &[&key]).is_err());
        assert!(run.revise("check", "invalid handler").is_err());
        run.revise("write", "Please fix the name").unwrap();
        assert!(run.key().is_empty() && run.checked().is_empty());
        assert_ne!(run.attempt("write").unwrap(), attempt);
        assert!(
            act(&mut run, "task", "write", &[])
                .unwrap()
                .contains("Please fix the name")
        );
        assert_eq!(fs::read(project.join("a.txt")).unwrap(), b"original");
        assert!(project.join("b.txt").is_file() && !project.join("c.txt").exists());
        // A writer can explicitly refer another writer to selected changes
        // without disclosing even the name of a path omitted by the recipient.
        let mut graph = graph;
        graph["nodes"].as_array_mut().unwrap().push(json!({
            "id":"tester","kind":"Agent","config":{"role":"test","provider":"ollama","readPaths":["a.txt","b.txt"],"sendPaths":["a.txt"]}
        }));
        graph["edges"].as_array_mut().unwrap().extend([
            wire("start.request", "tester.request"),
            wire("folder.workspace", "tester.workspace"),
            wire("write.patch", "tester.reference"),
            wire("tester.patch", "check.patches"),
        ]);
        let flow = crate::expand::expand(&graph.to_string()).unwrap();
        let mut follow = Run::create(tmp.0.join("follow"), flow, String::new()).unwrap();
        act(&mut follow, "edit", "write", &["a.txt", "public"]).unwrap();
        act(&mut follow, "edit", "write", &["b.txt", "excluded"]).unwrap();
        act(&mut follow, "complete", "write", &["edited"]).unwrap();
        let prompt = act(&mut follow, "task", "tester", &[]).unwrap();
        assert!(
            prompt.contains("write.patch → tester.reference") && prompt.contains("changed a.txt")
        );
        assert!(!prompt.contains("b.txt") && !prompt.contains("excluded"));
    }
}
