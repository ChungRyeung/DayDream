//! Test classification and check scope. Wire indexes are stable within a
//! request. No actual file path, source content or working directory is needed.
use super::*;
fn runner(file: &V) -> Option<&'static str> {
    let ext = txt(file, "ext")?;
    if ext == "py" && (yes(file, "prefix") || yes(file, "suffix")) {
        return Some("pytest");
    }
    if matches!(
        ext.to_ascii_lowercase().as_str(),
        "js" | "ts" | "mjs" | "mts" | "cjs" | "cts"
    ) && matches!(txt(file, "tag")?, "test" | "spec")
    {
        return Some(if yes(file, "vitest") {
            "vitest"
        } else {
            "node"
        });
    }
    None
}
pub(super) fn inspect(v: &V, required: bool, issues: &mut Vec<String>) -> Option<V> {
    let Some(work) = v.get("workspace") else {
        return Some(V::Null);
    };
    let id = txt(work, "id")?;
    let data = rows(work, "paths")?;
    let mut code = vec![];
    let mut tests = vec![];
    let mut existing = 0;
    let mut keys = BTreeSet::new();
    let mut invalid_code = false;
    let mut runners = BTreeSet::new();
    for (i, p) in data.iter().enumerate() {
        keys.insert(p.get("key")?.num()?);
        let kind = runner(p);
        let test = match txt(p, "field")? {
            "file" | "move" => false,
            "test" => {
                existing += 1;
                true
            }
            "create" => kind.is_some(),
            _ => return None,
        };
        if test {
            tests.push(V::from(i));
            runners.insert(kind);
        } else {
            code.push(V::from(i));
            invalid_code |= kind.is_some();
        }
    }
    let mut add = |err: &str, field: &str| issues.push(format!("{err}:{id}:{field}"));
    if tests.len() > 8 {
        add("TEST_LIMIT", "tests")
    }
    if required && existing == 0 {
        add("TEST_REQUIRED", "tests")
    }
    if data.len() > 32 || data.len() != keys.len() {
        add("DUPLICATE_OR_EXCESS_PATH", "files")
    }
    if invalid_code {
        add("TEST_ROLE_REQUIRED", "files")
    }
    if runners.contains(&None) {
        add("NODE_TEST_REQUIRED", "tests")
    }
    if runners.len() > 1 {
        add("MIXED_TEST_RUNNERS", "tests")
    }
    Some(V::object([
        ("code", V::Arr(code)),
        ("tests", V::Arr(tests)),
        (
            "runners",
            names(runners.into_iter().map(|k| k.unwrap_or(""))),
        ),
    ]))
}
