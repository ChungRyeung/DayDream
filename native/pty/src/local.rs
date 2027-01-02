//! Shared admission for manual Ollama PTYs and local-only workflow turns.
//! Model inventory is requested explicitly, never on a passive UI refresh.
#![forbid(unsafe_code)]
use crate::{
    client,
    harness::{self, Launch, pin},
    loopback::{Peer, active},
    platform, probe,
};
use serde_json::{Value, json};
use std::{
    env, fs,
    path::{Path, PathBuf},
    sync::atomic::AtomicBool,
};
const BAD: &str = "LOCAL_MODEL_UNVERIFIED";
const REMOTE: &str = "LOCAL_ONLY_UNVERIFIED";
const LINK: &str = "LOCAL_LINK_UNVERIFIED";
const CHANGED: &str = "LOCAL_PROFILE_CHANGED";
const INVENTORY: &str = "LOCAL_INVALID_INVENTORY";
const AMBIGUOUS: &str = "LOCAL_AMBIGUOUS_MODEL";
static RUNNING: AtomicBool = AtomicBool::new(false);

fn component(s: &str) -> bool {
    s.as_bytes().first().is_some_and(u8::is_ascii_alphanumeric)
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
}
pub(crate) fn validate_name(name: &str) -> Result<(), String> {
    let lower = name.to_ascii_lowercase();
    let (base, tag) = name
        .split_once([':', '@'])
        .map_or((name, None), |(b, t)| (b, Some(t)));
    let (root, id) = base
        .split_once('/')
        .map_or((None, base), |(r, i)| (Some(r), i));
    if name.len() > 192
        || crate::looks_secret(name)
        || !component(id)
        || !root.is_none_or(component)
        || !tag.is_none_or(component)
        || ["sk-", "ghp_", "github_pat_", "xoxb-", "hf_"]
            .iter()
            .any(|p| lower.starts_with(p))
        || lower
            .split(['-', '_', ':', '.', '/', '@'])
            .any(|s| matches!(s, "proxy" | "remote" | "cloud"))
        || lower.starts_with("qwen2.5:3b")
    {
        return Err(BAD.into());
    }
    Ok(())
}

