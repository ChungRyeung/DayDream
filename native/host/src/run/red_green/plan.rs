//! Parse only literal equality calls. The assertion never becomes a shell
//! argument. Every case is associated with one exact selected file.
use super::*;
use serde_json::Value;
use std::collections::BTreeMap;

#[derive(Debug)]
pub(super) struct Proof {
    pub test: String,
    pub id: String,
    pub assertion: String,
    pub expected: String,
    pub module: Option<String>,
    pub name: String,
    pub args: Vec<Value>,
    pub value: Value,
}
pub(super) struct Plan {
    pub runner: String,
    pub tests: Vec<String>,
    pub rows: Vec<Proof>,
}
fn valid_path(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 512
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"/._-".contains(&b))
        && !s
            .split('/')
            .any(|p| p.is_empty() || matches!(p, "." | ".."))
}
fn identifier(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}
fn data(v: &Value, depth: usize) -> bool {
    depth < 12
        && match v {
            Value::Array(a) => a.iter().all(|e| data(e, depth + 1)),
            Value::Object(m) => m
                .iter()
                .all(|(k, e)| k != "__proto__" && data(e, depth + 1)),
            Value::Number(n) => n.as_f64().is_some_and(|x| x.abs() <= 9007199254740991.0),
            _ => true,
        }
}
fn family(path: &str) -> Option<&'static str> {
    let file = path.rsplit('/').next()?;
    if file.ends_with(".py") && (file.starts_with("test_") || file.ends_with("_test.py")) {
        return Some("pytest");
    }
    let (stem, ext) = file.rsplit_once('.')?;
    if !(stem.ends_with(".test") || stem.ends_with(".spec"))
        || !matches!(ext, "js" | "mjs" | "cjs" | "ts" | "mts" | "cts")
    {
        return None;
    }
    Some(
        if file.contains(".vitest.") || path.split('/').any(|s| s == "vitest") {
            "vitest"
        } else {
            "node"
        },
    )
}
impl Proof {
    fn parse(file: &str, id: &str, assertion: &str, expected: &str, source: &str) -> Result<Self> {
        let test = file.replace('\\', "/");
        if !valid_path(&test)
            || id.is_empty()
            || id.len() > 300
            || id.trim() != id
            || id
                .chars()
                .any(|c| !c.is_alphanumeric() && !" _.-".contains(c))
            || assertion.len() > 1024
            || expected.len() > 256
            || assertion.chars().any(char::is_control)
            || assertion.contains(';')
            || expected.chars().any(char::is_control)
        {
            return Err(INVALID.into());
        }
        let expr = [
            "assert.equal(",
            "assert.strictEqual(",
            "assert.deepStrictEqual(",
        ]
        .into_iter()
        .find_map(|p| assertion.strip_prefix(p))
        .and_then(|s| s.strip_suffix(')'))
        .ok_or(INVALID)?;
        let (name, rest) = expr.trim().split_once('(').ok_or(INVALID)?;
        let (raw, value) = rest.split_once(')').ok_or(INVALID)?;
        if !identifier(name)
            || raw.contains('(')
            || value.trim().strip_prefix(',').map(str::trim) != Some(expected)
        {
            return Err(INVALID.into());
        }
        let args: Vec<Value> = serde_json::from_str(&format!("[{raw}]")).map_err(|_| INVALID)?;
        let value: Value = serde_json::from_str(expected).map_err(|_| INVALID)?;
        if !args.iter().all(|v| data(v, 0))
            || !data(&value, 0)
            || ((value.is_array() || value.is_object())
                && !assertion.starts_with("assert.deepStrictEqual("))
        {
            return Err(INVALID.into());
        }
        let module = (!source.is_empty()).then(|| source.replace('\\', "/"));
        if let Some(src) = &module
            && (!valid_path(src)
                || family(src).is_some()
                || matches!(name, "test" | "assert" | "expect" | "unittest"))
        {
            return Err(INVALID.into());
        }
        Ok(Self {
            test,
            id: id.into(),
            assertion: assertion.into(),
            expected: expected.into(),
            module,
            name: name.into(),
            args,
            value,
        })
    }
}
fn paths(config: &Value, key: &str) -> Result<Vec<String>> {
    let Some(v) = config.get(key) else {
        return Ok(vec![]);
    };
    v.as_array()
        .ok_or(INVALID)?
        .iter()
        .map(|v| Ok(v.as_str().ok_or(INVALID)?.replace('\\', "/")))
        .collect()
}
pub(super) fn proof(flow: &Flow) -> Result<Option<Plan>> {
    let check = flow.nodes.iter().find(|n| n.kind == "Check");
    let ws = flow.nodes.iter().find(|n| n.kind == "Workspace");
    let create = match ws {
        Some(n) => paths(&n.config, "create")?,
        None => vec![],
    };
    let Some(check) = check else {
        return if create.is_empty() {
            Ok(None)
        } else {
            Err(UNSUPPORTED.into())
        };
    };
    let c = &check.config;
    let fields = [
        "testId",
        "assertion",
        "expected",
        "proofRows",
        "proofRunner",
        "testModule",
    ];
    if c.get("redGreen").is_some_and(|v| !v.is_boolean())
        || c.get("newTest").is_some_and(|v| !v.is_boolean())
        || fields
            .iter()
            .any(|k| c.get(*k).is_some_and(|v| !v.is_string()))
    {
        return Err(INVALID.into());
    }
    if c["redGreen"] != true {
        return if create.is_empty()
            && !fields.iter().any(|k| c.get(*k).is_some())
            && c.get("newTest").is_none()
        {
            Ok(None)
        } else {
            Err(INVALID.into())
        };
    }
    let ws = &ws.ok_or(INVALID)?.config;
    let tests = paths(ws, "tests")?;
    let files = paths(ws, "files")?;
    if c["requireTest"] != true
        || !matches!(check.field("mode"), "" | "integrate" | "compete")
        || tests.is_empty()
        || tests.len() + create.len() > 8
        || tests
            .iter()
            .chain(&create)
            .any(|p| !valid_path(p) || files.contains(p))
        || tests.iter().chain(&create).collect::<BTreeSet<_>>().len() != tests.len() + create.len()
        || ["code", "test"].iter().any(|role| {
            !flow
                .sources(&check.id, "patches")
                .iter()
                .any(|(i, _)| flow.nodes[*i].role() == *role)
        })
    {
        return Err(UNSUPPORTED.into());
    }
    let raw = check.field("proofRows").trim();
    let mut rows = Vec::new();
    if raw.is_empty() {
        let path = if create.len() == 1 {
            &create[0]
        } else if tests.len() == 1 && create.is_empty() {
            &tests[0]
        } else {
            return Err("PROOF_TEST_PATH_REQUIRED".into());
        };
        rows.push(Proof::parse(
            path,
            check.field("testId"),
            check.field("assertion"),
            check.field("expected"),
            check.field("testModule"),
        )?);
    } else {
        if raw.len() > 16384 {
            return Err(INVALID.into());
        }
        for line in raw.lines().map(str::trim).filter(|s| !s.is_empty()) {
            let fields: Vec<_> = line.split('|').map(str::trim).collect();
            if !(4..=5).contains(&fields.len()) || rows.len() >= 32 {
                return Err(INVALID.into());
            }
            rows.push(Proof::parse(
                fields[0],
                fields[1],
                fields[2],
                fields[3],
                fields.get(4).copied().unwrap_or(""),
            )?);
        }
    }
    let runner = match check.field("proofRunner") {
        "" => family(&tests[0]).ok_or(UNSUPPORTED)?,
        r => r,
    };
    let mut ids = BTreeSet::new();
    if !matches!(runner, "python" | "pytest" | "node" | "vitest")
        || tests.iter().chain(&create).any(|path| {
            !matches!(
                (runner, family(path)),
                ("python" | "pytest", Some("pytest"))
                    | ("node", Some("node"))
                    | ("vitest", Some("node" | "vitest"))
            )
        })
        || create
            .iter()
            .any(|path| !rows.iter().any(|p| p.test == *path))
        || c["newTest"] == true && create.is_empty()
    {
        return Err(UNSUPPORTED.into());
    }
    for p in &rows {
        if !(tests.contains(&p.test) || create.contains(&p.test))
            || !ids.insert(&p.id)
            || create.contains(&p.test) != p.module.is_some()
            || p.module.as_ref().is_some_and(|m| !files.contains(m))
            || matches!(runner, "python" | "pytest")
                && !(p.id.starts_with("test_") && p.id.len() > 5 && identifier(&p.id))
        {
            return Err(INVALID.into());
        }
    }
    let plan = Plan {
        runner: runner.into(),
        tests: tests.into_iter().chain(create).collect(),
        rows,
    };
    for (file, claims) in plan.by_file() {
        plan.block(file, &claims)?;
    }
    Ok(Some(plan))
}
impl Plan {
    pub fn by_file(&self) -> BTreeMap<&str, Vec<&Proof>> {
        let mut groups = BTreeMap::<_, Vec<_>>::new();
        for p in &self.rows {
            groups.entry(p.test.as_str()).or_default().push(p)
        }
        groups
    }
    pub fn py(&self) -> bool {
        matches!(self.runner.as_str(), "python" | "pytest")
    }
    pub fn block(&self, path: &str, items: &[&Proof]) -> Result<String> {
        let mut headers = vec![];
        let mut syms = BTreeMap::new();
        let mut body = vec![];
        let common = path.ends_with(".cjs") || path.ends_with(".cts");
        if self.runner == "python" {
            headers.push("import unittest".to_string());
            body.push("class DayDreamProof(unittest.TestCase):".to_string());
        }
        for p in items {
            if let Some(source) = &p.module {
                if syms.insert(&p.name, source).is_some_and(|s| s != source)
                    || items.iter().any(|q| q.id == p.name)
                {
                    return Err(INVALID.into());
                }
                let header = if self.py() {
                    let m = source.strip_suffix(".py").ok_or(INVALID)?;
                    if !m.split('/').all(identifier) {
                        return Err(INVALID.into());
                    }
                    format!("from {} import {}", m.replace('/', "."), p.name)
                } else {
                    if !matches!(
                        source.rsplit_once('.').map(|s| s.1),
                        Some("js" | "mjs" | "cjs" | "ts" | "mts" | "cts")
                    ) {
                        return Err(INVALID.into());
                    }
                    if self.runner == "node" && headers.is_empty() {
                        headers.push(if common {"const test = require('node:test')\nconst assert = require('node:assert/strict')"}else{"import test from 'node:test'\nimport assert from 'node:assert/strict'"}.into())
                    }
                    let mut folder: Vec<_> = path.split('/').collect();
                    folder.pop();
                    let parts: Vec<_> = source.split('/').collect();
                    let same = folder
                        .iter()
                        .zip(parts.iter())
                        .take_while(|(a, b)| a == b)
                        .count();
                    let up = if folder.len() == same {
                        "./".into()
                    } else {
                        "../".repeat(folder.len() - same)
                    };
                    let rel = format!("{}{}", up, parts[same..].join("/"));
                    if common {
                        format!("const {{ {} }} = require(\"{rel}\")", p.name)
                    } else {
                        format!("import {{ {} }} from \"{rel}\"", p.name)
                    }
                };
                if !headers.contains(&header) {
                    headers.push(header)
                }
            }
            let args = p
                .args
                .iter()
                .map(|v| literal(v, self.py()))
                .collect::<Vec<_>>()
                .join(", ");
            let call = format!("{}({args})", p.name);
            let expected = literal(&p.value, self.py());
            let id = &p.id;
            let op = if p.assertion.starts_with("assert.deepStrictEqual(") {
                "toStrictEqual"
            } else {
                "toBe"
            };
            body.push(match self.runner.as_str(){
                "python"=>format!("    def {id}(self):\n        self.assertEqual({call}, {expected}, \"DAYDREAM_EQUALITY_FAILED\")"),
                "pytest"=>format!("def {id}():\n    assert {call} == {expected}, \"DAYDREAM_EQUALITY_FAILED\""),
                "vitest"=>format!("test(\"{id}\", () => expect({call}, \"DAYDREAM_EQUALITY_FAILED\").{op}({expected}))"),
                _=>format!("test(\"{id}\", () => {})",p.assertion)
            });
        }
        let mut out = if headers.is_empty() {
            String::new()
        } else {
            format!("{}\n\n", headers.join("\n"))
        };
        out.push_str(&body.join("\n\n"));
        Ok(out)
    }
}
fn literal(v: &Value, py: bool) -> String {
    match v {
        Value::Array(a) => format!(
            "[{}]",
            a.iter()
                .map(|v| literal(v, py))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Object(o) => format!(
            "{{{}}}",
            o.iter()
                .map(|(k, v)| format!("{}: {}", serde_json::json!(k), literal(v, py)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
        Value::Null if py => "None".into(),
        Value::Bool(b) if py => {
            if *b {
                "True".into()
            } else {
                "False".into()
            }
        }
        _ => v.to_string(),
    }
}
