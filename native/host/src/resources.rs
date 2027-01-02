//! PC-only catalog. No background discovery, shell evaluation, environment expansion,
//! provider configuration reads or hook execution at run time. Each attachment
//! is approved by content hash and re-read under a pinned local path.
#![forbid(unsafe_code)]
use crate::{Result, read_json, save};
use dd_owner::ntfs;
use serde::{Deserialize, Serialize};
mod discover;
pub(crate) mod memory;
mod plugin;
mod versions;
use std::{
    fs::{self, File},
    io::Read,
    path::{Path, PathBuf},
};
#[cfg(test)]
mod tests;

const LIMIT: u64 = 128 * 1024;
const MAX: usize = 128;
const PATH: &str = "RESOURCE_PATH";
const BAD: &str = "INVALID_RESOURCE";
const CHANGED: &str = "RESOURCE_REVIEW_REQUIRED";
const PRIVATE: &str = "PRIVATE_RESOURCE";
const STORE: &str = "RESOURCE_CATALOG";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Entry {
    kind: String,
    name: String,
    path: PathBuf,
    digest: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    disabled: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    managed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    plugin: Option<plugin::Pin>,
}
struct Source {
    digest: String,
    text: String,
    hook: bool,
}

fn kind(k: &str) -> bool {
    matches!(k, "skill" | "context" | "hook")
}
fn name(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 80
        && !dd_pty::looks_secret(s)
        && s.chars().next().is_some_and(char::is_alphanumeric)
        && s.chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
}
fn hash(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|c| c.is_ascii_hexdigit())
}
fn hidden(c: char) -> bool {
    (c.is_control() && !matches!(c, '\n' | '\t' | '\r'))
        || matches!(c,'\u{061c}'|'\u{200e}'|'\u{200f}'|'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
}
fn ordinary(attributes: u32, links: u32) -> bool {
    // Reject directories, devices, reparse points and shared file identities.
    attributes & 0x0044_1450 == 0 && links == 1
}
fn admissible(m: &fs::Metadata) -> bool {
    #[cfg(windows)]
    {
        use std::os::windows::fs::MetadataExt;
        m.is_file() && m.file_attributes() & 0x0044_1c40 == 0
    }
    #[cfg(not(windows))]
    {
        m.is_file()
    }
}
fn plain(path: &Path, limit: u64) -> Result<(File, Vec<File>)> {
    let raw = path.to_str().ok_or(PATH)?;
    let (_, pins) = ntfs::pin_parent(raw).map_err(|_| PATH)?;
    // Ignore link and cloud placeholder attributes before opening a stream.
    if !admissible(&fs::symlink_metadata(path).map_err(|_| PATH)?) {
        return Err(PATH.into());
    }
    let options = crate::read_options();
    #[cfg(windows)]
    let options = {
        use std::os::windows::fs::OpenOptionsExt;
        let mut flags = options;
        flags.share_mode(1);
        flags
    };
    let f = options.open(path).map_err(|_| PATH)?;
    let m = ntfs::info(&f).map_err(|_| PATH)?;
    if !ordinary(m.dwFileAttributes, m.nNumberOfLinks)
        || m.nFileSizeHigh != 0
        || u64::from(m.nFileSizeLow) > limit
    {
        return Err(PATH.into());
    }
    ntfs::streams(raw).map_err(|_| PATH)?;
    let canonical = fs::canonicalize(path).map_err(|_| PATH)?;
    let actual = crate::canonical_text(&canonical).ok_or(PATH)?;
    if !actual.eq_ignore_ascii_case(raw) || (cfg!(unix) && actual != raw) {
        return Err(PATH.into());
    }
    Ok((f, pins))
}
fn validate(base: &Path, path: &Path) -> Result<()> {
    let raw = path.to_str().ok_or(PATH)?;
    let lower = raw.to_lowercase();
    let home = base
        .parent()
        .filter(|p| p.file_name().is_some_and(|n| n == ".native-v1"))
        .and_then(Path::parent)
        .unwrap_or(base);
    let reserved = home.to_str().ok_or(PATH)?.to_lowercase();
    if !path.is_absolute()
        || raw.len() > 1024
        || raw.chars().any(hidden)
        || raw.contains([
            '~',
            '?',
            '*',
            if cfg!(windows) { '/' } else { '\\' },
            '<',
            '>',
            '"',
            '|',
        ])
        || Path::new(&lower).starts_with(&reserved)
        || dd_pty::looks_secret(raw)
    {
        return Err(PATH.into());
    }
    for p in lower.split(std::path::MAIN_SEPARATOR).skip(1) {
        let stem = p.split('.').next().unwrap_or_default().trim();
        if p.starts_with(".env")
            || matches!(
                p,
                ".git"
                    | ".hg"
                    | ".svn"
                    | ".aws"
                    | ".ssh"
                    | ".gnupg"
                    | ".azure"
                    | ".kube"
                    | ".daydream-m9"
                    | ".native-v1"
                    | "agentcanvas-ownership"
                    | "credentials"
                    | "secrets"
                    | "node_modules"
            )
            || matches!(
                stem,
                "con"
                    | "prn"
                    | "nul"
                    | "aux"
                    | "conin$"
                    | "conout$"
                    | "auth"
                    | "passwd"
                    | "passwords"
                    | "secret"
                    | "secrets"
                    | "credentials"
                    | "token"
                    | "tokens"
            )
            || (stem.chars().count() == 4 && (stem.starts_with("com") || stem.starts_with("lpt")))
        {
            return Err(PATH.into());
        }
    }
    Ok(())
}
fn inspect(base: &Path, path: &Path) -> Result<Source> {
    validate(base, path)?;
    let lower = path.to_str().ok_or(PATH)?.to_lowercase();
    let file = lower.rsplit(std::path::MAIN_SEPARATOR).next().ok_or(PATH)?;
    let settings = matches!(file, "settings.json" | "settings.local.json");
    let ext = file.rsplit_once('.').ok_or(PATH)?.1;
    let hook = settings
        || file == "hooks.json"
        || file.ends_with(".hooks.json")
        || matches!(
            ext,
            "ps1" | "cmd" | "bat" | "sh" | "py" | "js" | "mjs" | "cjs"
        );
    if !hook && !matches!(ext, "md" | "mdx" | "txt" | "rst") {
        return Err("RESOURCE_TEXT_ONLY".into());
    }
    let (f, _pins) = plain(path, LIMIT)?;
    let mut bytes = vec![];
    f.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| PATH)?;
    if bytes.len() as u64 > LIMIT {
        return Err(PATH.into());
    }
    let digest = ntfs::digest(&bytes).map_err(|_| PATH)?;
    let input = std::str::from_utf8(&bytes).map_err(|_| BAD)?;
    let input = input.strip_prefix('\u{feff}').unwrap_or(input);
    let text = if settings {
        // Never expose settings outside the explicitly requested hook section.
        let doc: serde_json::Value = serde_json::from_str(input).map_err(|_| BAD)?;
        let hooks = doc
            .get("hooks")
            .filter(|h| h.is_object() || h.is_array())
            .ok_or("NO_HOOKS")?;
        serde_json::to_string_pretty(hooks).map_err(|_| BAD)?
    } else {
        input.to_owned()
    };
    if text.trim().is_empty()
        || text.len() as u64 > LIMIT
        || text.chars().any(hidden)
        || text.replace("\r\n", "\n").contains('\r')
    {
        return Err(BAD.into());
    }
    if dd_pty::looks_secret(&text) || text.to_ascii_lowercase().contains("authorization:") {
        return Err(PRIVATE.into());
    }
    Ok(Source { digest, text, hook })
}
fn catalog(base: &Path) -> Result<Vec<Entry>> {
    let p = base.join("resources.json");
    match fs::symlink_metadata(&p) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(_) => return Err(STORE.into()),
        Ok(_) => {}
    }
    let _pins = plain(&p, 1024 * 1024)?;
    let entries: Vec<Entry> = read_json(&p)?;
    if entries.len() > MAX {
        return Err(STORE.into());
    }
    for (i, e) in entries.iter().enumerate() {
        if !kind(&e.kind)
            || !name(&e.name)
            || !hash(&e.digest)
            || entries[..i]
                .iter()
                .any(|x| x.kind == e.kind && x.name == e.name)
        {
            return Err(STORE.into());
        }
    }
    Ok(entries)
}
fn approved(base: &Path, k: &str, key: &str) -> Result<Source> {
    let (id, pin) = key
        .split_once('@')
        .map_or((key, None), |(id, d)| (id, Some(d)));
    if !kind(k) || !name(id) || pin.is_some_and(|p| !hash(p)) {
        return Err(BAD.into());
    }
    let entry = catalog(base)?
        .into_iter()
        .find(|e| e.kind == k && e.name == id)
        .ok_or("RESOURCE_NOT_FOUND")?;
    if pin.is_some_and(|p| p != entry.digest) {
        return Err(CHANGED.into());
    }
    if entry.disabled {
        return Err("RESOURCE_DISABLED".into());
    }
    checked(base, &entry)
}
fn checked(base: &Path, entry: &Entry) -> Result<Source> {
    if let Some(pin) = &entry.plugin {
        pin.check(base, &entry.path)?;
    }
    if entry.managed {
        return versions::managed(base, entry);
    }
    let data = inspect(base, &entry.path)?;
    if data.digest != entry.digest || (entry.kind != "hook" && data.hook) {
        return Err(CHANGED.into());
    }
    Ok(data)
}
/// Bind the digest when the operator creates a workflow or bot. A replacement
/// under the same human-readable name cannot silently enter an earlier run.
pub fn binding(base: &Path, k: &str, key: &str) -> Result<String> {
    let data = approved(base, k, key)?;
    Ok(format!(
        "{}@{}",
        key.split('@').next().ok_or(BAD)?,
        data.digest
    ))
}
/// Only opt-in local model input. Hook inspection is a separate PC command.
pub fn resolve(base: &Path, k: &str, key: &str) -> Result<String> {
    if !matches!(k, "skill" | "context") {
        return Err("HOOK_INSPECTION_ONLY".into());
    }
    Ok(approved(base, k, key)?.text)
}
/// Mixed workflows only release explicitly reviewed results. As a second
/// check, reject verbatim local material echoed by a result, answer, or file.
/// This is deliberately not a classifier for summaries or derived code.
pub(crate) fn guard_handoff(base: &Path, flow: &crate::flow::Flow, task: &str) -> Result<()> {
    let root = flow.files()?.0;
    let mut seen = std::collections::BTreeSet::new();
    for node in &flow.nodes {
        for (field, kind) in [
            ("skills", "skill"),
            ("contexts", "context"),
            ("memoryIds", "memory"),
        ] {
            for value in node.config[field].as_array().into_iter().flatten() {
                let key = value.as_str().ok_or("INVALID_RESOURCE")?;
                if !seen.insert((kind, key)) {
                    continue;
                }
                let content = if kind == "memory" {
                    memory::resolve(base, &root, key)?.text
                } else {
                    resolve(base, kind, key)?
                };
                let plain = content.trim();
                if plain.is_empty() {
                    continue;
                }
                let quoted = serde_json::to_string(plain).map_err(|_| BAD)?;
                let escaped = &quoted[1..quoted.len() - 1];
                if task.contains(plain)
                    || task.contains(escaped)
                    || (plain.contains(['\n', '\r'])
                        && task
                            .replace("\r\n", "\n")
                            .replace('\r', "\n")
                            .contains(&plain.replace("\r\n", "\n").replace('\r', "\n")))
                {
                    return Err("LOCAL_MATERIAL_IN_HANDOFF".into());
                }
            }
        }
    }
    Ok(())
}
pub fn script(base: &Path, key: &str) -> Result<(String, String)> {
    let data = approved(base, "hook", key)?;
    let id = key.split('@').next().ok_or(BAD)?;
    let entry = catalog(base)?
        .into_iter()
        .find(|e| e.name == id && e.kind == "hook" && e.digest == data.digest)
        .ok_or(CHANGED)?;
    let ext = entry
        .path
        .extension()
        .and_then(|x| x.to_str())
        .ok_or(PATH)?
        .to_ascii_lowercase();
    if !data.hook || ext == "json" {
        return Err("HOOK_SETTINGS_INSPECTION_ONLY".into());
    }
    Ok((ext, data.text))
}
pub fn command(base: &Path, op: &str, args: &[&str]) -> Result<String> {
    if op != "resource" {
        return Err(BAD.into());
    }
    match args{
        ["pins",project]=>memory::list(base,Path::new(project)),
        ["versions"|"approve-current"|"restore",..]=>versions::command(base,args),
        ["roots"|"root-add"|"root-remove",..]=>versions::root_change(base,args),
        ["discover"]|["discover",_]|["bundles"]|["bundles",_]=>discover::with_roots(args.get(1).copied(),args[0]=="bundles",&versions::roots(base)?),
        ["bundle",path]=>plugin::list(base,Path::new(path)),
        [mode @ ("disable"|"enable"|"audit"),k,key]=>plugin::permission(base,mode,k,key),
        ["inspect",path]=>{
            let source=inspect(base,Path::new(path))?;
            Ok(format!("{}\n{}",source.digest,source.text))
        }
        ["show",k,id]=>Ok(approved(base,k,id)?.text),
        ["list"]|["list",_]=>{
            let filter=args.get(1).copied();
            if filter.is_some_and(|k|!kind(k)){return Err(BAD.into())}
            let rows=catalog(base)?.into_iter().filter(|e|filter.is_none_or(|k|k==e.kind)).map(|e|{
                let status=if e.disabled{"disabled"}else if checked(base,&e).is_ok(){
                    if e.kind=="hook"{if e.path.extension().is_some_and(|x|x.eq_ignore_ascii_case("json")){"inspect-only"}else{"approval-required"}}else{"approved"}
                }else{"review-required"};
                format!("{}\t{}\t{}\t{status}",e.kind,e.name,e.digest)
            }).collect::<Vec<_>>();
            Ok(rows.join("\n"))
        }
        ["add",k,id,path,digest]|["plugin-add",k,id,path,digest,_,_] if kind(k)&&name(id)&&hash(digest)=>{
            let mut entries=catalog(base)?;
            if entries.len()>=MAX{return Err("RESOURCE_LIMIT".into())}
            if entries.iter().any(|e|e.kind==*k&&e.name==*id){return Err("RESOURCE_EXISTS".into())}
            let plugin=if let [_,_,_,_,_,manifest,pin]=args {
                Some(plugin::Pin::review(base, Path::new(manifest),pin,k,Path::new(path))?)
            }else{None};
            let data=inspect(base,Path::new(path))?;
            if data.hook&&*k!="hook"{return Err("HOOK_INSPECTION_ONLY".into())}
            if !data.digest.eq_ignore_ascii_case(digest){return Err(CHANGED.into())}
            let key=format!("{id}@{}",data.digest);
            let entry=Entry{kind:k.to_string(),name:id.to_string(),path:PathBuf::from(path),digest:data.digest.clone(),disabled:false,plugin,managed:false};
            versions::remember(base,&entry,&data)?;
            entries.push(entry);
            save(&base.join("resources.json"),&entries)?;
            Ok(key)
        }
        ["remove",k,id] if kind(k)&&name(id)=>{
            let mut entries=catalog(base)?;
            let i=entries.iter().position(|e|e.kind==*k&&e.name==*id).ok_or("RESOURCE_NOT_FOUND")?;
            let old=entries.remove(i);
            save(&base.join("resources.json"),&entries)?;
            versions::forget(base,&old)?;
            Ok("OK".into())
        }
        _=>Err("resource discover|bundles [PROJECT] | bundle FILE | list [KIND] | inspect PATH | add KIND NAME PATH SHA256 | plugin-add KIND NAME PATH SHA256 MANIFEST SHA256 | show KIND NAME | audit|enable|disable KIND NAME@SHA256 | remove KIND NAME".into()),
    }
}