fn truthy(value: &Value) -> bool {
    !value.is_null() && value != false && value != "" && value != 0
}
fn remote(row: &Value) -> bool {
    row.as_object().is_none_or(|map| {
        map.iter().any(|(key, v)| {
            let k = key.to_ascii_lowercase();
            let k = k
                .strip_prefix("is_")
                .or_else(|| k.strip_prefix("is"))
                .unwrap_or(&k);
            truthy(v)
                && ["remote", "cloud", "proxy", "endpoint", "url", "host"]
                    .iter()
                    .any(|p| k.starts_with(p))
        })
    })
}
fn linked(v: &Value) -> bool {
    !(v.is_object()
        && (v["enabled"] == false || (v.get("enabled").is_none() && v["status"] == "disabled"))
        && (v.get("status").is_none() || v["status"] == "disabled")
        && !truthy(&v["connected"])
        && v.get("peers")
            .is_none_or(|p| p.as_array().is_some_and(Vec::is_empty)))
}
fn link() -> Result<String, String> {
    #[cfg(target_os = "linux")]
    let requested = PathBuf::from(env::var_os("HOME").ok_or(LINK)?).join(".lmstudio/bin/lms");
    #[cfg(windows)]
    let requested =
        PathBuf::from(env::var_os("USERPROFILE").ok_or(LINK)?).join(r".lmstudio\bin\lms.exe");
    #[cfg(target_os = "linux")]
    let path = requested.canonicalize().map_err(|_| LINK)?;
    #[cfg(windows)]
    let path = requested.clone();
    let _pin = pin(&path).map_err(|_| LINK)?;
    let check = || {
        #[cfg(target_os = "linux")]
        if requested.canonicalize().ok()? != path {
            return None;
        }
        dd_owner::admit(&["link".into(), requested.to_str()?.to_owned()])
    };
    let identity = check().ok_or(LINK)?;
    let exe = env::current_exe().map_err(|_| LINK)?;
    #[cfg(target_os = "linux")]
    let job = exe.with_file_name("daydream-job");
    #[cfg(windows)]
    let job = {
        let mut job = if exe
            .file_name()
            .is_some_and(|v| v.eq_ignore_ascii_case("DayDream.exe"))
        {
            exe.parent()
                .ok_or(LINK)?
                .join(r"dist\DayDream-Job-windows-x64.exe")
        } else {
            exe.with_file_name("DayDream-Job-windows-x64.exe")
        };
        if cfg!(debug_assertions) && !job.is_file() {
            job = exe.with_file_name("daydream-job.exe")
        }
        job
    };
    let _helper = pin(&job).map_err(|_| LINK)?;
    let mut env = harness::environment("ollama")?;
    env.retain(|k, _| !k.starts_with("OLLAMA_"));
    let spec = Launch {
        exe: path.clone(),
        #[cfg(target_os = "linux")]
        dir: PathBuf::from("/"),
        #[cfg(windows)]
        dir: PathBuf::from(env.get("SYSTEMROOT").ok_or(LINK)?).join("System32"),
        args: vec![],
        env,
    };
    let out = probe::run(&job, &spec, &path, &["link", "status", "--json"])
        .map_err(|_| LINK)?
        .0;
    if out.len() > 65536
        || linked(&serde_json::from_str(&out).map_err(|_| LINK)?)
        || check() != Some(identity.clone())
    {
        return Err(LINK.into());
    }
    Ok(identity)
}
fn hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}
fn weights(info: &Value, size: u64) -> Option<()> {
    let from = info["modelfile"]
        .as_str()?
        .lines()
        .find_map(|s| s.strip_prefix("FROM "))?;
    let path = Path::new(from);
    if !hex(path.file_name()?.to_str()?.strip_prefix("sha256-")?) {
        return None;
    }
    let root = env::var_os("OLLAMA_MODELS")
        .filter(|p| !p.is_empty())
        .map(PathBuf::from)
        .or_else(|| {
            #[cfg(windows)]
            let home = env::var_os("USERPROFILE");
            #[cfg(target_os = "linux")]
            let home = env::var_os("HOME");
            home.map(|p| PathBuf::from(p).join(".ollama").join("models"))
        })?;
    #[cfg(windows)]
    let same = path
        .parent()?
        .as_os_str()
        .eq_ignore_ascii_case(root.join("blobs").as_os_str());
    #[cfg(target_os = "linux")]
    let same = path.parent()? == root.join("blobs");
    if !same || !harness::normal(path) {
        return None;
    }
    let meta = fs::symlink_metadata(path).ok()?;
    (meta.is_file() && (1..=size).contains(&meta.len())).then_some(())
}
fn licensed(info: &Value) -> bool {
    let license = info["license"].to_string().to_lowercase();
    let condensed = license.split_whitespace().collect::<Vec<_>>().join(" ");
    !condensed.contains("qwen research license")
        && !condensed.contains("for non-commercial purposes only")
}

fn ollama(row: &Value, name: &str, info: &Value) -> Option<u64> {
    if row["name"] != name
        || row["model"] != name
        || remote(row)
        || remote(&row["details"])
        || row["details"]["format"] != "gguf"
        || !hex(row["digest"].as_str()?)
        || remote(info)
        || !info["capabilities"]
            .as_array()?
            .iter()
            .any(|cap| cap == "completion")
        || !licensed(info)
    {
        return None;
    }
    let metadata = &info["model_info"];
    let arch = metadata["general.architecture"].as_str()?;
    let ctx = metadata[format!("{arch}.context_length")].as_u64()?;
    weights(info, row["size"].as_u64()?)?;
    Some(ctx)
}

