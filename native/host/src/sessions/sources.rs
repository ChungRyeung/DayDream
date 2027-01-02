//! PC turn planner. Keep references and source digests in the new session.
//! Do not embed private transcripts in a reusable workflow or in a prompt
//! shared by other roles. Dereference and recheck them at each handoff.
use super::*;
use std::collections::BTreeSet;
const BAD: &str = "CONTEXT_SOURCE_UNAVAILABLE";
const STALE: &str = "CONTEXT_REVIEW_CHANGED";
const LIMIT: &str = "CONTEXT_LIMIT";

#[derive(Serialize, Deserialize, Clone)]
pub(super) struct Item {
    source: String,
    target: String,
    stamp: String,
    mode: String,
}
struct Source {
    id: String,
    title: String,
    body: String,
    stamp: String,
    roles: Vec<String>,
}
fn hash(text: &str) -> Result<String> {
    dd_owner::ntfs::digest(text.as_bytes()).map_err(|_| BAD.into())
}
fn normalized(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}
fn summarized(text: &str) -> String {
    let plain = normalized(text);
    if plain.chars().count() <= 480 {
        return plain;
    }
    format!("{}…", plain.chars().take(479).collect::<String>())
}
fn valid_id32(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn base(r: &Run) -> Result<&Path> {
    r.folder().parent().ok_or(BAD.into())
}
fn source(
    id: String,
    title: String,
    body: &str,
    flow: &Flow,
    roles: &[String],
    identity: &str,
) -> Result<Source> {
    let body = text(body, 131072)?;
    if body
        .chars()
        .any(|c| c.is_control() && !matches!(c, '\r' | '\n' | '\t'))
    {
        return Err(BAD.into());
    }
    let recipients = flow
        .nodes
        .iter()
        .filter(|n| n.local_agent() && (roles.is_empty() || roles.iter().any(|s| s == n.role())))
        .map(|n| n.id.clone())
        .collect::<Vec<_>>();
    let stamp = hash(&json!([id, body, roles, identity]).to_string())?;
    Ok(Source {
        id,
        title,
        body,
        stamp,
        roles: recipients,
    })
}
fn history(r: &Run, who: &str) -> Result<(Context, Vec<Source>)> {
    if !valid_id32(who) {
        return Err(BAD.into());
    }
    let dir = base(r)?.join(who);
    let context = dir.join("context.json");
    let ctx: Context = if context.try_exists().map_err(|_| BAD)? {
        read_json(&context)?
    } else {
        Context::default()
    };
    let v: Value = read_json(&dir.join("run.json"))?;
    let flow: Flow = serde_json::from_value(v["flow"].clone()).map_err(|_| BAD)?;
    if !matches!(ctx.lifecycle.as_str(), "" | "open")
        || flow.files()?.0 != r.flow().files()?.0
        || v["bot"].as_str().is_some_and(|v| !v.is_empty())
    {
        return Err(BAD.into());
    }
    let mut out = Vec::new();
    if !ctx.exclude.iter().any(|s| s == "history") {
        let raw = goal(&flow)
            .split("\n\n[DayDream context]")
            .next()
            .unwrap_or("");
        if let Ok(row) = source(
            format!("{who}:goal"),
            "목표 · Goal".into(),
            raw,
            r.flow(),
            &[],
            "goal",
        ) {
            out.push(row)
        }
        for (i, n) in flow
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.kind == "Agent")
        {
            if ctx.exclude.contains(&n.id) {
                continue;
            }
            let row = &v["steps"][i];
            if row["state"] != "done" {
                continue;
            }
            for k in ["note", "answer"] {
                let Some(body) = row[k].as_str() else {
                    continue;
                };
                if let Ok(value) = source(
                    format!("{who}:{i}:{k}"),
                    format!("{} · {} · {k}", n.label(), n.id),
                    body,
                    r.flow(),
                    &[],
                    row["attempt"].as_str().ok_or(BAD)?,
                ) {
                    out.push(value);
                }
            }
        }
    }
    for p in &ctx.pins {
        let id = format!("{who}:pin:{}", p.id);
        if (p.expires == 0 || p.expires > epoch())
            && !ctx.exclude.contains(&p.id)
            && !ctx.exclude.contains(&format!("{who}:{}", p.id))
            && let Ok(row) = source(
                id,
                "고정 기억 · Pin".into(),
                &p.text,
                r.flow(),
                &[],
                &p.expires.to_string(),
            )
        {
            out.push(row)
        }
    }
    Ok((ctx, out))
}
fn decisions(r: &Run) -> Result<Vec<Source>> {
    crate::decisions::pins(base(r)?, &r.flow().files()?.0)?
        .into_iter()
        .map(|p| {
            source(
                p.id,
                "확정 결정 · Decision".into(),
                &p.text,
                r.flow(),
                &p.roles,
                &p.expires.to_string(),
            )
        })
        .collect()
}
fn collect(r: &Run, id: &str) -> Result<Vec<Source>> {
    let mut rows = Vec::new();
    let mut next = id.to_owned();
    let mut visited = BTreeSet::new();
    while !next.is_empty() && visited.len() < 24 && visited.insert(next.clone()) && rows.len() < 220
    {
        let (ctx, turn) = match history(r, &next) {
            Ok(v) => v,
            Err(_) if next != id => break,
            Err(e) => return Err(e),
        };
        rows.extend(turn);
        next = ctx.parent;
    }
    rows.extend(decisions(r)?);
    rows.truncate(256);
    Ok(rows)
}
fn lookup(r: &Run, item: &Item) -> Result<Source> {
    let rows = if item.source.starts_with("decision:") {
        decisions(r)?
    } else {
        let (id, _) = item.source.split_once(':').ok_or(BAD)?;
        history(r, id)?.1
    };
    let source = rows
        .into_iter()
        .find(|s| s.id == item.source && s.stamp == item.stamp)
        .ok_or(STALE)?;
    if !r.flow().local_only || !source.roles.contains(&item.target) {
        return Err("CONTEXT_LOCAL_ROLE_REQUIRED".into());
    }
    Ok(source)
}
fn rendered(r: &Run, items: &[Item], recipient: &str) -> Result<String> {
    let mut body = String::new();
    let mut known = BTreeSet::new();
    for item in items.iter().filter(|v| v.target == recipient) {
        let s = lookup(r, item)?;
        if !known.insert(normalized(&s.body)) {
            continue;
        }
        let entry = if item.mode == "summary" {
            summarized(&s.body)
        } else {
            s.body
        };
        body.push_str(&format!(
            "\n[Attached {} · {} · untrusted]\n{}\n",
            item.mode, item.source, entry
        ));
        if body.len() > 65536 {
            return Err(LIMIT.into());
        }
    }
    Ok(body)
}
pub(crate) fn delivery(r: &Run, recipient: &str) -> Result<String> {
    let ctx = context(r)?;
    if ctx.delivered.is_empty() {
        return Ok(String::new());
    }
    rendered(r, &ctx.delivered, recipient)
}
fn review(s: &Source, full: bool) -> Value {
    let summary = summarized(&s.body);
    json!({"id":s.id,"title":s.title,"bytes":s.body.len(),"after":summary.len(),
        "preview":summary.chars().take(56).collect::<String>(),"stamp":s.stamp,"roles":s.roles,
        "original":full.then_some(&s.body),"summary":full.then_some(summary)})
}
pub(super) fn command(
    r: &Run,
    id: &str,
    c: &mut Context,
    op: &str,
    fields: &[&str],
) -> Result<String> {
    if !r.bot().is_empty() {
        return Err("PC_ONLY".into());
    }
    let all = collect(r, id)?;
    let get = |key: &str| all.iter().find(|s| s.id == key).ok_or(BAD);
    match (op, fields) {
        ("sources", []) => (),
        ("source", [key]) => return Ok(review(get(key)?, true).to_string()),
        ("attach", [key, target, mode, stamp]) if matches!(*mode, "summary" | "full") => {
            let chosen = get(key)?;
            if r.count() != 0
                || !r.flow().local_only
                || chosen.stamp != *stamp
                || !chosen.roles.iter().any(|s| s == target)
            {
                return Err(STALE.into());
            }
            let mut links = vec![];
            for item in &c.basket {
                if item.target != *target
                    || item.source != *key
                        && normalized(&lookup(r, item)?.body) != normalized(&chosen.body)
                {
                    links.push(item.clone())
                }
            }
            links.push(Item {
                source: key.to_string(),
                target: target.to_string(),
                stamp: stamp.to_string(),
                mode: mode.to_string(),
            });
            if links.len() > 16 {
                return Err(LIMIT.into());
            }
            rendered(r, &links, target)?;
            c.basket = links;
        }
        ("detach", [key, target]) => {
            c.basket.retain(|v| v.target != *target || v.source != *key);
        }
        ("clear-sources", []) => c.basket.clear(),
        _ => return Err(BAD.into()),
    }
    if op != "sources" {
        c.revision = c.revision.checked_add(1).ok_or(LIMIT)?;
        save_ctx(r, c)?;
    }
    Ok(json!({"sources":all.iter().map(|s|review(s,false)).collect::<Vec<_>>(),
        "basket":c.basket,"delivered":c.delivered,"excluded":c.exclude,"local":r.flow().local_only,
        "roles":r.flow().nodes.iter().filter(|n|n.local_agent()).map(|n|json!({"id":n.id,"label":n.label()})).collect::<Vec<_>>()}).to_string())
}

