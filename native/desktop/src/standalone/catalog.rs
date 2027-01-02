//! Immutable draft pairs. The JSON is the standard DayDream graph. The small
//! private editing record is created last, and must reproduce the JSON exactly.
#![forbid(unsafe_code)]
use super::{
    Result,
    graph::{DEFAULT_CALLS, Draft, Node, Repeat},
    project::{self, Project},
    work::{decode_string, encode},
};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    time::{SystemTime, UNIX_EPOCH},
};
const ERR: &str = "초안을 읽거나 저장할 수 없습니다. 프로젝트와 로컬 초안 폴더를 확인하세요.";
const STALE: &str = "프로젝트 파일 또는 저장한 초안이 변경되었습니다. 기존 파일은 그대로 둡니다.";
pub fn folder() -> Result<PathBuf> {
    #[cfg(target_os = "linux")]
    let root = dd_client::data_dir().ok_or(ERR)?;
    #[cfg(not(target_os = "linux"))]
    let root = std::env::var_os("LOCALAPPDATA")
        .map(PathBuf::from)
        .ok_or(ERR)?;
    if !project::directory(&root) {
        return Err(ERR);
    }
    Ok(root.join("DayDream-Drafts"))
}
fn id_ok(id: &str) -> bool {
    (1..=30).contains(&id.len()) && id.bytes().all(|b| b.is_ascii_digit())
}
fn private(folder: &Path) -> bool {
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::fs::MetadataExt;
        project::directory(folder)
            && fs::symlink_metadata(folder).is_ok_and(|m| {
                m.uid() == rustix::process::geteuid().as_raw() && m.mode() & 0o077 == 0
            })
    }
    #[cfg(not(target_os = "linux"))]
    {
        project::directory(folder)
    }
}
pub(super) fn put(folder: &Path, name: &str, content: &str) -> Result<()> {
    if !private(folder) {
        return Err(ERR);
    }
    #[cfg(target_os = "linux")]
    let mut file = project::open_local(&folder.join(name), true).map_err(|_| ERR)?;
    #[cfg(not(target_os = "linux"))]
    let mut file = fs::OpenOptions::new()
        .create_new(true)
        .write(true)
        .open(folder.join(name))
        .map_err(|_| ERR)?;
    file.write_all(content.as_bytes())
        .and_then(|_| file.sync_all())
        .map_err(|_| ERR)
}
pub(super) fn get(folder: &Path, name: &str, max: u64) -> Result<String> {
    use std::io::Read;
    let file = folder.join(name);
    if !private(folder) || !project::plain(&file) {
        return Err(ERR);
    }
    let mut text = String::new();
    #[cfg(target_os = "linux")]
    let input = project::open_local(&file, false).map_err(|_| ERR)?;
    #[cfg(not(target_os = "linux"))]
    let input = fs::File::open(file).map_err(|_| ERR)?;
    if input
        .take(max + 1)
        .read_to_string(&mut text)
        .map_err(|_| ERR)?
        > max as usize
    {
        return Err(ERR);
    }
    Ok(text)
}
fn parse(record: &str) -> Result<(String, Draft)> {
    let mut lines = record.lines();
    let Some((root, name)) = lines.next().and_then(|l| l.split_once('\t')) else {
        return Err(ERR);
    };
    let root = decode_string(root).ok_or(ERR)?;
    let mut graph = Draft {
        execution_version: None,
        stop_at: None,
        cost_plan: serde_json::Value::Null,
        wires: Default::default(),
        scope: "applicable".into(),
        parallel: 4,
        timeout: 480,
        max_calls: DEFAULT_CALLS,
        name: decode_string(name).ok_or(ERR)?,
        local_only: false,
        nodes: vec![],
        edges: vec![],
        files: vec![],
        targets: vec![],
        tests: vec![],
    };
    for line in lines {
        let parts: Vec<_> = line.split('\t').take(9).collect();
        let text = |s| decode_string(s).ok_or(ERR);
        match parts.as_slice() {
            ["N", role, n, provider, model, task, x, y] if graph.nodes.len() < 48 => {
                let kind = text(role)?;
                graph.nodes.push(Node {
                    id: String::new(),
                    detail: serde_json::Value::Null,
                    post_test: kind == "apply",
                    require_tool: false,
                    repeat: Repeat::default(),
                    kind,
                    name: text(n)?,
                    provider: text(provider)?,
                    model: text(model)?,
                    task: text(task)?,
                    refs: Default::default(),
                    x: x.parse().map_err(|_| ERR)?,
                    y: y.parse().map_err(|_| ERR)?,
                })
            }
            ["L"] if !graph.local_only && graph.nodes.is_empty() => graph.local_only = true,
            ["U", id] if graph.nodes.is_empty() && graph.stop_at.is_none() => {
                graph.stop_at = Some(text(id)?)
            }
            ["P", data] if graph.nodes.is_empty() && graph.cost_plan.is_null() => {
                graph.cost_plan = serde_json::from_str(&text(data)?).map_err(|_| ERR)?;
                dd_client::cost::rows(&graph.cost_plan)?;
            }
            ["V", v @ ("1" | "2")]
                if graph.nodes.is_empty() && graph.execution_version.is_none() =>
            {
                graph.execution_version = Some(v.parse().map_err(|_| ERR)?)
            }
            ["I", key] => {
                let n = graph
                    .nodes
                    .last_mut()
                    .filter(|n| n.id.is_empty())
                    .ok_or(ERR)?;
                n.id = text(key)?;
            }
            ["M", limit] if graph.nodes.is_empty() => {
                graph.max_calls = limit.parse().map_err(|_| ERR)?
            }
            ["O", scope, parallel, timeout] if graph.nodes.is_empty() => {
                graph.scope = scope.to_string();
                graph.parallel = parallel.parse().map_err(|_| ERR)?;
                graph.timeout = timeout.parse().map_err(|_| ERR)?;
            }
            ["C", data] => {
                let node = graph.nodes.last_mut().ok_or(ERR)?;
                if !node.detail.is_null() {
                    return Err(ERR);
                }
                node.detail = serde_json::from_str(&text(data)?).map_err(|_| ERR)?;
            }
            ["W", a, b, src, dst] => {
                let pair = (a.parse().map_err(|_| ERR)?, b.parse().map_err(|_| ERR)?);
                let list = graph.wires.entry(pair).or_default();
                if list.len() >= 256 {
                    return Err(ERR);
                }
                list.push((text(src)?, text(dst)?));
            }
            ["D", limit, op, value] => {
                let node = graph.nodes.last_mut().filter(|n| n.agent()).ok_or(ERR)?;
                node.repeat = Repeat::parse(limit, op, &text(value)?)?;
            }
            ["D", "requireTool"] => {
                graph
                    .nodes
                    .last_mut()
                    .filter(|n| n.kind == "check")
                    .ok_or(ERR)?
                    .require_tool = true
            }
            ["D", "noPostTest"] => {
                graph
                    .nodes
                    .last_mut()
                    .filter(|n| n.kind == "apply")
                    .ok_or(ERR)?
                    .post_test = false
            }
            ["R", idx, keys] => {
                let list = graph
                    .nodes
                    .last_mut()
                    .ok_or(ERR)?
                    .refs
                    .get_mut(idx.parse::<usize>().map_err(|_| ERR)?)
                    .filter(|v| v.is_empty())
                    .ok_or(ERR)?;
                for key in keys.split(',') {
                    if list.len() >= 16 {
                        return Err(ERR);
                    }
                    list.push(text(key)?);
                }
            }
            ["E", a, b] => graph
                .edges
                .push((a.parse().map_err(|_| ERR)?, b.parse().map_err(|_| ERR)?)),
            ["F", f] => graph.files.push(text(f)?),
            ["M", f] => graph.targets.push(text(f)?),
            ["T", f] => graph.tests.push(text(f)?),
            _ => return Err(ERR),
        }
    }
    graph.validate()?;
    Ok((root, graph))
}
fn store(project: &Project, draft: &Draft) -> String {
    let mut out = format!("{}\t{}\n", encode(&project.dir), encode(&draft.name));
    if draft.local_only {
        out.push_str("L\n");
    }
    if let Some(v) = draft.execution_version {
        out.push_str(&format!("V\t{v}\n"))
    }
    if let Some(id) = &draft.stop_at {
        out.push_str(&format!("U\t{}\n", encode(id)));
    }
    if !draft.cost_plan.is_null() {
        out.push_str(&format!("P\t{}\n", encode(&draft.cost_plan.to_string())));
    }
    // Only emit nondefaults. Existing immutable JSON and editing records
    // must still re-export byte-for-byte when reopened.
    if draft.max_calls != DEFAULT_CALLS {
        out.push_str(&format!("M\t{}\n", draft.max_calls))
    }
    if draft.scope != "applicable" || draft.parallel != 4 || draft.timeout != 480 {
        out.push_str(&format!(
            "O\t{}\t{}\t{}\n",
            draft.scope, draft.parallel, draft.timeout
        ))
    }
    for n in &draft.nodes {
        out.push_str(&format!(
            "N\t{}\t{}\t{}\t{}\t{}\t{}\t{}\n",
            encode(&n.kind),
            encode(&n.name),
            encode(&n.provider),
            encode(&n.model),
            encode(&n.task),
            n.x,
            n.y
        ));
        if !n.id.is_empty() {
            out.push_str(&format!("I\t{}\n", encode(&n.id)))
        }
        if n.repeat.limit > 1 {
            out.push_str(&format!(
                "D\t{}\t{}\t{}\n",
                n.repeat.limit,
                n.repeat.op,
                encode(&n.repeat.value)
            ))
        }
        if !n.detail.is_null() {
            out.push_str(&format!("C\t{}\n", encode(&n.detail.to_string())))
        }
        if n.require_tool {
            out.push_str("D\trequireTool\n")
        }
        if n.kind == "apply" && !n.post_test {
            out.push_str("D\tnoPostTest\n")
        }
        for (i, keys) in n.refs.iter().enumerate().filter(|(_, v)| !v.is_empty()) {
            let encoded = keys.iter().map(|k| encode(k)).collect::<Vec<_>>().join(",");
            out.push_str(&format!("R\t{i}\t{encoded}\n"));
        }
    }
    for (a, b) in &draft.edges {
        out.push_str(&format!("E\t{a}\t{b}\n"));
        for (src, dst) in draft.wires.get(&(*a, *b)).into_iter().flatten() {
            out.push_str(&format!("W\t{a}\t{b}\t{}\t{}\n", encode(src), encode(dst)))
        }
    }
    for file in &draft.files {
        out.push_str(&format!("F\t{}\n", encode(file)))
    }
    for file in &draft.targets {
        out.push_str(&format!("M\t{}\n", encode(file)))
    }
    for test in &draft.tests {
        out.push_str(&format!("T\t{}\n", encode(test)))
    }
    out
}
pub fn save(folder: &Path, project: &Project, draft: &Draft) -> Result<String> {
    if !project::directory(Path::new(&project.dir)) {
        return Err(ERR);
    }
    for file in draft.files.iter().chain(&draft.tests) {
        project.resolve(file)?;
    }
    project.validate_targets(&draft.targets)?;
    let json = draft.json(&project.dir)?;
    // Clock resolution may be coarser than two consecutive saves. Never
    // reuse a name when a move and the editor both make a new version.
    use std::sync::atomic::{AtomicU64, Ordering};
    static LAST: AtomicU64 = AtomicU64::new(0);
    let now = u64::try_from(
        SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map_err(|_| ERR)?
            .as_nanos(),
    )
    .map_err(|_| ERR)?;
    let previous = LAST
        .try_update(Ordering::Relaxed, Ordering::Relaxed, |prev| {
            prev.checked_add(1).map(|n| n.max(now))
        })
        .map_err(|_| ERR)?;
    let id = format!("{}{:010}", now.max(previous + 1), std::process::id());
    if !id_ok(&id) {
        return Err(ERR);
    }
    let record = store(project, draft);
    if record.len() > 1048576 {
        return Err(ERR);
    }
    ensure(folder)?;
    put(folder, &format!("{id}.json"), &json)?;
    put(folder, &format!("{id}.ddraft"), &record)?;
    let (_, verified) = load(folder, &id)?;
    if verified != *draft {
        return Err(STALE);
    }
    Ok(id)
}
pub(super) fn ensure(folder: &Path) -> Result<()> {
    if !folder.exists() {
        #[cfg(target_os = "linux")]
        {
            use std::os::unix::fs::DirBuilderExt;
            fs::DirBuilder::new()
                .mode(0o700)
                .create(folder)
                .map_err(|_| ERR)?;
        }
        #[cfg(not(target_os = "linux"))]
        fs::create_dir(folder).map_err(|_| ERR)?;
    }
    if private(folder) { Ok(()) } else { Err(ERR) }
}
pub fn load(folder: &Path, id: &str) -> Result<(Project, Draft)> {
    let (dir, draft) = verified(folder, id)?;
    let project = Project::open(&dir)?;
    project.validate_targets(&draft.targets)?;
    for file in draft.files.iter().chain(&draft.tests) {
        project.resolve(file).map_err(|_| STALE)?;
    }
    Ok((project, draft))
}
// Project files may have moved. Verify both immutable records before using
// their structured paths, and validate all paths again after rebinding.
fn verified(folder: &Path, id: &str) -> Result<(String, Draft)> {
    if !id_ok(id) {
        return Err(ERR);
    }
    let record = get(folder, &format!("{id}.ddraft"), 1048576)?;
    let (dir, draft) = parse(&record)?;
    let project = Project {
        dir: dir.clone(),
        ..Default::default()
    };
    if record != store(&project, &draft)
        || get(folder, &format!("{id}.json"), 524288)? != draft.json(&project.dir)?
    {
        return Err(STALE);
    }
    Ok((dir, draft))
}
pub(super) fn relocated(
    folder: &Path,
    id: &str,
    project: &Project,
    current: &Draft,
    source: &str,
    target: &str,
) -> Result<(Draft, String)> {
    let mut draft = if id == "current" {
        current.clone()
    } else {
        let (dir, d) = verified(folder, id)?;
        if dir != project.dir {
            return Err("같은 프로젝트에 저장한 초안을 선택하세요.");
        }
        d
    };
    let mut report = std::collections::BTreeSet::new();
    // Never string-replace arbitrary instructions, resources or source text.
    let mut remap = |path: &mut String| {
        let normalized = path.replace('\\', "/");
        if let Some(rest) = normalized.strip_prefix(source)
            && (rest.is_empty() || rest.starts_with('/'))
        {
            let new = format!("{target}{rest}");
            report.insert(format!("{} → {}", path, new));
            *path = new;
        }
    };
    for item in draft
        .files
        .iter_mut()
        .chain(&mut draft.tests)
        .chain(&mut draft.targets)
    {
        remap(item)
    }
    for node in &mut draft.nodes {
        if let Some(d) = node.detail.as_object_mut() {
            for name in ["paths", "readPaths", "sendPaths"] {
                if let Some(paths) = d.get_mut(name).and_then(|v| v.as_array_mut()) {
                    for path in paths {
                        if let serde_json::Value::String(value) = path {
                            remap(value)
                        }
                    }
                }
            }
            if let Some(serde_json::Value::String(rows)) = d.get_mut("proofRows") {
                *rows = rows
                    .split('\n')
                    .map(|line| {
                        let Some((raw, tail)) = line.split_once('|') else {
                            return line.to_owned();
                        };
                        let mut path = raw.trim().to_owned();
                        remap(&mut path);
                        if path == raw.trim() {
                            line.to_owned()
                        } else {
                            format!("{path}|{tail}")
                        }
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            }
        }
    }
    if report.is_empty() {
        return Err("선택한 초안에 이 이동과 연결된 경로가 없습니다.");
    }
    let mut seen = std::collections::BTreeSet::new();
    for file in draft.files.iter().chain(&draft.tests) {
        if !seen.insert(file.to_lowercase()) {
            return Err(STALE);
        }
        project.resolve(file).map_err(|_| STALE)?;
    }
    project.validate_targets(&draft.targets)?;
    draft.validate()?;
    let report = format!(
        "{}\n{}\n\n{}",
        draft.name,
        project.dir,
        report.into_iter().collect::<Vec<_>>().join("\n")
    );
    Ok((draft, report))
}
pub fn recent(folder: &Path) -> Vec<(String, String)> {
    if !private(folder) {
        return vec![];
    }
    let Ok(files) = fs::read_dir(folder) else {
        return vec![];
    };
    let mut ids: Vec<String> = files
        .flatten()
        .filter_map(|e| {
            let raw = e.file_name().into_string().ok()?;
            raw.strip_suffix(".ddraft")
                .filter(|s| id_ok(s))
                .map(str::to_owned)
        })
        .take(4096)
        .collect();
    ids.sort_unstable_by(|a, b| b.cmp(a));
    ids.into_iter()
        .take(100)
        .filter_map(|id| {
            let s = get(folder, &format!("{id}.ddraft"), 1048576).ok()?;
            let (_, title) = s.lines().next()?.split_once('\t')?;
            let name = decode_string(title)?;
            if name.len() > 512 || name.chars().any(char::is_control) {
                return None;
            }
            Some((format!("{name} · {id}"), id))
        })
        .collect()
}