fn studio<'a>(rows: &'a [Value], name: &str) -> Result<(&'a Value, u64), String> {
    let matches = |v: &Value| {
        v.as_str()
            .is_some_and(|s| s.trim().eq_ignore_ascii_case(name))
    };
    let mut found = None;
    let mut reserved = None;
    for (i, row) in rows.iter().enumerate() {
        let mut used = matches(&row["key"])
            || matches(&row["selected_variant"])
            || row["variants"]
                .as_array()
                .is_some_and(|v| v.iter().any(matches));
        for inst in row["loaded_instances"].as_array().into_iter().flatten() {
            if !matches(&inst["id"]) {
                continue;
            }
            if found.is_some() {
                return Err(AMBIGUOUS.into());
            }
            used = true;
            found = Some((row, inst));
        }
        if used && reserved.replace(i).is_some() {
            return Err(AMBIGUOUS.into());
        }
    }
    let (row, inst) = found.ok_or(BAD)?;
    let cfg = &inst["config"];
    let ctx = cfg["context_length"].as_u64().ok_or(BAD)?;
    if inst["id"] != name
        || row["format"] != "gguf"
        || row["type"] != "llm"
        || remote(row)
        || remote(inst)
        || remote(cfg)
        || !licensed(row)
        || !row["key"]
            .as_str()
            .is_some_and(|s| validate_name(s).is_ok())
        || ctx > row["max_context_length"].as_u64().ok_or(BAD)?
    {
        return Err(BAD.into());
    }
    Ok((row, ctx))
}
fn version(s: &str) -> bool {
    let mut parts = s.split('.');
    s.bytes()
        .all(|b| b.is_ascii_alphanumeric() || b"._+-".contains(&b))
        && parts.next().is_some_and(|s| s.parse::<u32>().is_ok())
        && parts.next().is_some_and(|s| s.parse::<u32>().is_ok())
        && parts
            .next()
            .is_some_and(|s| s.as_bytes().first().is_some_and(u8::is_ascii_digit))
}
struct Inventory {
    peer: Peer,
    version: String,
    link: Option<String>,
    rows: Vec<Value>,
    ram: u64,
}
impl Inventory {
    fn read(provider: &str, stop: &AtomicBool) -> Result<Self, String> {
        client::healthy()?;
        let peer = Peer::inspect(provider, stop)?;
        let (v, link, path) = if provider == "ollama" {
            let v = peer.json("/api/version", None, stop)?;
            if peer.json("/api/status", None, stop)?["cloud"]["disabled"] != true {
                return Err(REMOTE.into());
            }
            (
                v["version"].as_str().ok_or(BAD)?.to_owned(),
                None,
                "/api/tags",
            )
        } else {
            // Linux ELF files lack the Windows product version. Use the
            // exact, operator-pinned binary hash verified by dd-owner.
            #[cfg(target_os = "linux")]
            let stamp = peer.identity.lines().nth(4).filter(|h| hex(h)).ok_or(BAD)?;
            #[cfg(windows)]
            let stamp = peer.identity.lines().nth(1).ok_or(BAD)?;
            (stamp.to_owned(), Some(link()?), "/api/v1/models")
        };
        if (cfg!(windows) || provider == "ollama") && !version(&v) {
            return Err("LOCAL_VERSION_UNVERIFIED".into());
        }
        let mut data = peer.json(path, None, stop)?;
        let rows = data["models"].as_array_mut().ok_or(INVENTORY)?;
        if rows.len() > 512 {
            return Err(INVENTORY.into());
        }
        let ram = platform::physical_bytes().ok_or("LOCAL_MEMORY_UNAVAILABLE")?;
        Ok(Self {
            peer,
            version: v,
            link,
            rows: std::mem::take(rows),
            ram,
        })
    }
    fn details(&self, name: &str, stop: &AtomicBool) -> Result<(Value, u64), String> {
        active(stop)?;
        validate_name(name)?;
        let (row, ctx, size) = if self.peer.provider == "ollama" {
            let mut rows = self.rows.iter().filter(|r| {
                r["name"]
                    .as_str()
                    .is_some_and(|s| s.eq_ignore_ascii_case(name))
            });
            let row = rows.next().ok_or(BAD)?;
            if rows.next().is_some() {
                return Err(AMBIGUOUS.into());
            }
            if remote(row) || row["name"] != name || row["model"] != name || remote(&row["details"])
            {
                return Err(BAD.into());
            }
            let info = self
                .peer
                .json("/api/show", Some(&json!({"model":name})), stop)?;
            (
                row,
                ollama(row, name, &info).ok_or(BAD)?,
                row["size"].as_u64(),
            )
        } else {
            let (row, ctx) = studio(&self.rows, name)?;
            (row, ctx, row["size_bytes"].as_u64())
        };
        if !(1..self.ram).contains(&size.ok_or(BAD)?) || ctx < 2048 {
            return Err(BAD.into());
        }
        Ok((row.clone(), ctx))
    }
}

