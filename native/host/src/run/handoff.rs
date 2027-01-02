//! Record metadata only. A running process or a selected node is not proof
//! of transmission. Bind every row and every review to the actual attempts.
use super::*;
use serde_json::{Value, json};
const INVALID: &str = "HANDOFF_INVALID";
const STALE: &str = "HANDOFF_CHANGED";

#[derive(Serialize, Deserialize)]
pub(super) struct Delivery {
    at: u64,
    kind: String,
    from: String,
    to: String,
    source: String,
    attempt: String,
    #[serde(default)]
    port: String,
}
impl Delivery {
    fn fresh(&self, r: &Record) -> bool {
        [(&self.from, &self.source), (&self.to, &self.attempt)]
            .into_iter()
            .all(|(id, stamp)| {
                id == "PC" && stamp.is_empty()
                    || r.flow.idx(id).is_ok_and(|i| r.steps[i].attempt == *stamp)
            })
    }
}
impl Record {
    fn retain_delivery(&mut self, row: Delivery) {
        self.transfer_revision = self.transfer_revision.saturating_add(1);
        self.transfers.push(row);
        if self.transfers.len() > 256 {
            self.transfers.drain(..self.transfers.len() - 256);
        }
    }
    pub(super) fn local_event(&mut self, i: usize, kind: &str, output: bool) {
        let id = self.flow.nodes[i].id.clone();
        let a = self.steps[i].attempt.clone();
        let (from, to, source, attempt) = if output {
            (id, "PC".into(), a, String::new())
        } else {
            ("PC".into(), id, String::new(), a)
        };
        self.retain_delivery(Delivery {
            at: epoch(),
            kind: kind.into(),
            from,
            to,
            source,
            attempt,
            port: String::new(),
        })
    }
    pub(super) fn dispatch(&mut self, i: usize, kind: &str, group: Option<usize>) {
        let node = &self.flow.nodes[i];
        let mut rows = vec![];
        for edge in &self.flow.edges {
            let Some((to, port)) = edge.to.split_once('.') else {
                continue;
            };
            if to != node.id {
                continue;
            }
            let Some((from, _)) = edge.from.split_once('.') else {
                continue;
            };
            let Ok(j) = self.flow.idx(from) else { continue };
            let parent = &self.flow.nodes[j];
            if self.steps[j].state != "done" || self.is_lead(j) {
                continue;
            }
            let delivered = match node.kind.as_str() {
                "Check" => port == "patches" && self.group_for(j) == group,
                "Agent" => match parent.kind.as_str() {
                    "Workspace" => self.flow.files().is_ok_and(|(_, files)| {
                        files.iter().any(|p| {
                            ["readPaths", "sendPaths"].into_iter().all(|k| {
                                node.config[k]
                                    .as_array()
                                    .is_none_or(|v| v.is_empty() || v.iter().any(|s| s == p))
                            })
                        })
                    }),
                    "Input" => !parent.field("goal").trim().is_empty(),
                    "Settings" => false,
                    _ => !self.steps[j].note.is_empty(),
                },
                "Approval" => matches!(port, "final" | "reviews"),
                "Apply" => port == "approval",
                _ => false,
            };
            if delivered {
                rows.push(Delivery {
                    at: epoch(),
                    kind: kind.into(),
                    from: from.into(),
                    to: to.into(),
                    source: self.steps[j].attempt.clone(),
                    attempt: self.steps[i].attempt.clone(),
                    port: format!("{}|{}", edge.from, edge.to),
                })
            }
        }
        for row in rows {
            self.retain_delivery(row)
        }
    }
    pub(super) fn transfer_edges(&self) -> String {
        let marked = self
            .transfers
            .iter()
            .rev()
            .filter(|e| !e.port.is_empty() && e.fresh(self))
            .take(16)
            .map(|e| e.port.as_str())
            .collect::<std::collections::HashSet<_>>();
        let edges = self
            .flow
            .edges
            .iter()
            .map(|edge| {
                let mut payload = json!(edge);
                if marked.contains(format!("{}|{}", edge.from, edge.to).as_str()) {
                    payload["delivered"] = json!(true);
                }
                payload
            })
            .collect::<Vec<_>>();
        json!(edges).to_string()
    }
    pub(super) fn delivery_log(&self) -> String {
        let items = self
            .transfers
            .iter()
            .rev()
            .take(64)
            .map(|item| {
                let mut v = json!(item);
                v["current"] = json!(item.fresh(self));
                v
            })
            .collect::<Vec<_>>();
        json!(items).to_string()
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Proposal {
    files: Vec<Edit>,
    #[serde(default, rename = "localCheckRequested")]
    local_check: bool,
    #[serde(default, rename = "localInspect")]
    inspect: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Edit {
    path: String,
    content: String,
}

pub(super) struct Ticket {
    key: String,
    attempt: String,
    file_hash: String,
    text: String,
    proposal: bool,
    created: Instant,
}
fn clean(raw: &str) -> Result<&str> {
    if raw.trim().is_empty()
        || raw.len() > 131072
        || raw.chars().any(|c| {
            c.is_control() && !matches!(c, '\r' | '\n' | '\t')
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
    {
        return Err(INVALID.into());
    }
    if dd_pty::looks_secret(raw) {
        return Err("SECRET_BLOCKED".into());
    }
    Ok(raw)
}
fn proposal(raw: &str) -> Result<&str> {
    let raw = raw.trim();
    let value = raw
        .strip_prefix("```json\n")
        .or_else(|| raw.strip_prefix("```\n"))
        .and_then(|v| v.strip_suffix("```"))
        .unwrap_or(raw)
        .trim();
    if value.starts_with('{') && value.ends_with('}') {
        Ok(value)
    } else {
        Err("INVALID_PROPOSAL".into())
    }
}
impl Run {
    #[cfg(test)]
    pub(crate) fn fixture_output(&mut self, i: usize, text: String) {
        self.screens.insert(i, text);
    }
    fn output(&self, i: usize) -> Result<String> {
        let step = &self.record.steps[i];
        let raw = self
            .screens
            .get(&i)
            .filter(|v| !v.trim().is_empty())
            .unwrap_or(&step.log);
        if self.flow().nodes[i].kind != "Agent"
            || !(step.ready()
                || matches!(self.active.get(&i).map(|a| &a.kind), Some(Activity::Pty(_))))
        {
            return Err("HANDOFF_UNAVAILABLE".into());
        }
        let text = raw.replace("\r\n", "\n");
        clean(&text)?;
        Ok(text)
    }
    pub(super) fn capture_excerpt(&mut self, i: usize) -> Result<String> {
        let text = self.output(i)?;
        self.excerpts.insert(
            i,
            Ticket {
                key: nonce()?,
                attempt: self.record.steps[i].attempt.clone(),
                file_hash: self.work_for(i).preview()?.0,
                text: text.clone(),
                proposal: false,
                created: Instant::now(),
            },
        );
        Ok(json!({"snapshot":self.excerpts[&i].key,"text":text}).to_string())
    }
    fn ticket(&mut self, i: usize, key: &str) -> Result<Ticket> {
        let t = self.excerpts.remove(&i).ok_or(STALE)?;
        if t.key != key
            || t.attempt != self.record.steps[i].attempt
            || t.created.elapsed().as_secs() >= 180
            || self.work_for(i).preview()?.0 != t.file_hash
        {
            return Err(STALE.into());
        }
        Ok(t)
    }
    pub(super) fn review_excerpt(
        &mut self,
        i: usize,
        key: &str,
        mode: &str,
        excerpt: &str,
    ) -> Result<String> {
        let mut t = self.ticket(i, key)?;
        if !matches!(mode, "note" | "proposal") || !t.text.contains(clean(excerpt)?) {
            return Err("HANDOFF_SELECTION".into());
        }
        let mut preview = excerpt.to_string();
        let mut paths = vec![];
        t.proposal = mode == "proposal";
        if t.proposal {
            let raw = proposal(excerpt)?;
            let data: Proposal = serde_json::from_str(raw).map_err(|_| "INVALID_PROPOSAL")?;
            if (data.local_check || data.inspect.is_some())
                && self.flow().nodes[i].config.get("localSteps").is_none()
            {
                return Err("LOCAL_TOOLS_PC_REQUIRED".into());
            }
            if data.files.is_empty()
                || data.files.len() > 48
                || !matches!(self.flow().nodes[i].role(), "code" | "test")
            {
                return Err("INVALID_PROPOSAL".into());
            }
            let mut edits = vec![];
            for edit in data.files {
                let path = edit.path.replace('\\', "/");
                if paths.contains(&path)
                    || dd_pty::looks_secret(&edit.content)
                    || edit.content.contains('\0')
                {
                    return Err(INVALID.into());
                }
                self.work_for(i).read_selected(&path)?;
                paths.push(path.clone());
                edits.push((path, Some(edit.content)));
            }
            self.stage_scope(i, &edits)?;
            let selected = serde_json::from_str::<Value>(raw).map_err(|_| INVALID)?;
            let payload = json!({"files":selected["files"]});
            preview = serde_json::to_string_pretty(&payload).map_err(|_| INVALID)?;
            t.text = payload.to_string();
        } else {
            t.text = excerpt.into();
        }
        t.key = format!("review-{}", nonce()?);
        t.created = Instant::now();
        let review = json!({"ticket":t.key,"paths":paths,"preview":preview,"mode":mode});
        self.excerpts.insert(i, t);
        Ok(review.to_string())
    }
    pub(super) fn adopt_excerpt(&mut self, root: &Path, i: usize, key: &str) -> Result<String> {
        let t = self.ticket(i, key)?;
        if !key.starts_with("review-") {
            return Err(STALE.into());
        }
        let id = self.flow().nodes[i].id.clone();
        let (action, kind) = if t.proposal {
            ("propose", "staged")
        } else {
            ("complete", "adopted")
        };
        let result = self.step(root, action, &[&id, &t.text, &t.attempt])?;
        self.record.local_event(i, kind, true);
        self.save()?;
        Ok(result)
    }
}
