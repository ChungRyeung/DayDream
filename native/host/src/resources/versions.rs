//! Only reviewed skill text is archived. Restore selects a private immutable
//! copy; it does not modify the provider's files or grant permission to hooks.
use super::*;
use serde_json::json;
#[derive(Serialize, Deserialize)]
struct Version {
    digest: String,
    text: String,
    at: u64,
}
fn archive(base: &Path, entry: &Entry) -> Result<PathBuf> {
    let id = ntfs::digest(
        format!("{}\n{}\n{}", entry.kind, entry.name, entry.path.display()).as_bytes(),
    )
    .map_err(|_| BAD)?;
    Ok(base.join(format!("skill-{id}.json")))
}
fn verified(v: &Version) -> bool {
    !v.text.is_empty()
        && v.text.len() <= LIMIT as usize
        && !v.text.chars().any(hidden)
        && !dd_pty::looks_secret(&v.text)
        && !v.text.to_ascii_lowercase().contains("authorization:")
        && (ntfs::digest(v.text.as_bytes()).as_ref() == Ok(&v.digest)
            || ntfs::digest(format!("\u{feff}{}", v.text).as_bytes()).as_ref() == Ok(&v.digest))
}
fn load(base: &Path, entry: &Entry) -> Result<Vec<Version>> {
    if entry.kind != "skill" {
        return Err(BAD.into());
    }
    let path = archive(base, entry)?;
    if !path.try_exists().map_err(|_| STORE)? {
        return Ok(vec![]);
    }
    let _guard = plain(&path, 4 * 1024 * 1024)?;
    let list: Vec<Version> = read_json(&path)?;
    if list.len() > 12 || list.iter().any(|v| !verified(v)) {
        return Err(CHANGED.into());
    }
    Ok(list)
}
pub(super) fn remember(base: &Path, e: &Entry, data: &Source) -> Result<()> {
    if e.kind != "skill" {
        return Ok(());
    }
    let mut list = load(base, e)?;
    list.retain(|v| v.digest != data.digest);
    list.push(Version {
        digest: data.digest.clone(),
        text: data.text.clone(),
        at: crate::epoch(),
    });
    if list.len() > 12 {
        list.remove(0);
    }
    save(&archive(base, e)?, &list)
}
pub(super) fn forget(base: &Path, e: &Entry) -> Result<()> {
    if e.kind != "skill" {
        return Ok(());
    }
    let path = archive(base, e)?;
    if path.try_exists().map_err(|_| STORE)? {
        let _guard = plain(&path, 4 * 1024 * 1024)?;
        drop(_guard);
        fs::remove_file(path).map_err(|_| STORE)?;
    }
    Ok(())
}
pub(super) fn managed(base: &Path, e: &Entry) -> Result<Source> {
    let v = load(base, e)?
        .into_iter()
        .find(|v| v.digest == e.digest)
        .ok_or(CHANGED)?;
    Ok(Source {
        digest: v.digest,
        text: v.text,
        hook: false,
    })
}
fn path_valid(base: &Path, folder: &Path) -> Result<()> {
    let candidate = folder.join("SKILL.md");
    validate(base, &candidate)?;
    if folder.parent().is_none() || !folder.is_dir() {
        return Err(PATH.into());
    }
    let _pins = ntfs::pin_parent(candidate.to_str().ok_or(PATH)?).map_err(|_| PATH)?;
    Ok(())
}
pub(super) fn roots(base: &Path) -> Result<Vec<PathBuf>> {
    let p = base.join("resource-roots.json");
    if !p.try_exists().map_err(|_| STORE)? {
        return Ok(vec![]);
    }
    let _pin = plain(&p, 65536)?;
    let list: Vec<PathBuf> = read_json(&p)?;
    if list.len() > 16 || list.iter().any(|s| !s.is_absolute()) {
        return Err(STORE.into());
    }
    Ok(list)
}
pub(super) fn root_change(base: &Path, args: &[&str]) -> Result<String> {
    let mut list = roots(base)?;
    match args {
        ["roots"] => {}
        ["root-add", raw] => {
            let path = Path::new(raw);
            path_valid(base, path)?;
            if list.len() >= 16
                || list.iter().any(|p| {
                    discover::path_key(p.to_str().unwrap_or("")) == discover::path_key(raw)
                })
            {
                return Err("ROOT_DUPLICATE_OR_LIMIT".into());
            }
            list.push(path.to_path_buf());
        }
        ["root-remove", raw] => list.retain(|p| p != Path::new(raw)),
        _ => return Err(BAD.into()),
    }
    if args[0] != "roots" {
        save(&base.join("resource-roots.json"), &list)?;
    }
    serde_json::to_string(&list).map_err(|_| STORE.into())
}
pub(super) fn command(base: &Path, args: &[&str]) -> Result<String> {
    let [op, key, rest @ ..] = args else {
        return Err(BAD.into());
    };
    let (id, pin) = key.split_once('@').ok_or(BAD)?;
    let mut entries = catalog(base)?;
    let i = entries
        .iter()
        .position(|e| e.kind == "skill" && e.name == id && e.digest == pin)
        .ok_or(CHANGED)?;
    let e = &entries[i];
    if e.disabled {
        return Err("RESOURCE_DISABLED".into());
    }
    if let Some(p) = &e.plugin {
        p.check(base, &e.path)?;
    }
    let current = inspect(base, &e.path).ok().filter(|v| !v.hook);
    match (*op, rest) {
        ("versions", []) | ("versions", [_]) => {
            let list = load(base, e)?;
            let selected = rest.first().copied().unwrap_or(&e.digest);
            let chosen = list.iter().find(|v| v.digest == selected);
            let rows = list
                .iter()
                .rev()
                .map(|v| json!({"digest":v.digest,"at":v.at}))
                .collect::<Vec<_>>();
            let collisions = entries
                .iter()
                .filter(|x| {
                    x.kind == "skill"
                        && x.name != e.name
                        && (x.path == e.path
                            || x.name.eq_ignore_ascii_case(&e.name)
                            || x.digest == e.digest)
                })
                .map(|x| &x.name)
                .collect::<Vec<_>>();
            let version = json!({"source":e.path,"key":key,"managed":e.managed,"plugin":e.plugin.is_some(),"versions":rows,"conflicts":collisions,
                "selected":chosen.map(|v|&v.digest),"copy":chosen.map(|v|&v.text),
                "original":current.as_ref().map(|s|&s.text),"digest":current.as_ref().map(|s|&s.digest)});
            Ok(version.to_string())
        }
        ("approve-current", [digest]) => {
            let data = current.filter(|v| v.digest == *digest).ok_or(CHANGED)?;
            remember(base, e, &data)?;
            entries[i].managed = false;
            entries[i].digest = data.digest;
            save(&base.join("resources.json"), &entries)?;
            Ok(format!("{id}@{digest}"))
        }
        ("restore", [digest]) => {
            if !load(base, e)?.iter().any(|v| v.digest == *digest) {
                return Err(CHANGED.into());
            }
            entries[i].managed = true;
            entries[i].digest = digest.to_string();
            save(&base.join("resources.json"), &entries)?;
            Ok(format!("{id}@{digest}"))
        }
        _ => Err(BAD.into()),
    }
}