/// A checked local model. A token cannot be reused to switch models, hosts,
/// executables or loaded instances. Each turn consumes its admission.
#[derive(PartialEq, Eq)]
pub struct LocalModel {
    peer: Peer,
    name: String,
    version: String,
    link: Option<String>,
    row: Value,
    context: u64,
    pub(crate) exe: PathBuf,
}
impl LocalModel {
    pub fn inspect(provider: &str, name: &str, stop: &AtomicBool) -> Result<Self, String> {
        validate_name(name)?;
        let inv = Inventory::read(provider, stop)?;
        let (row, context) = inv.details(name, stop)?;
        let exe = PathBuf::from(inv.peer.identity.lines().next().ok_or(BAD)?);
        Ok(Self {
            peer: inv.peer,
            name: name.into(),
            version: inv.version,
            link: inv.link,
            row,
            context,
            exe,
        })
    }
    pub fn context(&self) -> u64 {
        self.context.min(16384)
    }
    pub(crate) fn reconfirm(&self) -> Result<(), String> {
        self.peer.confirm(&RUNNING)
    }
    /// Single non-streaming text turn only. Nothing is sent unless local-only
    /// mode and the signed peer are verified on the final connection as well.
    pub fn complete(self, text: &str, limit: u64, stop: &AtomicBool) -> Result<Value, String> {
        active(stop)?;
        if crate::looks_secret(text) {
            return Err("SECRET_DETECTED".into());
        }
        let context = self.context();
        if !(256..=4096).contains(&limit)
            || text.trim().is_empty()
            || text.len() as u64 > context.saturating_sub(512 + limit)
        {
            return Err("LOCAL_CONTEXT_LIMIT".into());
        }
        let mut body =
            json!({"model":self.name,"stream":false,"messages":[{"role":"user","content":text}]});
        let path = if self.peer.provider == "ollama" {
            if self.peer.json("/api/status", None, stop)?["cloud"]["disabled"] != true {
                return Err(REMOTE.into());
            }
            body["think"] = json!(false);
            body["options"] = json!({"temperature":0,"num_predict":limit,"num_ctx":context});
            "/api/chat"
        } else {
            if self.link != Some(link()?) {
                return Err(LINK.into());
            }
            body["temperature"] = json!(0);
            body["max_tokens"] = json!(limit);
            "/v1/chat/completions"
        };
        let result = self.peer.json(path, Some(&body), stop)?;
        if remote(&result) || result["model"] != self.name {
            return Err(CHANGED.into());
        }
        if self != Self::inspect(self.peer.provider, &self.name, stop)? {
            return Err(CHANGED.into());
        }
        active(stop)?;
        Ok(result)
    }
}

pub(crate) fn verify(name: &str) -> Result<LocalModel, String> {
    LocalModel::inspect("ollama", name, &RUNNING)
}
/// Check local-only mode, installed model, physical resource requirements
/// and signed TCP ownership. Does not request generation.
pub fn verify_local(provider: &str, model: &str) -> Result<(), String> {
    LocalModel::inspect(provider, model, &RUNNING).map(|_| ())
}
/// Explicit discovery for the PC's model picker.
pub fn models(provider: &str) -> Result<Vec<String>, String> {
    let inv = Inventory::read(provider, &RUNNING)?;
    let mut found = Vec::new();
    for row in &inv.rows {
        let names: Vec<_> = if provider == "ollama" {
            row["name"].as_str().into_iter().collect()
        } else {
            row["loaded_instances"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|inst| inst["id"].as_str())
                .collect()
        };
        for name in names {
            match inv.details(name, &RUNNING) {
                Ok(_) => found.push(name.to_owned()),
                Err(err) if err == BAD => continue,
                Err(err) => return Err(err),
            }
        }
    }
    found.sort();
    Ok(found)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_remote_or_unverified_model() {
        for model in [
            "foo:cloud",
            "model-remote:latest",
            "a/proxy",
            "--help",
            "a/b/c",
            "x y",
            "bad:-t",
            "foo::1",
            "../foo",
            "sk-x",
            "qwen2.5:3b",
        ] {
            assert!(validate_name(model).is_err(), "{model}");
        }
        assert!(validate_name("vendor/gemma4:e4b").is_ok());
        assert!(remote(&json!({"is_remote":true})));
        assert!(!remote(&json!({"cloud":false})));
        assert!(!licensed(&json!({"license":"Qwen Research License"})));
    }
    #[test]
    fn link_and_routes_fail_closed() {
        assert!(!linked(&json!({"enabled":false,"peers":[]})));
        assert!(linked(&json!({"enabled":false,"peers":["other"]})));
        assert!(linked(&json!({"connected":false})));
        let valid = json!({"key":"vendor/kernel","type":"llm","format":"gguf","max_context_length":8192,
            "loaded_instances":[{"id":"alias","config":{"context_length":4096}}]});
        assert_eq!(
            studio(std::slice::from_ref(&valid), "alias").unwrap().1,
            4096
        );
        for extra in [
            json!({"key":"ALIAS","remote":true}),
            json!({"variants":["alias"]}),
            valid.clone(),
        ] {
            assert!(studio(&[valid.clone(), extra], "alias").is_err());
        }
        assert!(studio(&[valid], "vendor/kernel").is_err());
    }
}
