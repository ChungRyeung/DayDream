//! Local shortcuts bind a folder ID, a saved canvas version, and an optional run/node.
//! Opening a shortcut never launches a terminal or sends a prompt.
use super::*;
const PROJECT: &str = "PROJECT_SHORTCUT";
#[derive(Serialize, Deserialize, Default, Clone)]
struct Bookmark {
    path: String,
    identity: String,
    version: String,
    run: String,
    node: String,
}
fn identity(dir: &str) -> Result<String> {
    if dir.len() > 4096 || dir.chars().any(char::is_control) {
        return Err(PROJECT.into());
    }
    let (key, _pins) = dd_owner::ntfs::pin_parent(
        Path::new(dir)
            .join(".daydream-project")
            .to_str()
            .ok_or(PROJECT)?,
    )
    .map_err(|_| PROJECT)?;
    Ok(key)
}
pub(super) fn folder(dir: &str) -> Result<String> {
    let normalized = dir.replace('/', std::path::MAIN_SEPARATOR_STR);
    let key = identity(&normalized)?;
    let path = fs::canonicalize(&normalized).map_err(|_| PROJECT)?;
    let canonical = crate::canonical_text(&path).ok_or(PROJECT)?;
    if identity(canonical)? != key {
        return Err("FOLDER_CHANGED".into());
    }
    Ok(canonical.into())
}
fn stamp(row: &Bookmark) -> Result<String> {
    digest(&serde_json::to_vec(row).map_err(|_| PROJECT)?)
}
impl Core {
    pub(super) fn projects(&self, fields: &[&str]) -> Result<String> {
        let path = self.dir.join("project-shortcuts.json");
        let mut rows: Vec<Bookmark> = if path.try_exists().map_err(|_| PROJECT)? {
            read_json(&path)?
        } else {
            vec![]
        };
        if rows.len() > 24 {
            return Err(PROJECT.into());
        }
        let find = |key: &str| {
            rows.iter()
                .position(|row| stamp(row).is_ok_and(|s| s == key))
                .ok_or("SHORTCUT_EXPIRED")
        };
        let mut changed = true;
        match fields {
            [] => changed = false,
            ["forget", key] => {
                rows.remove(find(key)?);
            }
            ["get", key] => {
                let row = &rows[find(key)?];
                if row.identity != identity(&row.path)? {
                    return Err("FOLDER_CHANGED".into());
                }
                if !row.run.is_empty()
                    && let Some(r) = self.runs.get(&row.run)
                    && check_visible(r).is_ok()
                    && r.workspace().root() == Path::new(&row.path)
                    && r.flow().idx(&row.node).is_ok()
                {
                    return Ok(format!(
                        "{}\t{}\t{}\t{}",
                        row.path, row.version, row.run, row.node
                    ));
                }
                return Ok(format!("{}\t{}\t-\t-", row.path, row.version));
            }
            ["folder", dir] | ["folder", dir, _] | ["pin", dir, _] => {
                let (loc, pin) = if fields[0] == "pin" {
                    let r = self.runs.get(*dir).ok_or("RUN_NOT_FOUND")?;
                    check_visible(r)?;
                    r.flow().idx(fields[2])?;
                    (r.workspace().root().to_str().ok_or(PROJECT)?, true)
                } else {
                    (*dir, false)
                };
                let path = folder(loc)?;
                let id = identity(&path)?;
                let mut row = if let Some(i) = rows.iter().position(|p| p.identity == id) {
                    rows.remove(i)
                } else {
                    if rows.len() == 24 {
                        return Err("PROJECT_LIMIT".into());
                    }
                    Bookmark::default()
                };
                if pin {
                    row.run = (*dir).into();
                    row.node = fields[2].into()
                } else if let Some(&version) = fields.get(2) {
                    if version.is_empty()
                        || version.len() > 30
                        || !version.bytes().all(|b| b.is_ascii_digit())
                    {
                        return Err("INVALID_VERSION".into());
                    }
                    row.version = version.into()
                }
                row.path = path;
                row.identity = id;
                rows.insert(0, row);
            }
            _ => return Err(PROJECT.into()),
        }
        if changed {
            save(&path, &rows)?
        }
        let mut report = vec![];
        for b in rows {
            let key = stamp(&b)?;
            let title = match self.runs.get(&b.run).filter(|r| check_visible(r).is_ok()) {
                Some(r) => format!("{} · {}", one(&r.flow().name), b.node),
                None => String::new(),
            };
            let pin = if b.version.is_empty() {
                String::new()
            } else {
                format!("기본 팀 {}", b.version)
            };
            report.push(format!("{key}\t{}\t{title}\t{pin}", b.path))
        }
        Ok(report.join("\n"))
    }
}
