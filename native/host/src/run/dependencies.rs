//! Resolve only names present in the captured workspace. Never evaluate
//! imports, open a package manifest outside it, or consult a registry.
use super::*;
use std::collections::{BTreeMap as Map, BTreeSet as Set};
type Tree = Vec<(String, Option<String>)>;
type Edges = Map<String, Set<String>>;
fn normal(s: &str) -> String {
    let mut parts = Vec::new();
    for part in s.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                if parts.pop().is_none() {
                    return String::new();
                }
            }
            _ => parts.push(part),
        }
    }
    parts.join("/").to_lowercase()
}
fn imports(paths: &Tree, known: &Map<String, String>) -> Edges {
    let mut graph = Edges::new();
    for (path, body) in paths {
        let Some(text) = body else { continue };
        let folder = path.rsplit_once('/').map_or("", |p| p.0);
        let targets = graph.entry(path.clone()).or_default();
        let mut add = |stem: &str, exts: &[&str]| {
            let stem = normal(stem);
            for ext in exts {
                if let Some(target) = known.get(&format!("{stem}{ext}"))
                    && target != path
                {
                    targets.insert(target.clone());
                }
            }
        };
        if path.ends_with(".py") || path.ends_with(".pyi") {
            for line in text.lines() {
                let src = line.trim().split(['#', ';']).next().unwrap_or_default();
                let (package, names) = if let Some(names) = src.strip_prefix("import ") {
                    ("", names)
                } else if let Some((package, names)) = src
                    .strip_prefix("from ")
                    .and_then(|s| s.split_once(" import "))
                {
                    (package.trim(), names)
                } else {
                    continue;
                };
                let levels = package.bytes().take_while(|&b| b == b'.').count();
                if levels > 64 {
                    continue;
                }
                let location = if levels > 0 {
                    format!("{folder}/{}", "../".repeat(levels - 1))
                } else {
                    String::new()
                };
                let prefix = format!("{location}{}", package[levels..].replace('.', "/"));
                let suffixes = [".py", ".pyi", "/__init__.py", "/__init__.pyi"];
                if !package.is_empty() {
                    add(&prefix, &suffixes);
                }
                for name in names
                    .split(',')
                    .filter_map(|s| s.trim_matches(['(', ')', ' ']).split_whitespace().next())
                {
                    add(&format!("{prefix}/{}", name.replace('.', "/")), &suffixes)
                }
            }
        } else {
            for quote in ['\'', '"', '\x60'] {
                for raw in text
                    .split(quote)
                    .skip(1)
                    .filter(|s| s.len() < 768 && s.starts_with(".") && !s.contains(['\n', '\r']))
                {
                    let path = format!(
                        "{folder}/{}",
                        raw.split(['?', '#']).next().unwrap_or_default()
                    );
                    for ext in [
                        "", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".mts", ".cts", ".json",
                        ".css", ".scss", ".vue", ".svelte",
                    ] {
                        add(&path, &[ext]);
                        add(&format!("{path}/index"), &[ext]);
                    }
                    if let Some((stem, "js" | "jsx" | "mjs" | "cjs")) = path.rsplit_once('.') {
                        add(stem, &[".ts", ".tsx", ".mts", ".cts"])
                    }
                }
            }
            if path.ends_with(".rs") {
                for module in text
                    .lines()
                    .filter_map(|l| l.trim().trim_start_matches("pub ").strip_prefix("mod "))
                    .filter_map(|s| s.split_once(';').map(|p| p.0.trim()))
                {
                    add(&format!("{folder}/{module}"), &[".rs", "/mod.rs"])
                }
            }
        }
    }
    graph
}
fn required(
    before: &Tree,
    after: &Tree,
    chosen: &[String],
    tests: &[String],
    moves: &[(String, String)],
) -> Result<Map<String, String>> {
    let old: Map<_, _> = before.iter().cloned().collect();
    let new: Map<_, _> = after.iter().cloned().collect();
    let changed = old
        .keys()
        .chain(new.keys())
        .filter(|p| old.get(*p) != new.get(*p))
        .cloned()
        .collect::<Set<_>>();
    let known = old
        .keys()
        .chain(new.keys())
        .map(|p| (normal(p), p.clone()))
        .collect();
    let now = imports(after, &known);
    let mut back = Edges::new();
    for (module, deps) in imports(before, &known) {
        for target in deps {
            back.entry(target).or_default().insert(module.clone());
        }
    }
    let mut out = Map::new();
    for p in chosen {
        if !changed.contains(p) || out.insert(p.clone(), "직접 선택".into()).is_some() {
            return Err("INVALID_SELECTION".into());
        }
    }
    for p in &changed {
        let leaf = p.rsplit('/').next().unwrap_or_default();
        if tests.contains(p)
            || matches!(
                leaf,
                "Cargo.toml"
                    | "Cargo.lock"
                    | "package.json"
                    | "package-lock.json"
                    | "pyproject.toml"
                    | "requirements.txt"
                    | "tsconfig.json"
                    | "pytest.ini"
                    | "pnpm-lock.yaml"
                    | "yarn.lock"
                    | "conftest.py"
            )
            || leaf.contains(".test.")
            || leaf.starts_with("test_")
            || leaf.ends_with("_test.py")
        {
            out.insert(p.clone(), "필수 검사·실행 설정".into());
        }
    }
    let mut queue = out.keys().cloned().collect::<Vec<_>>();
    let mut seen = Set::new();
    while let Some(p) = queue.pop() {
        if !seen.insert(p.clone()) {
            continue;
        }
        for (a, b) in moves {
            if let Some(dest) = if a == &p {
                Some(b)
            } else if b == &p {
                Some(a)
            } else {
                None
            } && changed.contains(dest)
                && !out.contains_key(dest)
            {
                out.insert(dest.clone(), format!("{p} · 이동 묶음"));
                queue.push(dest.clone());
            }
        }
        let mut scan = vec![p.clone()];
        let mut visited = Set::new();
        let removed = !now.contains_key(&p);
        let graph = if removed { &back } else { &now };
        while let Some(k) = scan.pop() {
            if !visited.insert(k.clone()) {
                continue;
            }
            for dest in graph.get(&k).into_iter().flatten() {
                if changed.contains(dest) {
                    if !out.contains_key(dest) {
                        out.insert(
                            dest.clone(),
                            format!(
                                "{k} → {dest} · {}",
                                if removed {
                                    "이전 경로 참조"
                                } else {
                                    "연결된 모듈"
                                }
                            ),
                        );
                        queue.push(dest.clone());
                    }
                } else {
                    scan.push(dest.clone());
                }
            }
        }
    }
    Ok(out)
}
impl Run {
    pub(crate) fn dependencies(
        &self,
        group: Option<usize>,
        paths: &[String],
    ) -> Result<Map<String, String>> {
        let ws = group.map_or(&self.workspace, |i| &self.group_work[i]);
        let moves = self
            .record
            .moves
            .iter()
            .filter(|(owner, _, _)| {
                self.record.group_for(*owner) == group.or_else(|| self.record.selected())
            })
            .map(|(_, a, b)| (a.clone(), b.clone()))
            .collect::<Vec<_>>();
        required(
            &ws.baseline_images()?,
            &ws.selected_images()?,
            paths,
            &targets::tests(&self.record.flow)?,
            &moves,
        )
    }
    pub(crate) fn selection_summary(
        &self,
        group: Option<usize>,
        paths: &[String],
    ) -> Result<String> {
        let requirements = self.dependencies(group, paths)?;
        let ws = group.map_or(&self.workspace, |i| &self.group_work[i]);
        Ok(serde_json::json!({"required":requirements,"hash":ws.preview()?.0,"files":ws.review_images()?.1.into_iter().map(|p|p.0).collect::<Vec<_>>()}).to_string())
    }
}
#[test]
fn imports_across_unchanged_files_and_removed_modules() {
    let make = |text: &str, leaf: &str| {
        vec![
            (
                "src/app.ts".into(),
                Some(format!("import './index.js'\n{text}")),
            ),
            ("src/index.ts".into(), Some("export * from './dep'".into())),
            ("src/dep.ts".into(), Some(leaf.into())),
            ("other.ts".into(), Some(text.into())),
            (
                "test_a.py".into(),
                Some(format!("from pkg import thing\n{text}")),
            ),
            ("pkg/thing.py".into(), Some(leaf.into())),
        ]
    };
    let old = make("a", "1");
    let new = make("b", "2");
    let req = required(&old, &new, &["src/app.ts".into()], &[], &[]).unwrap();
    assert!(req.contains_key("src/dep.ts") && req.contains_key("pkg/thing.py"));
    assert!(!req.contains_key("other.ts"));
    let mut removed = new.clone();
    removed[1].1 = None;
    assert!(
        required(&old, &removed, &["src/index.ts".into()], &[], &[])
            .unwrap()
            .contains_key("src/app.ts")
    );
}
