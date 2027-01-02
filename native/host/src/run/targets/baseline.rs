//! Check both isolated copies. Empty cause = passed; failures require a
//! runner-specific assertion and the same normalized diagnostic in BOTH
//! reports. Crashes, skipped cases and incomplete coverage never qualify.
use super::*;
use serde_json::Value;
use std::collections::BTreeMap;
pub(super) type Cases = BTreeMap<String, String>;
pub(super) fn passing(names: BTreeSet<String>) -> Cases {
    names.into_iter().map(|n| (n, String::new())).collect()
}
pub(super) fn compare(tool: &str, targets: &[String], before: &Cases, after: &Cases) -> Result<()> {
    if before.is_empty() || after.is_empty() {
        return Err(BAD.into());
    }
    if before.keys().any(|id| !after.contains_key(id)) {
        return Err("MISSING_TEST".into());
    }
    let passed = web_ids(
        tool,
        after
            .iter()
            .filter(|(_, cause)| cause.is_empty())
            .map(|(k, _)| k.clone())
            .collect(),
        targets,
    )?;
    if targets.iter().any(|id| !passed.contains(id)) {
        return Err("TARGET_NOT_PASSED".into());
    }
    if after.iter().any(|(id, cause)| {
        !cause.is_empty() && (cause.len() != 64 || before.get(id) != Some(cause))
    }) {
        return Err("REGRESSION".into());
    }
    Ok(())
}
fn failure(rows: &mut Cases, id: &str, reason: &str) -> Result<()> {
    let cause = dd_owner::ntfs::digest(reason.as_bytes()).map_err(|_| BAD)?;
    if id.is_empty() || reason.trim().is_empty() || rows.insert(id.into(), cause).is_some() {
        return Err(BAD.into());
    }
    Ok(())
}
fn node(log: &str, failed: &mut Cases) -> Result<String> {
    let mut clean = String::new();
    let mut lines = log.lines().peekable();
    while let Some(line) = lines.next() {
        if let Some(content) = line.strip_prefix("not ok ") {
            let (_, id) = content.split_once(" - ").ok_or(BAD)?;
            let mut evidence = Vec::new();
            while let Some(v) = lines.next_if(|s| s.starts_with("  ")) {
                let v = v.trim();
                if v.starts_with("duration_ms:") || v.starts_with("at ") {
                    continue;
                }
                evidence.push(v);
            }
            if !evidence
                .iter()
                .any(|s| matches!(*s, "code: 'ERR_ASSERTION'" | "code: ERR_ASSERTION"))
                || !evidence.iter().any(|s| s.starts_with("operator: "))
                || !evidence.iter().any(|s| s.starts_with("expected:"))
                || !evidence.iter().any(|s| s.starts_with("actual:"))
            {
                return Err(BAD.into());
            }
            failure(failed, id, &evidence.join("\n"))?;
            clean.push_str(&format!("ok {content}\n"));
        } else {
            clean.push_str(line);
            clean.push('\n');
        }
    }
    Ok(clean)
}
fn pytest(log: &str, failed: &mut Cases) -> Result<String> {
    let mut clean = String::new();
    let mut missing = BTreeSet::new();
    let mut summaries = BTreeMap::new();
    for line in log.lines() {
        if let Some(detail) = line.strip_prefix("FAILED ") {
            let (id, reason) = detail.split_once(" - ").ok_or(BAD)?;
            if !(reason.starts_with("assert ") || reason.starts_with("AssertionError"))
                || reason.ends_with("...")
                || summaries.insert(id.replace('\\', "/"), reason).is_some()
            {
                return Err(BAD.into());
            }
        }
        if let Some(id) = line.trim_end().strip_suffix(" FAILED")
            && id.contains("::")
            && !line.starts_with("FAILED ")
        {
            missing.insert(id.trim_end().replace('\\', "/"));
            clean.push_str(&format!("{id} PASSED\n"));
        } else {
            clean.push_str(line);
            clean.push('\n');
        }
    }
    if summaries.len() != missing.len() {
        return Err(BAD.into());
    }
    for id in missing {
        failure(failed, &id, summaries.get(&id).ok_or(BAD)?)?;
    }
    Ok(clean)
}
fn unittest(log: &str, failed: &mut Cases) -> Result<String> {
    let mut clean = String::new();
    let mut missing = BTreeSet::new();
    let mut current = None;
    let mut summary = false;
    for line in log.lines() {
        if let Some(s) = line.strip_suffix(") ... FAIL") {
            let (_, id) = s.split_once(" (").ok_or(BAD)?;
            missing.insert(id);
            clean.push_str(&format!("{s}) ... ok\n"));
            continue;
        }
        if let Some(s) = line.strip_prefix("FAIL: ") {
            let (_, name) = s
                .strip_suffix(')')
                .and_then(|v| v.split_once(" ("))
                .ok_or(BAD)?;
            if current.replace(name).is_some() {
                return Err(BAD.into());
            }
        }
        if let Some(reason) = line.strip_prefix("AssertionError: ") {
            let id = current.take().ok_or(BAD)?;
            if !missing.remove(id) {
                return Err(BAD.into());
            }
            failure(failed, id, reason)?;
            continue;
        }
        if line == format!("FAILED (failures={})", failed.len()) {
            summary = true;
            clean.push_str("OK\n");
        } else {
            clean.push_str(line);
            clean.push('\n');
        }
    }
    if !summary || current.is_some() || !missing.is_empty() {
        return Err(BAD.into());
    }
    Ok(clean)
}
fn vitest(log: &str, failed: &mut Cases) -> Result<String> {
    let mut root: Value = serde_json::from_str(log).map_err(|_| BAD)?;
    for suite in root["testResults"].as_array_mut().ok_or(BAD)? {
        let path = suite["name"].as_str().ok_or(BAD)?.replace('\\', "/");
        let src = path.strip_prefix("WORK/").unwrap_or(&path);
        suite["name"] = json!(src);
        for row in suite["assertionResults"].as_array_mut().ok_or(BAD)? {
            if row["status"] != "failed" {
                continue;
            }
            let name = row["fullName"].as_str().ok_or(BAD)?.trim();
            let msg = row["failureMessages"]
                .as_array()
                .filter(|v| v.len() == 1)
                .and_then(|v| v[0].as_str())
                .ok_or(BAD)?;
            if !msg.contains("AssertionError") {
                return Err(BAD.into());
            }
            failure(failed, &format!("{src}::{name}"), msg)?;
            row["status"] = json!("passed")
        }
    }
    if root["numFailedTests"] != failed.len()
        || root["numPassedTests"]
            .as_u64()
            .and_then(|n| n.checked_add(failed.len() as u64))
            != root["numTotalTests"].as_u64()
    {
        return Err(BAD.into());
    }
    root["numFailedTests"] = json!(0);
    root["numPassedTests"] = root["numTotalTests"].clone();
    Ok(root.to_string())
}
pub(crate) fn inspect(
    tool: &str,
    tests: &[String],
    directory: &Path,
    out: jobs::Output,
) -> Result<(Cases, String)> {
    let error = match out {
        Ok((text, _, _)) => {
            return Ok((
                passing(super::super::red_green::passed(tool, tests, &text)?),
                text,
            ));
        }
        Err(error) => error,
    };
    let Some(log) = error.strip_prefix("CHECK_FAILED 1\n") else {
        return Err(error);
    };
    let path = directory.to_str().ok_or(BAD)?;
    let body = log
        .replace(&path.replace('\\', "\\\\"), "WORK")
        .replace(path, "WORK")
        .replace(&path.replace('\\', "/"), "WORK");
    let mut failures = Cases::new();
    // Validate the same runner-specific counts, names and suite coverage as
    // the success path. Keep the actual verdicts in the separate cause map.
    let coverage = match tool {
        "node" => node(&body, &mut failures)?,
        "pytest" => pytest(&body, &mut failures)?,
        "python" => unittest(&body, &mut failures)?,
        "vitest" => vitest(&body, &mut failures)?,
        _ => return Err(error),
    };
    if failures.is_empty() {
        return Err(BAD.into());
    }
    let mut cases = passing(super::super::red_green::passed(tool, tests, &coverage)?);
    for (id, cause) in failures {
        *cases.get_mut(&id).ok_or(BAD)? = cause;
    }
    Ok((cases, log.into()))
}
