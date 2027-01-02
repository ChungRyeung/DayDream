//! Declarative local plugin imports. A manifest may only nominate relative files.
//! No shell, environment interpolation, provider invocation or executable entry point.
use super::{discover::Inventory, *};
use serde_json::Value;

const MANIFEST: &str = "INVALID_PLUGIN_MANIFEST";
pub(super) const MANIFESTS: [&str; 5] = [
    "daydream-plugin.json",
    "plugin.json",
    ".claude-plugin/plugin.json",
    ".codex-plugin/plugin.json",
    "gemini-extension.json",
];
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Pin {
    path: PathBuf,
    digest: String,
}
fn root(path: &Path) -> Result<&Path> {
    let folder = path.parent().ok_or(MANIFEST)?;
    match path.file_name().and_then(|n| n.to_str()) {
        Some("plugin.json")
            if matches!(
                folder.file_name().and_then(|v| v.to_str()),
                Some(".claude-plugin" | ".codex-plugin")
            ) =>
        {
            folder.parent().ok_or_else(|| MANIFEST.into())
        }
        Some("daydream-plugin.json" | "plugin.json" | "gemini-extension.json") => Ok(folder),
        _ => Err(MANIFEST.into()),
    }
}
fn load(base: &Path, path: &Path) -> Result<(String, Vec<u8>)> {
    validate(base, path)?;
    let (file, _pins) = plain(path, LIMIT)?;
    let mut bytes = Vec::new();
    file.take(LIMIT + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| PATH)?;
    if bytes.len() as u64 > LIMIT {
        return Err(MANIFEST.into());
    }
    let digest = ntfs::digest(&bytes).map_err(|_| PATH)?;
    Ok((digest, bytes))
}

