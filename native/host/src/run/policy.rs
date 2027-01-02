//! Guard side effects at dispatch AND at worker handoff. Read-only history,
//! interruption and restoration of a receipt survive a policy change.
use super::*;
use crate::project_policy::{self, Policy};

impl Run {
    fn active_policy(&self) -> Result<Option<Policy>> {
        project_policy::verify(
            self.dir.parent().ok_or("PROFILE_IO")?,
            &self.record.flow,
            self.record.project_policy.as_ref(),
        )
    }
    fn guard_changes(&self, policy: &Policy) -> Result<()> {
        for ws in std::iter::once(&self.workspace).chain(&self.group_work) {
            for (path, _, _) in ws.review_images()?.1 {
                policy.writable(&path)?;
            }
        }
        Ok(())
    }
    pub(crate) fn policy_guard(&self) -> Result<()> {
        if let Some(policy) = self.active_policy()? {
            self.guard_changes(&policy)?;
        }
        Ok(())
    }
    pub(crate) fn policy_changes(&self, changes: &[(String, Option<String>)]) -> Result<()> {
        if let Some(policy) = self.active_policy()? {
            for (path, _) in changes {
                policy.writable(path)?;
            }
        }
        Ok(())
    }
    pub(super) fn policy_action(&self, op: &str, args: &[&str]) -> Result<()> {
        if matches!(
            op,
            "status"
                | "decision"
                | "events"
                | "transfers"
                | "terminal"
                | "graph"
                | "targets"
                | "read"
                | "files"
                | "candidate"
                | "candidates"
                | "diff"
                | "cancel"
                | "stop"
                | "resize"
                | "recover"
                | "undo"
                | "cost"
                | "cost_pending"
                | "cost_settle"
        ) {
            return Ok(());
        }
        let Some(policy) = self.active_policy()? else {
            return Ok(());
        };
        if op == "check"
            && jobs::offline::runner(args.get(1).copied().unwrap_or_default())? != policy.runner()
        {
            return Err("PROJECT_RUNNER_MISMATCH".into());
        }
        if op == "complete"
            && policy.runner() != "none"
            && args.first().is_some_and(|id| {
                self.flow()
                    .nodes
                    .iter()
                    .any(|n| n.id == *id && n.kind == "Check")
            })
        {
            return Err("EXTERNAL_CHECK_REQUIRED".into());
        }
        self.guard_changes(&policy)
    }
    pub(crate) fn policy_check(&self, tool: &str, target: &Path) -> Result<jobs::Suite> {
        let tool = jobs::offline::runner(tool)?;
        let mut suite = self.checked_suite(tool, target)?;
        if jobs::offline::configured(tool) {
            let mut names = self.flow().files()?.1;
            names.extend(suite.tests.clone());
            if let Some(policy) = self.active_policy()? {
                names.extend(policy.staged_paths());
            }
            names.sort();
            names.dedup();
            suite.offline = jobs::offline::prepare(tool, target, &names)?;
            if suite.tests.is_empty() {
                suite.tests = super::targets::tests(self.flow())?;
            }
        }
        Ok(suite)
    }
    fn checked_suite(&self, tool: &str, target: &Path) -> Result<jobs::Suite> {
        let Some(policy) = self.active_policy()? else {
            return if super::targets::ids(self.flow())?.is_empty() {
                Ok(jobs::Suite::default())
            } else {
                Ok(jobs::Suite {
                    tests: super::targets::tests(self.flow())?,
                    restricted: false,
                    offline: None,
                })
            };
        };
        if policy.runner() != tool {
            return Err("PROJECT_RUNNER_MISMATCH".into());
        }
        self.guard_changes(&policy)?;
        let tests = project_policy::stage(
            self.dir.parent().ok_or("PROFILE_IO")?,
            &self.record.flow,
            self.record.project_policy.as_ref(),
            target,
        )?;
        Ok(jobs::Suite {
            tests,
            restricted: policy.restricted(),
            offline: None,
        })
    }
}
