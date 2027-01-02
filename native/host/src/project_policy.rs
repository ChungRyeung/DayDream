//! Operator-reviewed folder permissions belong to the owner profile, never
//! the project. The host's single dispatcher serializes preview/save/start.
//! New permissions deliberately do not grant a model call or an approval.
use crate::{Core, Flow, Result, canonical_text, epoch, read_json, save};
use dd_effects::transaction::Workspace;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
};
mod evidence;
use evidence::{Evidence, inspect, normalize};
#[cfg(test)]
mod tests;

const INVALID: &str = "PROJECT_POLICY_MISMATCH";
const STALE: &str = "PROJECT_REVISION_CHANGED";
const BAD_FILE: &str = "PROJECT_POLICY_INVALID_PATH";
const BAD_STORE: &str = "PROJECT_POLICY_INVALID_RECORD";
const RUNNER: &str = "PROJECT_RUNNER_MISMATCH";

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Eq)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub(crate) struct Policy {
    enabled: bool,
    writable: bool,
    local_only: bool,
    #[serde(default)]
    allow_subset: bool,
    files: Vec<String>,
    tests: Vec<String>,
    #[serde(default)]
    operations: Vec<String>,
    write_paths: Vec<String>,
    send_paths: Vec<String>,
    runner: String,
    packages: String,
    worktree: String,
    #[serde(default)]
    refs: Vec<String>,
    #[serde(default)]
    configs: Vec<String>,
    #[serde(default)]
    stage_refs: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Pin {
    revision: u64,
    fingerprint: String,
}
#[derive(Serialize, Deserialize, Clone)]
struct Version {
    revision: u64,
    at: u64,
    root: String,
    identity: String,
    policy: Policy,
    evidence: Evidence,
}
fn digest(data: &[u8]) -> Result<String> {
    dd_owner::ntfs::digest(data).map_err(|_| BAD_STORE.into())
}
fn encoded(v: &impl Serialize) -> Result<String> {
    serde_json::to_string(v).map_err(|_| BAD_STORE.into())
}
fn key(raw: &str) -> String {
    if cfg!(windows) {
        raw.replace('/', "\\").to_lowercase()
    } else {
        raw.to_owned()
    }
}
fn folder(dir: &str) -> Result<(String, String)> {
    if dir.len() > 4096 || dir.chars().any(char::is_control) || !Path::new(dir).is_absolute() {
        return Err(BAD_FILE.into());
    }
    let pin = |path: &str| -> Result<String> {
        Ok(dd_owner::ntfs::pin_parent(
            Path::new(path)
                .join("project.policy")
                .to_str()
                .ok_or(BAD_FILE)?,
        )
        .map_err(|_| BAD_FILE)?
        .0)
    };
    let identity = pin(&dir.replace('/', std::path::MAIN_SEPARATOR_STR))?;
    let real = fs::canonicalize(dir).map_err(|_| BAD_FILE)?;
    let canonical = canonical_text(&real).ok_or(BAD_FILE)?;
    if pin(canonical)? != identity || Path::new(canonical).parent().is_none() {
        return Err(STALE.into());
    }
    Ok((canonical.into(), identity))
}
pub(crate) fn workspace_root(dir: &str) -> Result<String> {
    folder(dir).map(|(root, _)| root)
}
// One atomic file per folder keeps concurrent saves in unrelated projects
// independent. Never regenerate a damaged store or treat it as an empty one.
struct Book {
    file: PathBuf,
    root: String,
    identity: String,
    versions: Vec<Version>,
}
impl Book {
    fn open(profile: &Path, dir: &str) -> Result<Self> {
        let (root, identity) = folder(dir)?;
        let file = profile.join(format!(
            "project-policy-{}.json",
            digest(key(&root).as_bytes())?
        ));
        let versions: Vec<Version> = match fs::symlink_metadata(&file) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => vec![],
            Ok(m) if m.is_file() => {
                let loaded: Vec<Version> = read_json(&file)?;
                if loaded.is_empty()
                    || loaded
                        .iter()
                        .enumerate()
                        .any(|(i, v)| v.revision != i as u64 + 1 || key(&v.root) != key(&root))
                {
                    return Err(BAD_STORE.into());
                }
                loaded
            }
            _ => return Err(BAD_STORE.into()),
        };
        Ok(Self {
            file,
            root,
            identity,
            versions,
        })
    }
    fn revision(&self) -> u64 {
        self.versions.len() as u64
    }
    fn current(&self) -> Result<Option<&Version>> {
        let v = self.versions.last();
        if v.is_some_and(|v| v.policy.enabled && v.identity != self.identity) {
            return Err(STALE.into());
        }
        Ok(v)
    }
    fn process(&mut self, fields: &[&str], busy: bool) -> Result<String> {
        let old = self.revision();
        let (save_it, raw, previous, confirm) = match fields {
            ["get", _] | ["get", _, _] => {
                let version = fields
                    .get(2)
                    .map(|s| s.parse::<u64>().map_err(|_| STALE))
                    .transpose()?
                    .unwrap_or(old);
                let policy = if version == 0 && old == 0 {
                    None
                } else {
                    Some(
                        &self
                            .versions
                            .iter()
                            .find(|v| v.revision == version)
                            .ok_or(STALE)?
                            .policy,
                    )
                };
                return encoded(&json!({"revision":old,"selected":version,"policy":policy,
                    "folderChanged":self.versions.last().is_some_and(|v|v.identity!=self.identity)}));
            }
            ["refs", _] => return encoded(&evidence::repo_refs(Path::new(&self.root))?.1),
            ["read", _, rev, path] if *rev == old.to_string() => {
                let v = self
                    .current()?
                    .filter(|v| v.policy.enabled && v.policy.refs.iter().any(|r| r == path))
                    .ok_or(STALE)?;
                let contents = v.references()?;
                return String::from_utf8(contents.get(*path).ok_or(STALE)?.clone())
                    .map_err(|_| BAD_FILE.into());
            }
            ["preview", _, rev, raw] => (false, *raw, *rev, ""),
            ["save", _, rev, raw, stamp] => (true, *raw, *rev, *stamp),
            _ => return Err("PROJECT_POLICY_COMMAND".into()),
        };
        if previous != old.to_string() {
            return Err(STALE.into());
        }
        let mut policy: Policy = serde_json::from_str(raw).map_err(|_| INVALID)?;
        if !policy.enabled {
            policy = self
                .versions
                .last()
                .filter(|v| v.policy.enabled)
                .ok_or(INVALID)?
                .policy
                .clone();
            policy.enabled = false;
        } else {
            normalize(&mut policy)?;
        }
        let (evidence, files) = if policy.enabled {
            inspect(Path::new(&self.root), &policy)?
        } else {
            Default::default()
        };
        let mut next = Version {
            revision: old + 1,
            at: 0,
            root: self.root.clone(),
            identity: self.identity.clone(),
            policy,
            evidence,
        };
        let fingerprint = digest(encoded(&(&next, &files))?.as_bytes())?;
        let summary = next.summary();
        let response = encoded(
            &json!({"revision": if save_it {old+1}else{old}, "policy":&next.policy,
            "fingerprint":fingerprint,"summary":summary,"stored":save_it,"files":files}),
        )?;
        if save_it {
            if busy {
                return Err("PROJECT_BUSY".into());
            }
            if fingerprint != confirm {
                return Err(STALE.into());
            }
            next.at = epoch();
            self.versions.push(next);
            save(&self.file, &self.versions)?;
        }
        Ok(response)
    }
}
impl Version {
    fn pin(&self) -> Result<Pin> {
        Ok(Pin {
            revision: self.revision,
            fingerprint: digest(encoded(self)?.as_bytes())?,
        })
    }
    fn summary(&self) -> String {
        let p = &self.policy;
        let flag = |on| if on { "허용" } else { "차단" };
        let names = |paths: &[String]| {
            if paths.is_empty() {
                "없음".into()
            } else {
                paths.join(", ")
            }
        };
        if !p.enabled {
            return format!(
                "{}\n프로젝트 등록 범위 제한 해제 · v{}\n기존 정책에 연결된 실행은 다시 시작해야 합니다.",
                self.root, self.revision
            );
        }
        format!(
            "{} · v{}\n원본 적용 {} · 로컬 전용 {} · 코드 일부 선택 {}\n읽기 {}\n테스트 {}\n생성·이동 목적지 {}\n수정 {}\n외부 전송 {}\n검사 {} · 의존성 {} · 사본 {}\n고정 설정 {}\n공유 참조 {} · 검사에만 추가 {}\n*는 등록한 경로 전체입니다. 참조는 AI에 전달되지 않습니다. 설정 저장만으로 설치·실행·전송·승인이 진행되지 않습니다.",
            self.root,
            self.revision,
            flag(p.writable),
            if p.local_only { "필수" } else { "선택" },
            flag(p.allow_subset),
            names(&p.files),
            names(&p.tests),
            names(&p.operations),
            names(&p.write_paths),
            names(&p.send_paths),
            p.runner,
            p.packages,
            p.worktree,
            names(&p.configs),
            names(&p.refs),
            flag(p.stage_refs)
        )
    }
    fn references(&self) -> Result<BTreeMap<String, Vec<u8>>> {
        let (current, contents) = evidence::pinned(Path::new(&self.root), &self.policy)?;
        if current != self.evidence {
            return Err(STALE.into());
        }
        Ok(contents)
    }
}

