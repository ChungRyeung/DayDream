//! Per-project pin picker. Store opaque references, never the pin text, in a
//! graph. Re-read on every model request so unpinning and expiry revoke access.
use super::*;
use crate::{epoch, flow::Flow};

const REVIEW: &str = "REVIEW_MEMORY";
const MAX_PINS: usize = 128;

#[derive(Deserialize)]
struct Origin {
    flow: Flow,
    #[serde(default)]
    bot: String,
}

#[derive(Deserialize, Default)]
#[serde(default)]
struct Session {
    lifecycle: String,
    pins: Vec<Pin>,
    exclude: Vec<String>,
}

#[derive(Deserialize)]
struct Pin {
    id: String,
    text: String,
    expires: u64,
}

#[derive(Serialize)]
pub(crate) struct ProjectPin {
    pub(crate) id: String,
    pub(crate) run: String,
    pub(crate) pin: String,
    pub(crate) expires: u64,
    pub(crate) roles: Vec<String>,
    pub(crate) text: String,
}
impl ProjectPin {
    pub(crate) fn check_role(&self, role: &str) -> Result<()> {
        if self.roles.is_empty() || self.roles.iter().any(|r| r == role) {
            Ok(())
        } else {
            Err("MEMORY_ROLE_REQUIRED".into())
        }
    }
}

fn nonce(id: &str) -> bool {
    id.len() == 32 && id.bytes().all(|b| b.is_ascii_hexdigit())
}

fn authorized(root: &Path) -> Result<()> {
    if !root.is_absolute() || !root.is_dir() {
        return Err("NO_PROJECT".into());
    }
    ntfs::pin_parent(root.join("daydream-pin").to_str().ok_or(PATH)?).map_err(|_| PATH)?;
    Ok(())
}

fn source(base: &Path, project: &Path, run: &str) -> Result<Vec<ProjectPin>> {
    if !nonce(run) {
        return Err(REVIEW.into());
    }
    let dir = base.join(run);
    let context = dir.join("context.json");
    if !context.try_exists().map_err(|_| REVIEW)? {
        return Ok(Vec::new());
    }
    let _guards = ntfs::pin_parent(context.to_str().ok_or(PATH)?).map_err(|_| PATH)?;
    let origin: Origin = read_json(&dir.join("run.json"))?;
    if !origin.bot.is_empty() || origin.flow.files()?.0 != project {
        return Ok(Vec::new());
    }
    let session: Session = read_json(&context)?;
    if !matches!(session.lifecycle.as_str(), "" | "open") || session.pins.len() > 16 {
        return Ok(Vec::new());
    }
    let now = epoch();
    Ok(session
        .pins
        .into_iter()
        .filter_map(|p| {
            let id = format!("{run}:{}", p.id);
            (nonce(&p.id)
                && (p.expires == 0 || p.expires > now)
                && !session
                    .exclude
                    .iter()
                    .any(|excluded| excluded == &id || excluded == &p.id)
                && !p.text.trim().is_empty()
                && p.text.len() <= 2048
                && !p.text.chars().any(hidden)
                && !dd_pty::looks_secret(&p.text))
            .then(|| ProjectPin {
                id,
                run: run.into(),
                pin: p.id,
                expires: p.expires,
                roles: vec![],
                text: p.text,
            })
        })
        .collect())
}

fn projects(base: &Path, project: &Path, filter: Option<&str>) -> Result<Vec<ProjectPin>> {
    authorized(project)?;
    let mut pins = Vec::new();
    for entry in fs::read_dir(base).map_err(|_| STORE)?.flatten() {
        if !entry.file_type().is_ok_and(|m| m.is_dir()) {
            continue;
        }
        let Some(run) = entry
            .file_name()
            .to_str()
            .map(str::to_owned)
            .filter(|n| nonce(n))
        else {
            continue;
        };
        let entries = source(base, project, &run);
        if let Ok(found) = entries {
            pins.extend(
                found
                    .into_iter()
                    .filter(|p| filter.is_none_or(|id| id == p.pin)),
            );
        }
        if pins.len() > MAX_PINS {
            return Err("PROJECT_PIN_LIMIT".into());
        }
    }
    pins.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(pins)
}

pub(super) fn list(base: &Path, project: &Path) -> Result<String> {
    let mut pins = projects(base, project, None)?;
    pins.extend(crate::decisions::pins(base, project)?);
    serde_json::to_string(&pins).map_err(|_| STORE.into())
}

pub(crate) fn resolve(base: &Path, project: &Path, key: &str) -> Result<ProjectPin> {
    if key.starts_with("decision:") {
        return crate::decisions::pins(base, project)?
            .into_iter()
            .find(|p| p.id == key)
            .ok_or(REVIEW.into());
    }
    let candidates = if let Some((run, pin)) = key.split_once(':') {
        if !nonce(run) || !nonce(pin) {
            return Err(REVIEW.into());
        }
        authorized(project)?;
        source(base, project, run)?
            .into_iter()
            .filter(|p| p.pin == pin)
            .collect()
    } else if nonce(key) {
        projects(base, project, Some(key))?
    } else {
        return Err(REVIEW.into());
    };
    let [pin]: [ProjectPin; 1] = candidates.try_into().map_err(|_| REVIEW)?;
    Ok(pin)
}