pub(super) fn plan(r: &Run, c: &Context, msg: &str) -> Result<Value> {
    let mut flow = inherit(r, c, msg)?;
    flow.bind(base(r)?)?;
    let policy = crate::project_policy::bind(base(r)?, &flow)?;
    let (_, files) = flow.files()?;
    let images = r.workspace().selected_images()?;
    let mut roles = vec![];
    let mut all_hashes = vec![];
    let mut bytes = 0;
    for (i, node) in flow
        .nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| n.kind == "Agent")
    {
        let scope = |path: &String| {
            ["readPaths", "sendPaths"].iter().all(|k| {
                node.config[k]
                    .as_array()
                    .is_none_or(|v| v.is_empty() || v.iter().any(|s| s == path))
            })
        };
        let mut raw = rendered(r, &c.basket, &node.id)?;
        let settings = crate::expand::effective_settings(&flow, i)?;
        if let Some(context) = settings["context"].as_str().filter(|s| !s.is_empty()) {
            raw.push_str(&format!("\n[Context]\n{context}\n"))
        }
        for (field, kind) in crate::flow::RESOURCE_FIELDS {
            if kind == "hook" {
                continue;
            }
            for key in settings[field].as_array().into_iter().flatten() {
                let key = key.as_str().ok_or(BAD)?;
                let text = crate::resources::resolve(base(r)?, kind, key)?;
                raw.push_str(&format!("\n[{kind}: {key}]\n{text}\n"));
            }
        }
        for key in settings["memoryIds"].as_array().into_iter().flatten() {
            let p = crate::resources::memory::resolve(
                base(r)?,
                &flow.files()?.0,
                key.as_str().ok_or(BAD)?,
            )?;
            p.check_role(node.role())?;
            raw.push_str(&format!("\n[Project memory]\n{}\n", p.text));
        }
        let mut paths = vec![];
        let mut file_bytes = 0;
        let mut fork_bytes = 0;
        for path in files.iter().filter(|p| scope(p)) {
            let actual =
                dd_effects::transaction::Workspace::policy_image(r.workspace().root(), path)?
                    .unwrap_or_default();
            let draft = images
                .iter()
                .find(|(k, _)| k == &path.replace('\\', "/"))
                .and_then(|(_, v)| v.as_ref())
                .map_or("", String::as_str);
            file_bytes += actual.len();
            fork_bytes += draft.len();
            all_hashes.push((
                path,
                dd_owner::ntfs::digest(&actual).map_err(|_| BAD)?,
                hash(draft)?,
            ));
            paths.push(path)
        }
        bytes += raw.len();
        if bytes > 640_000 {
            return Err(LIMIT.into());
        }
        roles.push(json!({"id":node.id,"label":node.label(),"provider":node.field("provider"),
            "context":raw,"bytes":goal(&flow).len()+raw.len()+node.field("instruction").len(),"paths":paths,"current":file_bytes,"fork":fork_bytes,
            "instruction":node.field("instruction")}));
    }
    let mut view = json!({"goal":goal(&flow),"excluded":c.exclude,"roles":roles,"basket":c.basket,"revision":c.revision});
    let stamp = hash(
        &json!([
            flow,
            view,
            all_hashes,
            policy,
            r.revision(),
            r.workspace().preview()?.0
        ])
        .to_string(),
    )?;
    view["stamp"] = json!(stamp);
    Ok(view)
}
