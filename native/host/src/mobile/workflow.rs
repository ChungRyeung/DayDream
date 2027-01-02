//! A phone chooses an immutable PC-approved graph, never a path, program,
//! account, prompt override, model id or paid call. Child authority is
//! limited to local control and explicitly excludes apply and Undo.
use super::*;
use crate::{Core, Result};
pub(super) fn binding(core: &Core, id: &str) -> Result<String> {
    let r = core
        .runs
        .get(id)
        .filter(|r| r.remote_eligible())
        .ok_or("PC_ONLY")?;
    crate::sessions::require_open(r)?;
    if r.flow().nodes.iter().any(|n| {
        n.config["postTest"] == true
            || n.config["research"] == true
            || !matches!(n.field("advisor"), "" | "off")
    }) {
        return Err("PC_ONLY".into());
    }
    let raw =
        serde_json::to_vec(&(id, r.workspace().root_id(), r.flow())).map_err(|_| "PC_ONLY")?;
    dd_owner::ntfs::digest(&raw).map_err(|_| "PC_ONLY".into())
}
pub(super) fn run(core: &mut Core, op: &str, args: &[&str]) -> Result<String> {
    let [id, version, tail @ ..] = args else {
        return Err("PC_ONLY".into());
    };
    if binding(core, id)? != *version || core.ops.busy(id) || core.active() >= 16 {
        return Err("VERSION_CHANGED".into());
    }
    let source = core.runs.get(*id).ok_or("PC_ONLY")?;
    crate::review::guard_batch(&core.dir, source.workspace().root())?;
    if op == "mobile-new" && tail.is_empty() {
        return core.create(source.flow().clone(), String::new());
    }
    let node = tail
        .first()
        .copied()
        .filter(|s| crate::valid_id(s))
        .ok_or("NODE_REQUIRED")?;
    if !source
        .flow()
        .nodes
        .iter()
        .any(|n| n.id == node && matches!(n.kind.as_str(), "Agent" | "Check"))
    {
        return Err("NODE_REQUIRED".into());
    }
    let raw = json!({"mode":"compare","from":[node]}).to_string();
    match (op, tail) {
        ("mobile-plan", [_]) => {
            let preview: Value =
                serde_json::from_str(&core.replay(&[id, "preview", &raw])?).map_err(|_| "PLAN")?;
            let plan = &preview["plan"];
            Ok(json!({"seal":preview["seal"],"reuse":plan["reuse"],"rerun":plan["rerun"],"approval":plan["approval"]}).to_string())
        }
        ("mobile-branch", [_, seal]) => core.replay(&[id, "start", &raw, seal]),
        _ => Err("PC_ONLY".into()),
    }
}
pub(super) fn annotate(core: &mut Core, args: &[&str]) -> Result<String> {
    let [id, digest, path, anchor, text] = args else {
        return Err("LINE_REQUIRED".into());
    };
    let (side, line) = anchor.split_once(':').ok_or("LINE_REQUIRED")?;
    let r = core.runs.get(*id).ok_or("PC_ONLY")?;
    if r.state() != "review" || r.key() != *digest || r.workspace().preview()?.0 != r.checked() {
        return Err("STALE".into());
    }
    let changes = core.review_command(&["changes", id])?;
    let stamp = changes.lines().next().ok_or("STALE")?;
    core.review_command(&["annotate", id, stamp, path, side, line, text])
}
