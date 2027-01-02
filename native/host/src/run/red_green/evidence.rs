//! Runner-specific evidence. A non-zero exit alone is never a proof.
//! Reject unreported, skipped, duplicate and unrelated failing cases.
use super::*;
use serde_json::Value;
type Names = BTreeSet<String>;
const BAD: &str = "CHECK_EVIDENCE";
impl Plan {
    pub fn key(&self, p: &Proof) -> String {
        match self.runner.as_str() {
            "python" => format!(
                "{}.DayDreamProof.{}",
                p.test.trim_end_matches(".py").replace('/', "."),
                p.id
            ),
            "pytest" | "vitest" => format!("{}::{}", p.test, p.id),
            _ => p.id.clone(),
        }
    }
    pub fn evidence(&self, text: &str, red: bool) -> Result<Names> {
        let (names, failed) = match self.runner.as_str() {
            "python" => unittest(text)?,
            "pytest" => pytest(text)?,
            "vitest" => vitest(text)?,
            _ => self.tap(text)?,
        };
        let expected = if red {
            self.rows.iter().map(|p| self.key(p)).collect()
        } else {
            Names::new()
        };
        if names.is_empty() || failed != expected {
            return Err(BAD.into());
        }
        Ok(names)
    }
    fn tap(&self, tap: &str) -> Result<(Names, Names)> {
        let mut names = Names::new();
        let mut failures = Names::new();
        let mut lines = tap.lines().peekable();
        if lines.next() != Some("TAP version 13") {
            return Err(BAD.into());
        }
        let mut count = None;
        while let Some(line) = lines.next() {
            if let Some(n) = line.strip_prefix("1..") {
                if count.is_some() {
                    return Err(BAD.into());
                }
                count = Some(n.parse::<usize>().map_err(|_| BAD)?);
                continue;
            }
            if line.starts_with('#') || line.starts_with("  ") || line.is_empty() {
                continue;
            }
            let failed = line.starts_with("not ok ");
            let (num, name) = line
                .strip_prefix("ok ")
                .or_else(|| line.strip_prefix("not ok "))
                .and_then(|s| s.split_once(" - "))
                .ok_or(BAD)?;
            if count.is_some()
                || num.parse::<usize>().ok() != Some(names.len() + 1)
                || name.contains('#')
                || !names.insert(name.into())
            {
                return Err(BAD.into());
            }
            if failed {
                let p = self.rows.iter().find(|p| p.id == name).ok_or(BAD)?;
                let mut attrs = vec![];
                while let Some(s) = lines.next_if(|s| s.starts_with("  ")) {
                    if !s.starts_with("   ") {
                        attrs.push(s.trim())
                    }
                }
                let op = attrs
                    .iter()
                    .find_map(|s| s.strip_prefix("operator: "))
                    .unwrap_or_default()
                    .trim_matches('\'');
                let valid = if p.assertion.starts_with("assert.deepStrictEqual(") {
                    op == "deepStrictEqual"
                } else {
                    matches!(op, "strictEqual" | "==")
                };
                let scalar_ok = if p.value.is_number() || p.value.is_boolean() {
                    attrs.contains(&format!("expected: {}", p.expected).as_str())
                } else {
                    // Object/string TAP serialization varies by Node version. The
                    // exact assertion and expected literal were bound in source.
                    attrs.iter().any(|s| s.starts_with("expected:")) || p.value.is_null()
                };
                if !valid
                    || !scalar_ok
                    || !attrs
                        .iter()
                        .any(|s| matches!(*s, "code: 'ERR_ASSERTION'" | "code: ERR_ASSERTION"))
                {
                    return Err(BAD.into());
                }
                failures.insert(name.into());
            }
        }
        if count != Some(names.len()) {
            return Err(BAD.into());
        }
        Ok((names, failures))
    }
}
fn unittest(text: &str) -> Result<(Names, Names)> {
    let mut names = Names::new();
    let mut failures = Names::new();
    let mut markers = 0;
    let mut count = None;
    for s in text.lines() {
        if let Some((prefix, status)) = s.rsplit_once(") ... ") {
            let (id, full) = prefix.split_once(" (").ok_or(BAD)?;
            if !full.ends_with(&format!(".{id}")) || !names.insert(full.into()) {
                return Err(BAD.into());
            }
            match status {
                "ok" => (),
                "FAIL" => {
                    failures.insert(full.into());
                }
                _ => return Err(BAD.into()),
            }
        }
        if s.starts_with("AssertionError: ") && s.ends_with(" : DAYDREAM_EQUALITY_FAILED") {
            markers += 1
        }
        if let Some(t) = s.strip_prefix("Ran ") {
            count = t.split(' ').next().and_then(|n| n.parse::<usize>().ok())
        }
    }
    if markers != failures.len()
        || count != Some(names.len())
        || !(if failures.is_empty() {
            text.lines().any(|s| s == "OK")
        } else {
            text.lines()
                .any(|s| s == format!("FAILED (failures={})", failures.len()))
        })
    {
        return Err(BAD.into());
    }
    Ok((names, failures))
}
fn pytest(text: &str) -> Result<(Names, Names)> {
    let mut names = Names::new();
    let mut failures = Names::new();
    let mut markers = 0;
    let mut count = None;
    for s in text.lines() {
        if s.starts_with("E ") && s[1..].trim() == "AssertionError: DAYDREAM_EQUALITY_FAILED" {
            markers += 1;
        }
        if s.starts_with("collected ") || s.starts_with("collecting ... collected ") {
            count = s
                .split_once("collected ")
                .and_then(|(_, v)| v.split(' ').next())
                .and_then(|n| n.parse::<usize>().ok())
        }
        if s.starts_with("FAILED ") || s.starts_with("PASSED ") {
            continue;
        }
        let Some((path, status)) = s.trim_end().rsplit_once(' ') else {
            continue;
        };
        if !path.contains("::")
            || !matches!(
                status,
                "PASSED" | "FAILED" | "ERROR" | "SKIPPED" | "XFAIL" | "XPASS"
            )
        {
            continue;
        }
        let name = path.trim_end().replace('\\', "/");
        if !names.insert(name.clone()) {
            return Err(BAD.into());
        }
        match status {
            "PASSED" => (),
            "FAILED" => {
                failures.insert(name);
            }
            _ => return Err(BAD.into()),
        }
    }
    if markers != failures.len() || count != Some(names.len()) {
        return Err(BAD.into());
    }
    Ok((names, failures))
}
fn vitest(text: &str) -> Result<(Names, Names)> {
    let data: Value = serde_json::from_str(text).map_err(|_| BAD)?;
    let mut names = Names::new();
    let mut failures = Names::new();
    for suite in data["testResults"].as_array().ok_or(BAD)? {
        let source = suite["name"].as_str().ok_or(BAD)?.replace('\\', "/");
        let source = source.strip_prefix("/suite/").unwrap_or(&source).to_owned();
        // Resolve the generated verify-<nonce> prefix, keeping the entire
        // selected relative path for cross-file case identity.
        let file = source
            .split('/')
            .enumerate()
            .find_map(|(i, part)| {
                part.strip_prefix("verify-")
                    .filter(|p| p.len() == 32 && p.bytes().all(|b| b.is_ascii_hexdigit()))
                    .map(|_| source.split('/').skip(i + 1).collect::<Vec<_>>().join("/"))
            })
            .unwrap_or(source);
        for row in suite["assertionResults"].as_array().ok_or(BAD)? {
            let name = format!("{}::{}", file, row["fullName"].as_str().ok_or(BAD)?.trim());
            if !names.insert(name.clone()) {
                return Err(BAD.into());
            }
            match row["status"].as_str() {
                Some("passed") => (),
                Some("failed")
                    if row["failureMessages"].as_array().is_some_and(|a| {
                        a.iter().any(|s| {
                            s.as_str().is_some_and(|m| {
                                m.contains("DAYDREAM_EQUALITY_FAILED")
                                    && m.contains("AssertionError")
                            })
                        })
                    }) =>
                {
                    failures.insert(name);
                }
                _ => return Err(BAD.into()),
            }
        }
    }
    if data["numTotalTests"] != names.len()
        || data["numFailedTests"] != failures.len()
        || data["numPassedTests"] != names.len() - failures.len()
    {
        return Err(BAD.into());
    }
    Ok((names, failures))
}
