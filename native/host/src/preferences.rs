//! Reusable desktop settings, local to one profile. Only explicit settings
//! and pinned material IDs survive; no authorization, file path or run state.
use crate::{Result, read_json, save};
use serde::{Deserialize, Serialize};
use serde_json::json;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, path::Path};

const BAD: &str =
    "공유 설정을 확인하세요. 비밀값, 경로 또는 허용되지 않은 설정은 저장할 수 없습니다.";
const STALE: &str = "설정 버전이나 기본값이 변경되었습니다. 목록을 다시 열어 주세요.";

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Config {
    context: String,
    provider: String,
    model: String,
    refs: [Vec<String>; 3],
}
#[derive(Serialize, Deserialize)]
struct Revision {
    name: String,
    version: usize,
    digest: String,
    config: Config,
}
#[derive(Default, Serialize, Deserialize)]
struct Book {
    rows: Vec<Revision>,
    bound: BTreeMap<String, String>,
}
fn hash(data: &str) -> String {
    format!("{:x}", Sha256::digest(data.as_bytes()))
}
fn fingerprint(name: &str, version: usize, cfg: &Config) -> String {
    hash(&json!([name, version, cfg]).to_string())
}
fn scope(layer: &str, key: &str) -> Result<String> {
    if key.trim().is_empty() || key.len() > 8192 {
        return Err(BAD.into());
    }
    Ok(match layer {
        "project" => hash(&format!(
            "project/{}",
            if cfg!(windows) {
                key.trim_end_matches(['\\', '/']).to_lowercase()
            } else {
                key.trim_end_matches('/').to_owned()
            }
        )),
        "recipe" => hash(&format!("recipe/{}", key.trim())),
        _ => return Err(BAD.into()),
    })
}
impl Book {
    fn apply(&mut self, args: &[&str]) -> Result<String> {
        let entry = |digest: &str| -> Result<&Revision> {
            let row = self.rows.iter().find(|r| r.digest == digest).ok_or(STALE)?;
            if fingerprint(&row.name, row.version, &row.config) != digest {
                return Err(STALE.into());
            }
            Ok(row)
        };
        match args {
            ["list", dir, recipe] => {
                let mut rows = vec![];
                for row in self.rows.iter().rev() {
                    entry(&row.digest)?;
                    rows.push(json!({"name":row.name,"version":row.version,"digest":row.digest}))
                }
                let binding = |layer: &str, key: &str| {
                    scope(layer, key)
                        .ok()
                        .and_then(|k| self.bound.get(&k))
                        .cloned()
                        .unwrap_or_default()
                };
                Ok(json!({"rows":rows,"project":binding("project",dir),"recipe":binding("recipe",recipe)}).to_string())
            }
            ["show", digest] => serde_json::to_string(entry(digest)?).map_err(|_| BAD.into()),
            ["publish", name, raw] => {
                if self.rows.len() >= 256
                    || name.trim().is_empty()
                    || name.chars().count() > 64
                    || name.chars().any(char::is_control)
                    || raw.len() > 65536
                    || dd_pty::looks_secret(name)
                {
                    return Err(BAD.into());
                }
                let cfg: Config = serde_json::from_str(raw).map_err(|_| BAD)?;
                if cfg.context.len() > 16384
                    || cfg.context.contains('\0')
                    || dd_pty::looks_secret(&cfg.context)
                    || cfg.model.len() > 256
                    || cfg.model.chars().any(char::is_control)
                    || dd_pty::looks_secret(&cfg.model)
                    || !(cfg.provider.is_empty()
                        || matches!(
                            cfg.provider.as_str(),
                            "ollama" | "lmstudio" | "codex" | "claude" | "gemini" | "antigravity"
                        )
                        || crate::direct::supported(&cfg.provider))
                    || cfg.provider.is_empty() != cfg.model.is_empty()
                    || cfg.refs.iter().any(|v| {
                        v.len() > 16
                            || v.iter().any(|s| {
                                !s.split_once('@').is_some_and(|(k, d)| {
                                    !k.is_empty()
                                        && k.len() <= 80
                                        && k.chars()
                                            .all(|c| c.is_alphanumeric() || "._-".contains(c))
                                        && d.len() == 64
                                        && d.bytes().all(|b| b.is_ascii_hexdigit())
                                })
                            })
                    })
                {
                    return Err(BAD.into());
                }
                let version = 1 + self.rows.iter().filter(|r| r.name == *name).count();
                let digest = fingerprint(name, version, &cfg);
                self.rows.push(Revision {
                    name: name.to_string(),
                    version,
                    digest: digest.clone(),
                    config: cfg,
                });
                Ok(digest)
            }
            ["bind", layer, key, old, next] => {
                let k = scope(layer, key)?;
                if self.bound.get(&k).map_or("", String::as_str) != *old {
                    return Err(STALE.into());
                }
                if next.is_empty() {
                    self.bound.remove(&k);
                } else {
                    entry(next)?;
                    self.bound.insert(k, next.to_string());
                }
                Ok(String::new())
            }
            _ => Err(BAD.into()),
        }
    }
}
pub(super) fn command(base: &Path, args: &[&str]) -> Result<String> {
    let path = base.join("settings-versions.json");
    let mut book: Book = if path.try_exists().map_err(|_| BAD)? {
        read_json(&path)?
    } else {
        Book::default()
    };
    let answer = book.apply(args)?;
    if matches!(args.first(), Some(&"publish" | &"bind")) {
        save(&path, &book)?
    }
    Ok(answer)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn project_scope_uses_platform_case_rules() {
        assert_eq!(
            scope("project", "/work/Repo"),
            scope("project", "/work/Repo/")
        );
        assert_eq!(
            scope("project", "/work/Repo") == scope("project", "/work/repo"),
            cfg!(windows)
        );
    }
    #[test]
    fn settings_pins_are_explicit_scoped_and_immutable() {
        let mut book = Book::default();
        let input=json!({"provider":"ollama","model":"sample","context":"instructions","refs":[[],[],[]]}).to_string();
        let a = book.apply(&["publish", "팀", &input]).unwrap();
        book.apply(&["bind", "project", "folder", "", &a]).unwrap();
        let b = book.apply(&["publish", "팀", &input]).unwrap();
        assert_ne!(a, b);
        assert!(book.apply(&["bind", "project", "folder", "", &b]).is_err());
        assert!(book.apply(&["bind", "recipe", "folder", "", &b]).is_ok());
        book.apply(&["bind", "project", "folder", &a, ""]).unwrap();
        book.rows[0].config.model = "changed".into();
        assert!(book.apply(&["show", &a]).is_err());
    }
}
