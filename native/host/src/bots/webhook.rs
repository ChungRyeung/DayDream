//! Authenticate the raw request, then reduce it to immutable identities.
//! No text, title, URL, ref or command from the delivery enters a workflow.
use super::*;
use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::{Digest, Sha256};

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub(crate) struct Source {
    pub event: String,
    pub repo: String,
    pub(super) repository: String,
    pub(super) actor: String,
}

fn uuid(s: &str) -> bool {
    let s = s
        .strip_prefix('{')
        .and_then(|s| s.strip_suffix('}'))
        .unwrap_or(s);
    s.len() == 36
        && s.bytes().enumerate().all(|(i, b)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                b == b'-'
            } else {
                b.is_ascii_hexdigit()
            }
        })
}
fn number(s: &str) -> bool {
    s.parse::<u64>().is_ok_and(|x| x > 0 && x.to_string() == s)
}
impl Source {
    pub(super) fn parse(args: &[&str]) -> Result<Option<Self>> {
        if args == ["off"] {
            return Ok(None);
        }
        let [event, repo, repository, actor] = args else {
            return Err("HOOK_FIELDS".into());
        };
        let parts = repo.split('/').collect::<Vec<_>>();
        if parts.len() != 2
            || parts.iter().any(|p| {
                p.is_empty()
                    || matches!(*p, "." | "..")
                    || p.len() > 100
                    || !p
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
            })
            || dd_pty::looks_secret(repo)
        {
            return Err("HOOK_REPO".into());
        }
        let valid = match *event {
            "issue_comment" | "issue_opened" | "pull_opened" | "workflow_failure" => {
                number(repository) && number(actor)
            }
            "bitbucket_pr" => uuid(repository) && uuid(actor),
            _ => false,
        };
        if !valid {
            return Err("HOOK_IDENTITY".into());
        }
        Ok(Some(Self {
            event: event.to_string(),
            repo: repo.to_ascii_lowercase(),
            repository: repository.trim_matches(['{', '}']).to_ascii_lowercase(),
            actor: actor.trim_matches(['{', '}']).to_ascii_lowercase(),
        }))
    }
}
struct Event {
    source: Source,
    id: String,
}
fn id(value: &Value) -> Option<String> {
    value["id"]
        .as_u64()
        .filter(|x| *x > 0)
        .map(|x| x.to_string())
}
fn timely(timestamp: &Value, now: u64) -> bool {
    timestamp
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok())
        .is_some_and(|date| date.timestamp().abs_diff(now as i64) <= 300)
}
fn github(kind: &str, v: &Value, now: u64) -> Option<Event> {
    let repo = v["repository"]["full_name"].as_str()?;
    let repository = id(&v["repository"])?;
    let actor = id(&v["sender"])?;
    let (event, key) = match (kind, v["action"].as_str()?) {
        ("workflow_run", "completed") => {
            let run = &v["workflow_run"];
            if run["conclusion"] != "failure"
                || id(&run["actor"])? != actor
                || id(&run["triggering_actor"])? != actor
                || id(&run["head_repository"])? != repository
                || id(&run["repository"])? != repository
                || !timely(&run["updated_at"], now)
            {
                return None;
            }
            (
                "workflow_failure",
                format!(
                    "{}:{}",
                    id(run)?,
                    run["run_attempt"].as_u64().filter(|x| *x > 0)?
                ),
            )
        }
        ("issues" | "pull_request", "opened") | ("issue_comment", "created") => {
            let pull = kind == "pull_request";
            let comment = kind == "issue_comment";
            let issue = &v[if pull { "pull_request" } else { "issue" }];
            let row = if comment { &v["comment"] } else { issue };
            let key = id(row)?;
            if id(&row["user"])? != actor || !timely(&row["created_at"], now) {
                return None;
            }
            if pull
                && (id(&row["head"]["repo"])? != repository
                    || id(&row["base"]["repo"])? != repository)
            {
                return None;
            }
            let page = if pull || (comment && issue.get("pull_request").is_some()) {
                "pull"
            } else {
                "issues"
            };
            let mut url = format!(
                "https://github.com/{repo}/{page}/{}",
                issue["number"].as_u64().filter(|x| *x > 0)?
            );
            if comment {
                url.push_str(&format!("#issuecomment-{key}"))
            }
            if row["html_url"] != url {
                return None;
            }
            (
                if pull {
                    "pull_opened"
                } else if comment {
                    "issue_comment"
                } else {
                    "issue_opened"
                },
                key,
            )
        }
        _ => return None,
    };
    Some(Event {
        source: Source::parse(&[event, repo, &repository, &actor]).ok()??,
        id: key,
    })
}
fn bitbucket(v: &Value, now: u64, approved: &Source) -> Option<Event> {
    let identity = |value: &Value| {
        value["uuid"]
            .as_str()
            .filter(|x| uuid(x))
            .map(|x| x.trim_matches(['{', '}']).to_ascii_lowercase())
    };
    let pr = &v["pullrequest"];
    if pr["state"] != "OPEN"
        || !timely(&pr["created_on"], now)
        || identity(&v["actor"])? != approved.actor
        || identity(&pr["author"])? != approved.actor
    {
        return None;
    }
    for repo in [
        &v["repository"],
        &pr["source"]["repository"],
        &pr["destination"]["repository"],
    ] {
        if identity(repo)? != approved.repository
            || !repo["full_name"]
                .as_str()?
                .eq_ignore_ascii_case(&approved.repo)
        {
            return None;
        }
    }
    Some(Event {
        source: approved.clone(),
        id: id(pr)?,
    })
}
fn signed(body: &[u8], header: &str, key: &str) -> bool {
    let Some(hex) = header.strip_prefix("sha256=") else {
        return false;
    };
    if key.trim().len() < 32
        || key.contains(['\r', '\n'])
        || hex.len() != 64
        || !hex.bytes().all(|b| b.is_ascii_hexdigit())
    {
        return false;
    }
    let mut tag = [0u8; 32];
    for (i, b) in tag.iter_mut().enumerate() {
        let Ok(x) = u8::from_str_radix(&hex[i * 2..i * 2 + 2], 16) else {
            return false;
        };
        *b = x
    }
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(key.as_bytes()) else {
        return false;
    };
    mac.update(body);
    mac.verify_slice(&tag).is_ok()
}
fn decode(req: &Request, now: u64) -> std::result::Result<Option<(String, Event)>, u16> {
    let h = |k: &str| req.headers.get(k).map(String::as_str).unwrap_or_default();
    if req.method != "POST"
        || req.headers.keys().any(|k| {
            k.starts_with("x-canvas")
                || k.starts_with("x-daydream")
                || matches!(
                    k.as_str(),
                    "cookie"
                        | "authorization"
                        | "origin"
                        | "x-csrf-token"
                        | "x-pair-claim"
                        | "content-encoding"
                )
        })
    {
        return Err(403);
    }
    let mime = h("content-type").to_ascii_lowercase();
    if !matches!(
        mime.replace(' ', "").as_str(),
        "application/json" | "application/json;charset=utf-8"
    ) {
        return Err(415);
    }
    if req.body.len() > 1_048_576 {
        return Err(413);
    }
    let env = |k: &str| std::env::var(k).unwrap_or_default();
    let bb = req.target == "/hooks/bitbucket";
    let key = env("AC_BOT_WEBHOOK_SECRET");
    let second = env("DAYDREAM_BITBUCKET_SECRET");
    if key == second {
        return Err(403);
    }
    let (delivery, kind) = if bb {
        if env("DAYDREAM_BITBUCKET_WEBHOOK") != "1"
            || !signed(&req.body, h("x-hub-signature"), &second)
        {
            return Err(401);
        }
        (h("x-request-uuid"), h("x-event-key"))
    } else {
        if req.target != "/hooks/github"
            || env("AC_BOT_WEBHOOK") != "1"
            || !signed(&req.body, h("x-hub-signature-256"), &key)
        {
            return Err(401);
        }
        (h("x-github-delivery"), h("x-github-event"))
    };
    if !uuid(delivery) {
        return Err(400);
    }
    if !bb && kind == "ping" {
        return Ok(None);
    }
    let value = serde_json::from_slice::<Value>(&req.body).map_err(|_| 400u16)?;
    let event = if bb {
        if kind != "pullrequest:created" {
            return Err(400);
        }
        let source = Source::parse(&[
            "bitbucket_pr",
            &env("DAYDREAM_BITBUCKET_REPO"),
            &env("DAYDREAM_BITBUCKET_REPOSITORY"),
            &env("DAYDREAM_BITBUCKET_ACTOR"),
        ])
        .ok()
        .flatten()
        .ok_or(403u16)?;
        bitbucket(&value, now, &source)
    } else {
        let action = value["action"].as_str().ok_or(400u16)?;
        let wanted = match kind {
            "issues" | "pull_request" => action == "opened",
            "issue_comment" => action == "created",
            "workflow_run" => {
                action == "completed" && value["workflow_run"]["conclusion"] == "failure"
            }
            _ => return Err(400),
        };
        if !wanted {
            return Ok(None);
        }
        github(kind, &value, now)
    }
    .ok_or(403u16)?;
    Ok(Some((delivery.to_ascii_lowercase(), event)))
}
type Claims = BTreeMap<String, u64>;
fn claim(rows: &mut Claims, now: u64, delivery: &str, event: &Event) -> Option<String> {
    rows.retain(|_, t| *t >= now);
    let key = format!(
        "{:x}",
        Sha256::digest(format!(
            "{}:{}:{}",
            event.source.event, event.source.repository, event.id
        ))
    );
    let delivery = delivery.trim_matches(['{', '}']);
    if rows.contains_key(&key) || rows.contains_key(delivery) || rows.len() >= 8192 {
        return None;
    }
    rows.insert(key.clone(), now + 660);
    rows.insert(delivery.to_string(), now + 660);
    Some(key)
}
impl Core {
    pub(crate) fn webhook(&mut self, req: &Request) -> u16 {
        let now = epoch();
        let (delivery, event) = match decode(req, now) {
            Err(status) => return status,
            Ok(None) => return 202,
            Ok(Some(v)) => v,
        };
        let names = self
            .bots
            .0
            .iter()
            .filter(|(_, b)| b.enabled && b.policy.hook.as_ref() == Some(&event.source))
            .map(|(name, _)| name.clone())
            .collect::<Vec<_>>();
        if names.is_empty() {
            return 202;
        }
        let file = self.dir.join("deliveries.json");
        let mut claims: Claims = match file.try_exists() {
            Ok(true) => match read_json(&file) {
                Ok(rows) => rows,
                Err(_) => return 503,
            },
            Ok(false) => BTreeMap::new(),
            _ => return 503,
        };
        let Some(key) = claim(&mut claims, now, &delivery, &event) else {
            return 202;
        };
        if save(&file, &claims).is_err() {
            return 503;
        }
        for name in names {
            if let Err(code) = self.bot_command(&["event", &name, &key]) {
                let mut store = self.bots.0.clone();
                if let Some(b) = store.get_mut(&name) {
                    let reason = if valid_id(&code) {
                        code.as_str()
                    } else {
                        "BOT_FAILED"
                    };
                    b.policy
                        .record(&format!("{} · {reason}", event.source.event));
                    if self.persist_bots(store).is_err() {
                        return 503;
                    }
                }
            }
        }
        202
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn signature_binds_exact_body() {
        let key = "a".repeat(32);
        let mut mac = Hmac::<Sha256>::new_from_slice(key.as_bytes()).unwrap();
        mac.update(b"{}");
        let signature = format!("sha256={:x}", mac.finalize().into_bytes());
        assert!(signed(b"{}", &signature, &key));
        assert!(!signed(b"{ }", &signature, &key));
        assert!(!signed(b"{}", &signature, "short"));
    }
    #[test]
    fn bitbucket_binds_both_repositories_and_author() {
        let repository = "{AA111111-1111-1111-8111-111111111111}";
        let actor = "{BB222222-2222-2222-8222-222222222222}";
        let source = Source::parse(&["bitbucket_pr", "demo/repo", repository, actor])
            .unwrap()
            .unwrap();
        let repo = serde_json::json!({"uuid":repository,"full_name":"DEMO/repo"});
        let user = serde_json::json!({"uuid":actor});
        let mut event = serde_json::json!({"repository":repo,"actor":user,"pullrequest":{
            "id":1,"author":user,"state":"OPEN","created_on":"2023-11-14T22:13:20Z",
            "source":{"repository":repo},"destination":{"repository":repo}
        }});
        assert!(bitbucket(&event, 1700000000, &source).is_some());
        event["pullrequest"]["source"]["repository"]["uuid"] = actor.into();
        assert!(bitbucket(&event, 1700000000, &source).is_none());
    }
    #[test]
    fn issue_requires_current_actor_and_persistent_event_and_delivery_claims() {
        let mut data = serde_json::json!({"action":"opened","repository":{"full_name":"demo/repo","id":1},"sender":{"id":2},
            "issue":{"id":3,"number":9,"user":{"id":2},"created_at":"2023-11-14T22:13:20Z","html_url":"https://github.com/demo/repo/issues/9"}});
        let now = 1700000000;
        let mut event = github("issues", &data, now).unwrap();
        assert!(github("issues", &data, now + 301).is_none());
        data["sender"]["id"] = 5.into();
        assert!(github("issues", &data, now).is_none());
        let mut claims = Claims::new();
        assert!(claim(&mut claims, now, "one", &event).is_some());
        let json = serde_json::to_vec(&claims).unwrap();
        let mut restored = serde_json::from_slice(&json).unwrap();
        assert!(claim(&mut restored, now + 1, "two", &event).is_none());
        event.id = "another".into();
        assert!(claim(&mut restored, now + 1, "one", &event).is_none());
    }
}