pub(super) fn command(core: &Core, args: &[&str]) -> Result<String> {
    let mut book = Book::open(&core.dir, args.get(1).ok_or(INVALID)?)?;
    let root = PathBuf::from(key(&book.root));
    if core
        .dir
        .canonicalize()
        .ok()
        .and_then(|v| canonical_text(&v).map(key))
        .is_none_or(|p| {
            let path = Path::new(&p);
            path.starts_with(&root) || root.starts_with(path)
        })
    {
        return Err("OVERLAPPING_WORKSPACE".into());
    }
    let busy = core.runs.iter().any(|(id, r)| {
        (r.count() != 0 || core.ops.busy(id))
            && key(&r.workspace().root().to_string_lossy()) == key(&book.root)
    });
    book.process(args, busy)
}
fn values(c: &Value, k: &str) -> Result<Vec<String>> {
    if c.get(k).is_none() {
        return Ok(Vec::new());
    }
    c[k].as_array()
        .ok_or(INVALID)?
        .iter()
        .map(|p| Ok(p.as_str().ok_or(INVALID)?.replace('\\', "/")))
        .collect()
}
impl Policy {
    pub(crate) fn staged_paths(&self) -> impl Iterator<Item = String> + '_ {
        self.refs
            .iter()
            .filter(|_| self.stage_refs)
            .map(|s| format!("daydream-shared/{}", s.strip_prefix("repo:").unwrap_or(s)))
    }
    pub(crate) fn writable(&self, raw: &str) -> Result<()> {
        let path = raw.replace('\\', "/");
        if self
            .files
            .iter()
            .chain(&self.tests)
            .chain(&self.operations)
            .any(|p| p == &path)
            && self.write_paths.iter().any(|p| p == "*" || p == &path)
        {
            Ok(())
        } else {
            Err("PROJECT_WRITE_DENIED".into())
        }
    }
    pub(crate) fn runner(&self) -> &str {
        &self.runner
    }
    pub(crate) fn restricted(&self) -> bool {
        self.stage_refs
    }
    fn authorize(&self, flow: &Flow) -> Result<()> {
        let ws = &flow
            .nodes
            .iter()
            .find(|n| n.kind == "Workspace")
            .ok_or(INVALID)?
            .config;
        let mut files = values(ws, "files")?;
        let mut tests = values(ws, "tests")?;
        let mut created = values(ws, "create")?;
        created.extend(values(ws, "moveTargets")?);
        files.sort();
        tests.sort();
        if !matches!(ws["base"].as_str(), None | Some("" | "current"))
            || (self.local_only && !flow.local_only)
            || (!self.writable && flow.scope == "applicable")
            || (!self.allow_subset && self.files != files)
            || files.iter().any(|p| !self.files.contains(p))
            || self.tests != tests
            || created.iter().any(|p| !self.operations.contains(p))
        {
            return Err(INVALID.into());
        }
        for path in &created {
            self.writable(path)?
        }
        if self.configs.iter().any(|p| !files.contains(p)) {
            return Err("PROJECT_CONFIG_NOT_SELECTED".into());
        }
        // Upstream outputs can contain file text. Constrain the entire team
        // even when the last external role has a narrower direct send list.
        if !flow.local_only
            && !self.send_paths.iter().any(|p| p == "*")
            && files
                .iter()
                .chain(&tests)
                .chain(&created)
                .any(|p| !self.send_paths.contains(p))
        {
            return Err("PROJECT_TRANSFER_DENIED".into());
        }
        if self.runner != "none"
            && !flow.nodes.iter().any(|n| n.kind == "Check")
            && flow.scope == "applicable"
        {
            return Err("PROJECT_CHECK_REQUIRED".into());
        }
        Ok(())
    }
}
pub(crate) fn workspace_mode(profile: &Path, dir: &str) -> Result<Option<String>> {
    let book = Book::open(profile, dir)?;
    Ok(book
        .current()?
        .filter(|v| v.policy.enabled)
        .map(|v| v.policy.worktree.clone()))
}
fn load(profile: &Path, flow: &Flow) -> Result<Option<Version>> {
    let (path, _) = flow.files()?;
    let mut book = Book::open(profile, path.to_str().ok_or(BAD_FILE)?)?;
    book.current()?;
    Ok(book.versions.pop())
}
pub(super) fn bind(profile: &Path, flow: &Flow) -> Result<Option<Pin>> {
    let Some(v) = load(profile, flow)? else {
        return Ok(None);
    };
    if v.policy.enabled {
        v.policy.authorize(flow)?;
        v.references()?;
        let ws = &flow
            .nodes
            .iter()
            .find(|n| n.kind == "Workspace")
            .ok_or(INVALID)?
            .config;
        for field in ["files", "tests", "create", "moveTargets"] {
            for name in values(ws, field)? {
                if matches!(field, "files" | "tests") {
                    evidence::image(Path::new(&v.root), &name)?;
                } else if Workspace::policy_image(Path::new(&v.root), &name)?.is_some() {
                    return Err("DESTINATION_EXISTS".into());
                }
            }
        }
    }
    Ok(Some(v.pin()?))
}
pub(crate) fn verify(profile: &Path, flow: &Flow, pin: Option<&Pin>) -> Result<Option<Policy>> {
    let Some(v) = load(profile, flow)? else {
        return if pin.is_none() {
            Ok(None)
        } else {
            Err(STALE.into())
        };
    };
    if Some(&v.pin()?) != pin {
        return Err(STALE.into());
    }
    if !v.policy.enabled {
        return Ok(None);
    }
    v.policy.authorize(flow)?;
    v.references()?;
    Ok(Some(v.policy))
}
pub(crate) fn stage(
    profile: &Path,
    flow: &Flow,
    pin: Option<&Pin>,
    target: &Path,
) -> Result<Vec<String>> {
    let Some(v) = load(profile, flow)? else {
        return if pin.is_none() {
            Ok(Vec::new())
        } else {
            Err(STALE.into())
        };
    };
    if Some(&v.pin()?) != pin {
        return Err(STALE.into());
    }
    if !v.policy.enabled {
        return Ok(Vec::new());
    }
    for (name, expected) in &v.evidence.configs {
        if digest(&evidence::image(target, name)?)? != *expected {
            return Err("PROJECT_CONFIG_CHANGED".into());
        }
    }
    if v.policy.stage_refs {
        let refs = v.references()?;
        evidence::stage(target, refs)?;
    }
    let ws = &flow
        .nodes
        .iter()
        .find(|n| n.kind == "Workspace")
        .ok_or(INVALID)?
        .config;
    let mut tests = v.policy.tests;
    tests.extend(values(ws, "create")?);
    Ok(tests)
}
pub(super) fn file_operation(profile: &Path, folder: &str, fields: &[&str]) -> Result<()> {
    let ["plan" | "apply", kind, from, to, ..] = fields else {
        return Ok(());
    };
    let book = Book::open(profile, folder)?;
    let Some(v) = book.current()?.filter(|v| v.policy.enabled) else {
        return Ok(());
    };
    v.references()?;
    let p = &v.policy;
    let from = from.replace('\\', "/");
    let to = to.replace('\\', "/");
    if !p.writable
        || *kind != "move"
        || !p.operations.contains(&to)
        || !p.files.contains(&from)
        || !Path::new(&v.root).join(&from).is_file()
    {
        return Err("PROJECT_WRITE_DENIED".into());
    }
    p.writable(&from)?;
    p.writable(&to)
}
