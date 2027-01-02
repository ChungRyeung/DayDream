//! A voluntarily resumable Claude Code terminal is confined to one live host,
//! one step and the exact same reviewed task. Session IDs never enter run.json.
use super::*;
use crate::sessions::require_open;

#[derive(Clone)]
pub(in crate::run) struct Bookmark {
    session: dd_pty::Conversation,
    task: String,
}
pub(in crate::run) type Opening =
    std::sync::mpsc::Receiver<Result<(dd_pty::Terminal, Option<Bookmark>)>>;
const UNAVAILABLE: &str = "CLAUDE_RESUME_UNAVAILABLE";
enum ConsolePlan {
    Fresh(PathBuf),
    Linked(Bookmark),
}

impl Run {
    fn eligible_conversation(&self, i: usize) -> Result<()> {
        require_open(self)?;
        let r = &self.record;
        let n = &r.flow.nodes[i];
        if !r.bot.is_empty()
            || r.flow.local_only
            || r.flow.scope == "read_only"
            || r.repair.is_some()
            || !r.groups.is_empty()
            || r.flow.policy_helper(i)
            || n.kind != "Agent"
            || n.field("provider") != "claude"
            || !n.allows_mode("interactive")
            || !matches!(n.role(), "plan" | "code" | "test")
            || !r.steps[i].ready()
            || self.active.contains_key(&i)
            || self.workspace.state() != "draft"
        {
            return Err(UNAVAILABLE.into());
        }
        Ok(())
    }
    fn task_signature(&self, i: usize) -> Result<String> {
        let task = self.task(i)?;
        dd_owner::ntfs::digest(task.as_bytes()).map_err(|_| UNAVAILABLE.into())
    }
    pub(super) fn memory_status(&self, i: usize) -> Result<&'static str> {
        self.eligible_conversation(i)?;
        let Some(previous) = self.bookmarks.get(&i) else {
            return Ok("none");
        };
        Ok(
            if previous.session.expired() || previous.task != self.task_signature(i)? {
                "stale"
            } else {
                "linked"
            },
        )
    }
    fn console_directory(&self) -> Result<PathBuf> {
        let dir = self.dir.join(format!("ac-console-{}", nonce()?));
        fs::create_dir(&dir).map_err(|_| "CONSOLE_CREATE")?;
        Ok(dir)
    }
    pub(super) fn remember(&self, i: usize, mode: &str) -> Result<Bookmark> {
        let status = self.memory_status(i)?;
        match mode {
            "remember" if status == "none" => {
                let mut bytes = [0; 16];
                getrandom::fill(&mut bytes).map_err(|_| "NO_ENTROPY")?;
                let task = self.task_signature(i)?;
                let session = dd_pty::Conversation::new(self.console_directory()?, bytes);
                Ok(Bookmark { session, task })
            }
            "resume" if status == "linked" => self
                .bookmarks
                .get(&i)
                .cloned()
                .ok_or_else(|| UNAVAILABLE.into()),
            _ => Err("CLAUDE_RESUME_CHANGED".into()),
        }
    }
    pub(in crate::run) fn open_terminal(
        &mut self,
        i: usize,
        root: &Path,
        values: &[&str],
    ) -> Result<Activity> {
        let helper = root.join(crate::PTY_BIN);
        let node = &self.record.flow.nodes[i];
        if node.config.get("outputTokens").is_some()
            || node.config.get("localSteps").is_some()
            || node.config["research"] == true
        {
            return Err("LOCAL_MODEL_CONTROLS_REQUIRE_INFERENCE".into());
        }
        let effort = node.field("effort").to_owned();
        let (provider, model) = (
            node.field("provider").to_owned(),
            node.field("model").to_owned(),
        );
        let step = &self.record.steps[i];
        let (cols, rows) = (step.cols, step.rows);
        let next = match values {
            [] => ConsolePlan::Fresh(self.console_directory()?),
            [mode @ ("remember" | "resume")] => ConsolePlan::Linked(self.remember(i, mode)?),
            _ => return Err(UNAVAILABLE.into()),
        };
        if values.is_empty() {
            self.bookmarks.remove(&i);
        }
        let (tx, rx) = std::sync::mpsc::sync_channel(1);
        std::thread::spawn(move || {
            let opened = match next {
                ConsolePlan::Linked(mut saved) => saved
                    .session
                    .open_with_effort(&helper, &model, &effort)
                    .map(|console| (console, Some(saved))),
                ConsolePlan::Fresh(dir) => {
                    dd_pty::launch_with_effort(&helper, &provider, &model, &effort, &dir)
                        .map(|console| (console, None))
                }
            };
            let result = opened.and_then(|(mut console, bookmark)| {
                console.resize(cols, rows)?;
                Ok((console, bookmark))
            });
            let _ = tx.send(result);
        });
        Ok(Activity::Opening(rx))
    }
}
