//! Four isolated workspaces and one approval hash. Generated snippets are
//! suggestions only; the checker executes the exact user-approved sources.
use super::*;
use std::collections::BTreeSet;
mod evidence;
mod plan;
use plan::{Plan, Proof, proof};
#[cfg(test)]
mod tests;
const INVALID: &str = "INVALID_RED_GREEN";
const UNSUPPORTED: &str = "UNSUPPORTED_RED_GREEN";

pub(super) fn passed(runner: &str, tests: &[String], log: &str) -> Result<BTreeSet<String>> {
    if runner == "cargo" {
        return super::targets::cargo(log);
    }
    if !matches!(runner, "node" | "pytest" | "python" | "vitest") || tests.is_empty() {
        return Err("CHECK_EVIDENCE".into());
    }
    let plan = Plan {
        runner: runner.to_owned(),
        tests: tests.to_vec(),
        rows: Vec::new(),
    };
    let names = plan.evidence(log, false)?;
    let valid = match runner {
        "node" => !names.iter().any(|n| {
            tests.iter().any(|p| {
                n == p
                    || n.ends_with(&format!("/{p}"))
                    || n.replace('\\', "/").ends_with(&format!("/{p}"))
            })
        }),
        "pytest" | "vitest" => {
            tests
                .iter()
                .all(|p| names.iter().any(|n| n.starts_with(&format!("{p}::"))))
                && names
                    .iter()
                    .all(|n| tests.iter().any(|p| n.starts_with(&format!("{p}::"))))
        }
        "python" => tests.iter().all(|p| {
            names.iter().any(|n| {
                n.starts_with(&format!("{}.", p.trim_end_matches(".py").replace('/', ".")))
            })
        }),
        _ => false,
    };
    if !valid {
        return Err("CHECK_EVIDENCE".into());
    }
    Ok(names)
}

