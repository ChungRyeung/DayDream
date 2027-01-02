//! Explicit, bounded PC controls, never mounted on the phone listener.
//! The bearer and epoch change together at service restart. No request can
//! launch a model, send a terminal key, authorize a script or apply a patch.
use super::*;
use serde::{Deserialize, de::DeserializeOwned};

const INVALID: &str = "INVALID_REQUEST";
const STALE: &str = "STALE_DECISION";
const DENIED: &str = "PC_CONTROL_REQUIRED";
const LIMIT: usize = 4096;

#[derive(Default)]
pub(crate) struct Controls {
    // Do not retain answers or request bodies, even in memory.
    applied: HashMap<String, Receipt>,
}
#[derive(serde::Serialize, Deserialize)]
struct Receipt {
    status: String,
    digest: String,
    run: String,
    action: String,
    revision: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Preview {
    graph: Value,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Cancel {
    state_version: u64,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Retry {
    state_version: u64,
    role: String,
    plan_hash: Option<String>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Human {
    node: String,
    question_id: String,
    answer: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Live {
    action: String,
    revision: u64,
}
fn parse<T: DeserializeOwned>(req: &Request) -> Result<T> {
    serde_json::from_slice(&req.body).map_err(|_| INVALID.into())
}
fn run_action(target: &str) -> Option<(&str, &str)> {
    let (id, op) = target.strip_prefix("/api/runs/")?.split_once('/')?;
    (id.len() == 32
        && id.bytes().all(|x| x.is_ascii_hexdigit())
        && matches!(
            op,
            "live" | "cancel" | "human" | "pause" | "resume" | "retry/preview" | "retry"
        ))
    .then_some((id, op))
}
pub(crate) fn matches(target: &str) -> bool {
    matches!(target, "/api/flows/validate" | "/api/flows/plan") || run_action(target).is_some()
}
fn digest(data: &[u8]) -> Result<String> {
    dd_owner::ntfs::digest(data).map_err(|_| "DIGEST_UNAVAILABLE".into())
}
/// The monitor never returns the attempt key accepted by native CLI actions.
pub(super) fn question_id(id: &str, r: &Run, node: &str) -> Option<String> {
    if r.step_state(node).ok()? != "question" {
        return None;
    }
    let attempt = r.attempt(node).ok()?;
    let hash = digest(format!("answer\0{id}\0{node}\0{attempt}\0{}", r.live_revision()).as_bytes())
        .ok()?;
    Some(format!(
        "{}-{}-4{}-8{}-{}",
        &hash[..8],
        &hash[8..12],
        &hash[12..15],
        &hash[15..18],
        &hash[18..30]
    ))
}
fn preview(core: &Core, req: &Request) -> Result<Value> {
    if req.body.len() > 1024 * 1024 {
        return Err(LARGE.into());
    }
    let raw = parse::<Preview>(req)?.graph.to_string();
    // Validate and bind pinned materials exactly as start would, but never
    // create a run, copy the workspace or return prompts and paths.
    let mut flow = match expand::resolve(&core.dir, &core.profile, &raw) {
        Ok(flow) => flow,
        Err(_) => return Ok(json!({"allowed":false,"errors":["INVALID_OR_UNSUPPORTED_GRAPH"]})),
    };
    if flow.bind(&core.dir).is_err() {
        return Ok(json!({"allowed":false,"errors":["RESOURCE_REVIEW_REQUIRED"]}));
    }
    let mut result = json!({"allowed":true,"graphHash":digest(raw.as_bytes())?,
        "errors":[],"redacted":true,"requiresNativeStart":true});
    if req.target.ends_with("/plan") {
        result["graph"] = nodes_view(&flow);
    }
    Ok(result)
}
fn key(req: &Request) -> Result<String> {
    let k = req.headers.get("idempotency-key").ok_or(INVALID)?;
    if k.len() != 36
        || !k.bytes().enumerate().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == b'-',
            _ => c.is_ascii_hexdigit(),
        })
    {
        return Err(INVALID.into());
    }
    Ok(k.to_ascii_lowercase())
}
fn retry(r: &Run, id: &str, body: &Retry) -> Result<String> {
    sessions::require_open(r)?;
    let node = r
        .flow()
        .nodes
        .iter()
        .find(|n| n.id == body.role)
        .ok_or(STALE)?;
    if r.live_revision() != body.state_version
        || !r.bot().is_empty()
        || !r.can_control_team()
        || r.count() != 0
        || r.team_paused()
        || !matches!(node.kind.as_str(), "Agent" | "Check")
        || !matches!(r.step_state(&node.id)?, "failed" | "waiting")
    {
        return Err(STALE.into());
    }
    digest(
        format!(
            "prepare-retry\0{id}\0{}\0{}\0{}",
            node.id,
            body.state_version,
            r.attempt(&node.id)?
        )
        .as_bytes(),
    )
}
fn execute(core: &mut Core, id: &str, op: &str, req: &Request) -> Result<()> {
    let r = core.runs.get(id).ok_or(MISSING)?;
    sessions::require_open(r)?;
    if !r.bot().is_empty() || r.workspace().state() != "draft" || r.state() == "cancelled" {
        return Err(STALE.into());
    }
    match op {
        "pause" | "resume" => {
            let cmd = parse::<Cancel>(req)?;
            if cmd.state_version != r.live_revision() {
                return Err(STALE.into());
            }
            core.action(id, "team", &[op])?;
        }
        "retry" => {
            let cmd = parse::<Retry>(req)?;
            let plan = retry(r, id, &cmd)?;
            if cmd.plan_hash.as_deref() != Some(&plan) {
                return Err(STALE.into());
            }
            let attempt = r.attempt(&cmd.role)?.to_owned();
            core.action(id, "retry", &[&cmd.role, &attempt])?;
        }
        "cancel" => {
            if parse::<Cancel>(req)?.state_version != r.live_revision() {
                return Err(STALE.into());
            }
            core.action(id, "cancel", &[])?;
        }
        "live" => {
            let cmd = parse::<Live>(req)?;
            if !matches!(cmd.action.as_str(), "pause" | "resume") {
                return Err(INVALID.into());
            }
            if cmd.revision != r.live_revision() {
                return Err(STALE.into());
            }
            core.action(id, "team", &[&cmd.action])?;
        }
        "human" => {
            let cmd = parse::<Human>(req)?;
            let answer = cmd.answer.trim();
            if answer.is_empty()
                || answer.chars().count() > 1024
                || dd_pty::looks_secret(answer)
                || answer.chars().any(|c| {
                    c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
                })
            {
                return Err(INVALID.into());
            }
            if question_id(id, r, &cmd.node).as_ref() != Some(&cmd.question_id) {
                return Err(STALE.into());
            }
            let attempt = r.attempt(&cmd.node)?.to_owned();
            core.action(id, "answer", &[&cmd.node, answer, &attempt])?;
        }
        _ => return Err(MISSING.into()),
    }
    Ok(())
}
impl Controls {
    pub(crate) fn load(core: &Core) -> Result<Self> {
        let path = core.dir.join("control-receipts.json");
        if !path.try_exists().map_err(|_| STALE)? {
            return Ok(Self::default());
        }
        Ok(Self {
            applied: crate::read_json(&path)?,
        })
    }
    fn persist(&self, core: &Core) -> Result<()> {
        crate::save(&core.dir.join("control-receipts.json"), &self.applied)
    }
    pub(crate) fn receipt(&self, core: &Core, k: &str) -> Result<Value> {
        let receipt = self.applied.get(&k.to_ascii_lowercase()).ok_or(MISSING)?;
        let r = core.runs.get(&receipt.run).ok_or(MISSING)?;
        Ok(
            json!({"receipt":{"runId":receipt.run,"action":receipt.action,"stateVersion":receipt.revision,
            "status":receipt.status},"run":summary(&receipt.run,r,false),"redacted":true}),
        )
    }
    fn handle(&mut self, core: &mut Core, req: &Request, epoch: &str) -> Result<Value> {
        if !core.profile.valid() {
            return Err("PROFILE_CHANGED".into());
        }
        if matches!(
            req.target.as_str(),
            "/api/flows/plan" | "/api/flows/validate"
        ) {
            return preview(core, req);
        }
        let (id, op) = run_action(&req.target).ok_or(MISSING)?;
        if req.headers.get("x-daydream-control").map(String::as_str) != Some(epoch) {
            return Err(DENIED.into());
        }
        if req.body.len() > 16384 {
            return Err(LARGE.into());
        }
        if op == "retry/preview" {
            let cmd = parse::<Retry>(req)?;
            let plan = retry(core.runs.get(id).ok_or(MISSING)?, id, &cmd)?;
            return Ok(
                json!({"runId":id,"stateVersion":cmd.state_version,"role":cmd.role,"planHash":plan,
                "prepareOnly":true,"startsModel":false,"requiresNativeStart":true,"redacted":true}),
            );
        }
        let k = key(req)?;
        let hash = digest(&[req.target.as_bytes(), b"\0", &req.body].concat())?;
        match self.applied.get(&k) {
            Some(prev) if prev.digest != hash => return Err("IDEMPOTENCY_CONFLICT".into()),
            Some(prev) if prev.status != "completed" => return Err(STALE.into()),
            Some(_) => (), // Return current view, never replay a command.
            None if self.applied.len() >= LIMIT => return Err("CONTROL_LIMIT".into()),
            None => {
                self.applied.insert(
                    k.clone(),
                    Receipt {
                        status: "received".into(),
                        digest: hash,
                        run: id.into(),
                        action: op.into(),
                        revision: core.runs.get(id).ok_or(MISSING)?.live_revision(),
                    },
                );
                self.persist(core)?;
                let result = execute(core, id, op, req);
                let row = self.applied.get_mut(&k).ok_or(STALE)?;
                row.status = if result.is_ok() { "completed" } else { "error" }.into();
                row.revision = core.runs.get(id).ok_or(MISSING)?.live_revision();
                self.persist(core)?;
                result?;
            }
        }
        let r = core.runs.get(id).ok_or(MISSING)?;
        Ok(if matches!(op, "live" | "pause" | "resume") {
            live(id, r)
        } else if op == "retry" {
            let mut result = summary(id, r, false);
            result["prepareOnly"] = true.into();
            result["requiresNativeStart"] = true.into();
            result
        } else {
            summary(id, r, false)
        })
    }
    pub(crate) fn dispatch(&mut self, core: &mut Core, req: &Request, epoch: &str) -> Response {
        match self.handle(core, req, epoch) {
            Ok(v) => Response::json(v.to_string().into_bytes()),
            Err(e) => match e.as_str() {
                INVALID => Response::plain(400, INVALID),
                DENIED => Response::plain(403, DENIED),
                MISSING => Response::plain(404, MISSING),
                LARGE => Response::plain(413, LARGE),
                "CONTROL_LIMIT" => Response::plain(429, &e),
                "IDEMPOTENCY_CONFLICT" => Response::plain(409, &e),
                _ => Response::plain(409, STALE),
            },
        }
    }
}