impl Pin {
    pub(super) fn check(&self, base: &Path, path: &Path) -> Result<()> {
        if !hash(&self.digest)
            || !path.starts_with(root(&self.path)?)
            || load(base, &self.path)?.0 != self.digest
        {
            return Err(CHANGED.into());
        }
        Ok(())
    }
    pub(super) fn review(
        base: &Path,
        manifest: &Path,
        digest: &str,
        k: &str,
        path: &Path,
    ) -> Result<Self> {
        if !hash(digest) {
            return Err(BAD.into());
        }
        let (pin, found) = members(base, manifest)?;
        let row = found
            .rows
            .get(&discover::path_key(path.to_str().ok_or(PATH)?))
            .ok_or(CHANGED)?;
        let mut fields = row.split('\t');
        if pin.digest != digest || fields.next() != Some(k) || fields.nth(2) != path.to_str() {
            return Err(CHANGED.into());
        }
        Ok(pin)
    }
}
/// Accept only bounded, ordinary relative path segments. Empty, custom roots,
/// URL schemes, traversal and command expressions are never resolved.
fn relative(root: &Path, raw: &str) -> Result<PathBuf> {
    let raw = raw
        .strip_prefix("./")
        .unwrap_or(raw)
        .trim_end_matches(['/', '\\']);
    let mut result = root.to_path_buf();
    for (len, part) in raw.split(['/', '\\']).enumerate() {
        if !name(part) || part.ends_with('.') || len >= 16 {
            return Err(MANIFEST.into());
        }
        result.push(part);
    }
    Ok(result)
}
fn include(
    inv: &mut Inventory,
    base: &Path,
    folder: &Path,
    section: &str,
    raw: &str,
    alias: Option<&str>,
) -> Result<()> {
    let path = relative(folder, raw)?;
    validate(base, &path)?;
    let file = path.file_name().and_then(|n| n.to_str()).ok_or(MANIFEST)?;
    let lower = file.to_ascii_lowercase();
    let is_text = matches!(
        lower.rsplit_once('.').map(|(_, e)| e),
        Some("md" | "mdx" | "txt" | "rst")
    );
    let (k, label) = match section {
        "skills" => ("skill", "플러그인 · 스킬"),
        "agents" => ("context", "플러그인 · 에이전트 문서"),
        "commands" => ("context", "플러그인 · 명령 문서"),
        "contexts" | "contextFileName" | "references" => ("context", "플러그인 · 참조 문서"),
        "hooks" => ("hook", "플러그인 · 훅"),
        _ => return Err(MANIFEST.into()),
    };
    let hook = lower == "hooks.json"
        || lower.ends_with(".hooks.json")
        || matches!(
            lower.rsplit_once('.').map(|(_, e)| e),
            Some("py" | "ps1" | "js" | "mjs" | "cjs" | "cmd" | "bat" | "sh")
        );
    if k == "hook" && hook || k != "hook" && is_text {
        let default = if lower == "skill.md" {
            path.parent()
                .and_then(|p| p.file_name())
                .and_then(|s| s.to_str())
                .unwrap_or(file)
        } else {
            file
        };
        let key = alias.unwrap_or(default);
        if !name(key) {
            return Err(MANIFEST.into());
        }
        inv.candidate(k, label, key, path.clone());
    } else if alias.is_none() && !file.contains('.') {
        match section {
            "skills" => {
                inv.candidate(k, label, file, path.join("SKILL.md"));
                inv.skills(label, &path)
            }
            "hooks" => inv.hooks(label, &path),
            _ => inv.documents(label, &path),
        }
    } else {
        return Err(MANIFEST.into());
    }
    Ok(())
}
fn members(base: &Path, path: &Path) -> Result<(Pin, Inventory)> {
    let folder = root(path)?;
    let (digest, raw) = load(base, path)?;
    let doc: Value = serde_json::from_slice(raw.strip_prefix(&[239, 187, 191]).unwrap_or(&raw))
        .map_err(|_| MANIFEST)?;
    if !doc.is_object() {
        return Err(MANIFEST.into());
    }
    let mut inv = Inventory::default();
    if let Some(entries) = doc.get("resources") {
        let entries = entries
            .as_array()
            .filter(|l| l.len() <= 128)
            .ok_or(MANIFEST)?;
        for item in entries {
            let section = match item["type"].as_str() {
                Some("skill") => "skills",
                Some("agent") => "agents",
                Some("command") => "commands",
                Some("hook") => "hooks",
                Some("context") => "contexts",
                _ => return Err(MANIFEST.into()),
            };
            let raw = item["path"].as_str().ok_or(MANIFEST)?;
            let alias = match item.get("name") {
                Some(v) => Some(v.as_str().filter(|s| name(s)).ok_or(MANIFEST)?),
                None => None,
            };
            include(&mut inv, base, folder, section, raw, alias)?;
        }
    }
    for field in [
        "skills",
        "agents",
        "commands",
        "contexts",
        "contextFileName",
        "references",
        "hooks",
    ] {
        match doc.get(field) {
            None if doc.get("resources").is_none()
                && matches!(field, "skills" | "agents" | "commands" | "hooks") =>
            {
                include(&mut inv, base, folder, field, field, None)?
            }
            Some(Value::String(s)) => include(&mut inv, base, folder, field, s, None)?,
            Some(Value::Array(entries)) => {
                if entries.len() > 128 {
                    return Err(MANIFEST.into());
                }
                for entry in entries {
                    if let Some(raw) = entry.as_str() {
                        include(&mut inv, base, folder, field, raw, None)?
                    }
                }
            }
            // E.g. inline hooks, MCP definitions or lifecycle commands are unsupported.
            _ => {}
        }
    }
    Ok((
        Pin {
            path: path.to_path_buf(),
            digest,
        },
        inv,
    ))
}
pub(super) fn list(base: &Path, path: &Path) -> Result<String> {
    let (p, found) = members(base, path)?;
    let mut rows = vec![p.digest];
    rows.extend(found.rows.into_values());
    if found.partial {
        rows.push("PARTIAL".into())
    }
    Ok(rows.join("\n"))
}
pub(super) fn permission(base: &Path, mode: &str, kind: &str, key: &str) -> Result<String> {
    let (id, digest) = key.split_once('@').ok_or(BAD)?;
    let mut entries = catalog(base)?;
    let entry = entries
        .iter_mut()
        .find(|e| e.kind == kind && e.name == id && e.digest == digest)
        .ok_or(CHANGED)?;
    match mode {
        "audit" => {
            let source = checked(base, entry)?;
            let origin = entry.plugin.as_ref().map_or(String::new(), |p| {
                format!("{}\n{}\n", p.path.display(), p.digest)
            });
            return Ok(format!(
                "{}{} \n\n{}",
                origin,
                entry.path.display(),
                source.text
            ));
        }
        "disable" if !entry.disabled => entry.disabled = true,
        "enable" if entry.disabled => {
            checked(base, entry)?;
            entry.disabled = false;
        }
        _ => return Err(CHANGED.into()),
    }
    save(&base.join("resources.json"), &entries)?;
    Ok("OK".into())
}