fn scoped(node: &crate::flow::Node, key: &str, path: &str) -> bool {
    node.config[key].as_array().is_none_or(|v| {
        v.is_empty()
            || v.iter()
                .any(|x| x.as_str().is_some_and(|s| s.replace('\\', "/") == path))
    })
}
fn owns(node: &crate::flow::Node, p: &Proof) -> bool {
    scoped(node, "paths", &p.test)
        && ["readPaths", "sendPaths"].iter().all(|k| {
            scoped(node, k, &p.test) && p.module.as_ref().is_none_or(|m| scoped(node, k, m))
        })
}
pub(crate) fn validate(flow: &Flow) -> Result<()> {
    super::targets::validate(flow)?;
    let Some(plan) = proof(flow)? else {
        return Ok(());
    };
    let check = flow
        .nodes
        .iter()
        .find(|n| n.kind == "Check")
        .ok_or(INVALID)?;
    if check.field("mode") == "compete" {
        flow.groups()?;
    }
    let mut groups = std::collections::BTreeMap::<_, Vec<_>>::new();
    for (i, _) in flow.sources(&check.id, "patches") {
        let n = &flow.nodes[i];
        if n.role() == "test" {
            let key = if check.field("mode") == "compete" {
                n.field("groupId")
            } else {
                ""
            };
            groups.entry(key).or_default().push(n);
        }
    }
    for nodes in groups.values() {
        for (_, rows) in plan.by_file() {
            if nodes
                .iter()
                .filter(|n| rows.iter().all(|p| owns(n, p)))
                .count()
                != 1
            {
                return Err("RED_GREEN_TEST_SCOPE".into());
            }
        }
    }
    Ok(())
}
pub(super) fn validate_new(flow: &Flow, workspace: &Workspace) -> Result<()> {
    let Some(n) = flow.nodes.iter().find(|n| n.kind == "Workspace") else {
        return Ok(());
    };
    if let Some(create) = n.config["create"].as_array().filter(|a| !a.is_empty()) {
        let images = workspace.baseline_images()?;
        if create.iter().any(|v| {
            !images
                .iter()
                .any(|(s, b)| v.as_str().is_some_and(|p| p.replace('\\', "/") == *s) && b.is_none())
        }) {
            return Err("TEST_FILE_EXISTS".into());
        }
    }
    Ok(())
}
pub(super) fn instructions(flow: &Flow, i: usize, task: &mut String) -> Result<()> {
    let node = &flow.nodes[i];
    if node.role() == "test"
        && let Some(plan) = proof(flow)?
    {
        for (path, rows) in plan.by_file() {
            if rows.iter().all(|p| owns(node, p)) {
                let action = if rows[0].module.is_some() {
                    "Create a new file with exactly this content"
                } else {
                    "Preserve all existing bytes and append this block on a separate line"
                };
                task.push_str(&format!(
                    "\n{} · {path}: {action}\n{}\n",
                    plan.runner,
                    plan.block(path, &rows)?
                ));
            }
        }
    }
    Ok(())
}
impl Plan {
    fn accepted(&self, file: &str, old: Option<&str>, new: &str) -> bool {
        let groups = self.by_file();
        let Some(rows) = groups.get(file) else {
            return false;
        };
        let Some(first) = rows.first() else {
            return false;
        };
        if old.is_none() != first.module.is_some() {
            return false;
        }
        let orig = old.unwrap_or_default();
        let Some(delta) = new.strip_prefix(orig) else {
            return false;
        };
        let delta = delta.replace("\r\n", "\n");
        if !orig.is_empty() && !orig.ends_with('\n') && !delta.starts_with('\n') {
            return false;
        }
        if self
            .block(file, rows)
            .is_ok_and(|b| delta.trim_start_matches('\n').trim_end() == b)
        {
            return true;
        }
        // Preserve legacy whitespace alternatives only for simple numeric
        // assertions. Whitespace inside JSON strings must never be discarded.
        if self.runner != "node"
            || rows.len() != 1
            || first.module.is_some()
            || !first.value.is_number()
            || !first.args.iter().all(|v| v.is_number())
        {
            return false;
        }
        let compact = |s: &str| {
            s.chars()
                .filter(|c| !c.is_ascii_whitespace())
                .collect::<String>()
        };
        let text = delta.trim().trim_end_matches(';').trim();
        for q in ['\'', '"'] {
            let Some((before, after)) = text.split_once(&format!("{q}{}{q}", first.id)) else {
                continue;
            };
            let expr = compact(&first.assertion);
            return compact(before) == "test("
                && [
                    format!(",()=>{expr})"),
                    format!(",()=>{{{expr}}})"),
                    format!(",()=>{{{expr};}})"),
                ]
                .contains(&compact(after));
        }
        false
    }
}
impl Run {
    pub(super) fn start_proof(
        &mut self,
        root: &Path,
        tool: &str,
        idx: Option<usize>,
    ) -> Result<Activity> {
        let p = proof(&self.record.flow)?.ok_or(INVALID)?;
        if tool != p.runner {
            return Err(format!(
                "RED_GREEN_SELECT_{}",
                p.runner.to_ascii_uppercase()
            ));
        }
        let (ws, base) = match idx {
            Some(j) => (&self.group_work[j], self.dir.join(format!("candidate-{j}"))),
            None => (&self.workspace, self.dir.clone()),
        };
        let (hash, changes) = ws.review_images()?;
        let targets: Vec<String> = p.by_file().keys().map(|s| s.to_string()).collect();
        if !changes.iter().any(|(path, _, _)| !p.tests.contains(path))
            || changes
                .iter()
                .filter(|(path, _, _)| p.tests.contains(path))
                .count()
                != targets.len()
            || targets.iter().any(|test| {
                !changes.iter().any(|(path, old, new)| {
                    path == test
                        && new
                            .as_deref()
                            .is_some_and(|s| p.accepted(path, old.as_deref(), s))
                })
            })
        {
            return Err("ASSERTION_CHANGED".into());
        }
        let initial: Vec<_> = p
            .tests
            .iter()
            .filter(|test| {
                !p.rows
                    .iter()
                    .any(|row| row.test == **test && row.module.is_some())
            })
            .cloned()
            .collect();
        let mut copies = vec![];
        let mut cleanup = Directories(vec![]);
        for step in 0..4 {
            let dir = base.join(format!("verify-{}", nonce()?));
            let copy = match step {
                0 => ws.proof_copy(&dir, &[], &hash)?,
                1 => ws.proof_copy(&dir, &targets, &hash)?,
                _ => ws.test_copy(&dir, false)?,
            };
            cleanup.0.push(dir.clone());
            let suite = self.policy_check(&p.runner, &dir)?;
            if step >= 2 && copy.hash != hash {
                return Err("CHECK_INPUT_CHANGED".into());
            }
            copies.push((dir, copy, suite));
        }
        let helper = root.join(crate::JOB_BIN);
        let reporter = self.reporter(&p.runner, &hash)?;
        let limit = self.record.flow.timeout_sec;
        self.checking = Some(hash);
        self.group_check = idx;
        Ok(Activity::Worker(Job::spawn(move |stop| {
            let _cleanup = cleanup;
            let started = Instant::now();
            let mut report = String::new();
            let mut baseline = BTreeSet::new();
            let mut original = BTreeSet::new();
            let mut base_hash = String::new();
            let claims: BTreeSet<String> = p.rows.iter().map(|row| p.key(row)).collect();
            let labels = p
                .rows
                .iter()
                .map(|row| row.id.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            for (i, (dir, copy, mut suite)) in copies.into_iter().enumerate() {
                copy.verify_inputs()?;
                let left = limit.saturating_sub(started.elapsed().as_secs());
                if left == 0 || stop.load(std::sync::atomic::Ordering::Acquire) {
                    return Err("CHECK_CANCELLED".into());
                }
                // Use the complete, explicit suite for both full phases. Node
                // and unittest discovery can otherwise miss .spec or *_test.
                let files = match i {
                    0 => &initial,
                    2 => &targets,
                    _ => &p.tests,
                };
                suite.tests = files.to_vec();
                let out = jobs::policy_check(&helper, &dir, &p.runner, &suite, left, stop);
                copy.verify_inputs()?;
                let phase = [
                    "BASE_UNVERIFIED",
                    "RED_NOT_REPRODUCED",
                    "GREEN_NOT_PROVEN",
                    "REGRESSION_FAILED",
                ][i];
                let fail = || format!("CHECK_FAILED 1\n{report}{phase}");
                let text = match out {
                    Ok((body, _, _)) if i != 1 => body,
                    Err(msg) if i == 1 && msg.starts_with("CHECK_FAILED 1\n") => {
                        msg["CHECK_FAILED 1\n".len()..].to_string()
                    }
                    Err(msg) if !msg.starts_with("CHECK_FAILED") => return Err(msg),
                    _ => return Err(fail()),
                };
                let names = p.evidence(&text, i == 1).map_err(|_| fail())?;
                if i == 0 {
                    if !claims.is_disjoint(&names) {
                        return Err("TEST_ID_EXISTS".into());
                    }
                    baseline = names.union(&claims).cloned().collect();
                    original = names.clone();
                    base_hash = copy.hash.clone();
                } else if !claims.is_subset(&names)
                    || !names.is_subset(&baseline)
                    || (i != 2 && names != baseline)
                {
                    return Err(fail());
                }
                report.push_str(&format!(
                    "{} passed · {} · {} · {} tests · {}\n",
                    ["base", "red", "green", "regression"][i],
                    p.runner,
                    labels,
                    names.len(),
                    copy.hash
                ));
            }
            if let Some(reporter) = reporter {
                // The regression phase must have exactly the baseline plus
                // each approved red-green test, all individually passing.
                report.push_str(&reporter.submit(&base_hash, original, baseline)?);
            }
            Ok((report, 0, 0))
        })))
    }
}
struct Directories(Vec<PathBuf>);
impl Drop for Directories {
    fn drop(&mut self) {
        for dir in &self.0 {
            let _ = fs::remove_dir_all(dir);
        }
    }
}
