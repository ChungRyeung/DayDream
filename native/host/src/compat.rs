//! Authenticated, redacted PC views. The separate control module supports
//! selected local commands. Neither interface discloses approval keys.
use super::*;
use serde_json::{Value, json};
pub(super) mod control;
pub(super) mod events;
const MAX: usize = 8 * 1024 * 1024;
const MISSING: &str = "NOT_FOUND";
const LARGE: &str = "RESPONSE_LIMIT";

pub(super) fn time(seconds: u64) -> Option<String> {
    chrono::DateTime::from_timestamp(i64::try_from(seconds).ok()?, 0)
        .map(|date| date.to_rfc3339_opts(chrono::SecondsFormat::Millis, true))
}
fn phase(run: &Run) -> &str {
    match run.state() {
        "question" => "waiting_handoff",
        "review" => "waiting_approval",
        "completed" if run.flow().scope == "read_only" => "report_ready",
        "completed" => "proposal_ready",
        "waiting" | "ready" => "paused",
        "restored" => "recovered_with_changes",
        other => other,
    }
}
fn summary(id: &str, r: &Run, detail: bool) -> Value {
    let flow = r.flow();
    let mut out = json!({
        "id":id,"state":phase(r),"nativeState":r.state(),"stateVersion":r.live_revision(),
        "createdAt":time(r.created()),"allowedActions":["watch"],"blockedReasons":[],
        "input":{"recipe":"canvas","scope":flow.scope,"localOnly":flow.local_only},
        "name":one(&flow.name),"redacted":true
    });
    if detail {
        let cards = flow
            .nodes
            .iter()
            .map(|node| {
                json!({
                    "id":node.id,"kind":node.kind,"role":node.role(),
                    "state":r.step_state(&node.id).unwrap_or("unknown"),
                })
            })
            .collect::<Vec<_>>();
        out["nodes"] = cards.into();
        out["edges"] = json!(flow.edges);
    }
    out
}
fn sorted(core: &Core) -> Vec<(&String, &Run)> {
    let mut rows = core.runs.iter().collect::<Vec<_>>();
    rows.sort_unstable_by_key(|(id, run)| (std::cmp::Reverse(run.created()), *id));
    rows
}
fn dashboard(core: &Core, anchor: Option<&Run>, now: i64) -> Value {
    let mut bytes = 512;
    let mut truncated = false;
    let mut runs = vec![];
    for (id, r) in sorted(core) {
        if anchor.is_some_and(|a| a.workspace().root() != r.workspace().root()) {
            continue;
        }
        if runs.len() >= 4096 || r.samples().len() > 16384 {
            truncated = true;
            break;
        }
        let rows = r
            .samples()
            .iter()
            .enumerate()
            .map(|(i, s)| s.watch_row(i + 1))
            .collect::<Vec<_>>();
        let missing = rows.iter().filter(|v| v["state"] == "unknown").count();
        let item = json!({"id":id,"rows":rows,"missing":missing,"reserved":r.reservations.len()});
        bytes += item.to_string().len() + 1;
        if bytes > MAX {
            truncated = true;
            break;
        }
        runs.push(item);
    }
    json!({"asOf":now,"runs":runs,"truncated":truncated,"source":"native"})
}
fn catalog(core: &Core) -> Result<Value> {
    let mut items = std::collections::BTreeMap::new();
    let text = expand::library(&core.dir, &core.profile, &["list"])?;
    for line in text.lines() {
        let fields = line.split('\t').collect::<Vec<_>>();
        let [id, version, digest] = fields.as_slice() else {
            return Err("INVALID_SUBFLOW".into());
        };
        let number = version.parse::<u64>().map_err(|_| "INVALID_SUBFLOW")?;
        if items
            .get(id)
            .is_some_and(|last: &Value| last["version"].as_u64() >= Some(number))
        {
            continue;
        }
        items.insert(
            *id,
            json!({"id":id,"name":id,"version":number,"digest":digest}),
        );
    }
    Ok(json!({"flows":items.into_values().collect::<Vec<_>>() }))
}
fn live(id: &str, r: &Run) -> Value {
    let mut participants = Vec::new();
    let mut waiting = Vec::new();
    let mut turns = Vec::new();
    for n in &r.flow().nodes {
        let state = r.step_state(&n.id).unwrap_or("unknown");
        if n.kind == "Agent" {
            participants.push(&n.id);
            turns.push(json!({"role":n.id,"state":state}));
        }
        if state == "question"
            && let Some(question) = control::question_id(id, r, &n.id)
        {
            waiting.push(json!({"node":n.id,"questionId":question,"kind":n.kind}));
        }
    }
    let open = sessions::require_open(r).is_ok();
    json!({"runId":id, "revision":r.live_revision(),"stateVersion":r.live_revision(),
        "active":r.count()>0, "controllable":open && r.can_control_team(),
        "paused":r.team_paused(),"pausing":false,"participants":participants,
        "waiting":waiting,"console":{"revision":r.live_revision(),"armed":[],"turns":turns},
        "editable":[],"pending":{},"events":r.monitor_events(),"redacted":true})
}
pub(super) fn nodes_view(flow: &Flow) -> Value {
    let nodes = flow
        .nodes
        .iter()
        .map(|n| json!({"id":n.id,"kind":n.kind,"role":n.role()}))
        .collect::<Vec<_>>();
    json!({"nodes":nodes,"edges":flow.edges,"scope":flow.scope,"localOnly":flow.local_only,
        "executionVersion":flow.execution_version,"redacted":true})
}
// Preserve the monitor's redaction boundary. No raw file name, source,
// provider token, approval digest or text from a running CLI crosses it.
fn change_summary(id: &str, run: &Run, final_only: bool) -> Result<Value> {
    let (_, changes) = run.workspace().review_images()?;
    let rows=changes.iter().enumerate().map(|(i,(_,old,new))|json!({
        "index":i,"operation":if old.is_none(){"add"}else if new.is_none(){"delete"}else{"modify"},
        "beforeBytes":old.as_ref().map(String::len),"afterBytes":new.as_ref().map(String::len)
    })).collect::<Vec<_>>();
    Ok(
        json!({"runId":id,"stateVersion":run.live_revision(),"state":phase(run),"changes":rows,
        "final":final_only && matches!(run.state(),"review"|"applied"|"undone"|"completed"),
        "patch":null,"patchHash":null,"requiresNativeReview":true,"redacted":true}),
    )
}
fn read(core: &Core, target: &str, snapshot_epoch: &str) -> Result<Value> {
    if !core.profile.valid() {
        return Err("PROFILE_CHANGED".into());
    }
    let now = chrono::Utc::now().timestamp_millis();
    let path = target.split_once('?').map_or(target, |(path, _)| path);
    match path {
        "/api/capabilities" => Ok(json!({
            "version":env!("CARGO_PKG_VERSION"),"engine":"Rust","auth":"PC bearer",
            "get":["/api/capabilities","/api/health","/api/providers","/api/lifecycle","/api/ui/questions",
                "/api/flows","/api/flows/{id}","/api/flows/{id}/versions","/api/flows/{id}/versions/1",
                "/api/subflows","/api/usage/dashboard","/api/runs","/api/runs/snapshot","/api/events",
                "/api/runs/{id}","/api/runs/{id}/events","/api/runs/{id}/live","/api/runs/{id}/decision-state",
                "/api/runs/{id}/usage","/api/runs/{id}/diff","/api/runs/{id}/final","/api/runs/{id}/corrections",
                "/api/runs/{id}/context","/api/runs/{id}/checks","/api/runs/{id}/hooks","/api/requests/{key}"],
            "preview":["/api/flows/validate","/api/flows/plan","/api/runs/{id}/retry/preview"],
            "post":["/api/runs/{id}/live","/api/runs/{id}/pause","/api/runs/{id}/resume","/api/runs/{id}/human",
                "/api/runs/{id}/cancel","/api/runs/{id}/retry"],
            "controlHeaders":["X-DayDream-Control","Idempotency-Key"],"cliInput":false,"startsModel":false,"apply":false,
            "recovery":"Review the request receipt before any new action. A missing receipt alone does not prove non-delivery."
        })),
        "/api/health" => Ok(
            json!({"version":env!("CARGO_PKG_VERSION"),"engine":"Rust","capabilities":"/api/capabilities",
            "pid":std::process::id(),"ready":!core.shutdown,"schedulerActive":core.bots.enabled(),
            "scopes":["proposal_only","applicable","read_only"],"edition":"native",
            "features":["canvas","usage","subflows","flow-preview","event-batches","redacted-diff","request-receipts"],"readOnly":true,
            "pcControl":{"epoch":snapshot_epoch,"header":"X-DayDream-Control",
                "requiresIdempotencyKey":true,"actions":["cancel","human","pause","resume","retry-prepare"]}}),
        ),
        "/api/providers" => Ok(json!({"providers":(["codex","claude","ollama"].map(|name|
            json!({"id":name,"available":dd_pty::available(name),"login":null}))),
            "localProbeOnly":true,"redacted":true})),
        "/api/lifecycle" => Ok(json!({"ready":!core.shutdown,"active":core.active(),
            "runs":core.runs.len(),"unavailableRuns":core.missing.len(),"schedulerActive":core.bots.enabled(),
            "redacted":true})),
        "/api/ui/questions" => {
            let mut rows = vec![];
            for (id, r) in sorted(core) {
                for n in &r.flow().nodes {
                    if let Some(token) = control::question_id(id, r, &n.id) {
                        rows.push(json!({"id":token,"runId":id,"version":r.live_revision(),"node":n.id,
                            "hasQuestion":true,"redacted":true,"requiresNativeAnswer":!r.bot().is_empty()}));
                        if rows.len() > 4096 {
                            return Err(LARGE.into());
                        }
                    }
                }
            }
            Ok(rows.into())
        }
        "/api/flows" => sessions::watch_versions(&core.dir),
        "/api/subflows" => catalog(core),
        "/api/usage/dashboard" => Ok(dashboard(core, None, now)),
        "/api/runs" | "/api/runs/snapshot" => {
            if core.runs.len() > 4096 {
                return Err(LARGE.into());
            }
            let runs = sorted(core)
                .into_iter()
                .map(|(id, r)| summary(id, r, false))
                .collect::<Vec<_>>();
            // Deltas require the old global event cursor. Always send a full
            // snapshot, including after native service restart.
            if path.ends_with("snapshot") {
                Ok(json!({"runs":runs,"at":now,"cursor":now,"epoch":snapshot_epoch}))
            } else {
                Ok(runs.into())
            }
        }
        _ if path.starts_with("/api/flows/") => {
            let tail = path.strip_prefix("/api/flows/").ok_or(MISSING)?;
            let (id, op) = tail.split_once('/').unwrap_or((tail, ""));
            match op {
                "versions" => Ok(json!({"versions":[sessions::watch_graph(&core.dir,id,false)?]})),
                "" | "versions/1" => sessions::watch_graph(&core.dir, id, true),
                _ => Err(MISSING.into()),
            }
        }
        _ => {
            let tail = path.strip_prefix("/api/runs/").ok_or(MISSING)?;
            let (id, op) = tail.split_once('/').unwrap_or((tail, ""));
            let run = core.runs.get(id).ok_or(MISSING)?;
            match op {
                "" => Ok(summary(id, run, true)),
                "decision-state" => Ok(summary(id, run, false)),
                "usage" => Ok(dashboard(core, Some(run), now)),
                "live" => Ok(live(id, run)),
                "diff" | "final" => change_summary(id, run, op == "final"),
                "corrections" => {
                    let rows=run.flow().nodes.iter().filter_map(|n|{
                        let state=run.step_state(&n.id).ok()?;
                        (matches!(n.kind.as_str(),"Check"|"Agent") && matches!(state,"failed"|"waiting"))
                            .then(||json!({"role":n.id,"kind":n.kind,"state":state,"prepareOnly":true}))
                    }).collect::<Vec<_>>();
                    Ok(json!({"stateVersion":run.live_revision(),"rows":rows,"redacted":true}))
                }
                "context" => sessions::watch_context(run),
                "checks" => {
                    let checks = run.flow().nodes.iter().filter(|n| n.kind=="Check")
                        .map(|n| json!({"node":n.id,"state":run.step_state(&n.id).unwrap_or("unknown")}))
                        .collect::<Vec<_>>();
                    Ok(json!({"stateVersion":run.live_revision(),"checks":checks,"redacted":true}))
                }
                "hooks" => {
                    let hooks = run
                        .flow()
                        .nodes
                        .iter()
                        .filter(|n| n.kind == "Agent")
                        .filter_map(|n| {
                            operations::hooks(run, &n.id)
                                .ok()
                                .map(|keys| json!({"node":n.id,"count":keys.len()}))
                        })
                        .collect::<Vec<_>>();
                    Ok(json!({"hooks":hooks,"requiresPcApproval":true,"redacted":true}))
                }
                _ => Err(MISSING.into()),
            }
        }
    }
}
pub(super) fn watch(core: &Core, target: &str, snapshot_epoch: &str) -> Response {
    let result = read(core, target, snapshot_epoch)
        .and_then(|v| serde_json::to_vec(&v).map_err(|_| "INVALID_VIEW".to_owned()));
    match result {
        Ok(data) if data.len() <= MAX => Response::json(data),
        Ok(_) => Response::plain(413, LARGE),
        Err(e) if e == LARGE => Response::plain(413, LARGE),
        Err(e) if e == MISSING => Response::plain(404, MISSING),
        Err(_) => Response::plain(503, "VIEW_UNAVAILABLE"),
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolated_skills_and_read_views() {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join(format!("dd-compat-{}", nonce().unwrap()));
        fs::create_dir_all(root.join("daydream")).unwrap();
        let output = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", "compat::tests::isolated_owner", "--nocapture"])
            .current_dir(&root)
            .env("LOCALAPPDATA", root.join("daydream"))
            .env("XDG_DATA_HOME", &root)
            .env("HOME", root.join("profile-home"))
            .env("USERPROFILE", root.join("profile-home"))
            .env("AC_HOME", root.join("private"))
            .env("DAYDREAM_COMPAT_TEST_ROOT", &root)
            .output()
            .unwrap();
        fs::remove_dir_all(&root).unwrap();
        assert!(
            output.status.success() && String::from_utf8_lossy(&output.stdout).contains("1 passed"),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    #[test]
    fn isolated_owner() {
        let Some(root) = std::env::var_os("DAYDREAM_COMPAT_TEST_ROOT").map(PathBuf::from) else {
            return;
        };
        let home = root.join("profile-home");
        assert_eq!(root, std::env::current_dir().unwrap());
        assert!(
            root.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("dd-compat-")
        );
        for (key, path) in [
            ("LOCALAPPDATA", root.join("daydream")),
            ("XDG_DATA_HOME", root.clone()),
            ("HOME", home.clone()),
            ("USERPROFILE", home.clone()),
            ("AC_HOME", root.join("private")),
        ] {
            assert_eq!(std::env::var_os(key), Some(path.into_os_string()));
        }
        assert!(dd_storage::command(&["activate".into()]));
        let mut core = Core::open(&root, &root.join("profile")).unwrap();
        let repo = root.join("work");
        fs::create_dir(&repo).unwrap();
        fs::write(repo.join("file.py"), "x=1").unwrap();
        let file = home.join(
            ".codex/plugins/cache/owner/bundle/1.0/skills/sample/SKILL.md"
                .replace('/', std::path::MAIN_SEPARATOR_STR),
        );
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, "private sample instructions").unwrap();
        let p = file.to_str().unwrap();
        let list = core
            .call("resource", &["discover", repo.to_str().unwrap()])
            .unwrap();
        assert!(list.contains(p) && !list.contains("private sample instructions"));
        let info = core.call("resource", &["inspect", p]).unwrap();
        let binding = core
            .call(
                "resource",
                &["add", "skill", "sample", p, info.lines().next().unwrap()],
            )
            .unwrap();
        let edge = |a: &str, b: &str| json!({"from":a,"to":b});
        let config = json!({"role":"code","provider":"ollama","skills":[binding]});
        let block = json!({"nodes":[{"kind":"Agent","id":"edit","config":config}],
            "inputs":{"request":["edit.request"],"workspace":["edit.workspace"]},
            "outputs":{"patch":["edit.patch"]},"edges":[]});
        let mut doc = json!({"name":"example","schema":1,"executionVersion":1,"localOnly":true,"scope":"applicable",
            "nodes":[{"id":"goal","kind":"Input","config":{"goal":"private objective"}},
            {"id":"ws","kind":"Workspace","config":{"dir":repo,"files":["file.py"]}},
            {"id":"part","kind":"Subflow","config":block},
            {"id":"check","kind":"Check","config":{"requireTest":false}},
            {"id":"ok","kind":"Approval","config":{}},{"id":"end","kind":"Apply","config":{}}],
            "edges":[edge("goal.request","part.request"),edge("ws.workspace","part.workspace"),
            edge("part.patch","check.patches"),edge("check.final","ok.final"),edge("ok.approval","end.approval")]});
        let id = core.call("start", &[&doc.to_string()]).unwrap();
        let attempt = core.runs[&id].attempt("part__edit").unwrap().to_owned();
        let text = core.call("task", &[&id, "part__edit", &attempt]).unwrap();
        assert!(text.contains("private sample instructions") && !text.contains(p));
        for path in [
            "/api/health",
            "/api/runs",
            "/api/runs/snapshot?since=1",
            "/api/usage/dashboard",
            "/api/lifecycle",
            "/api/ui/questions",
            &format!("/api/runs/{id}/diff"),
            &format!("/api/runs/{id}/final"),
            &format!("/api/runs/{id}/corrections"),
            &format!("/api/runs/{id}"),
            &format!("/api/runs/{id}/decision-state"),
            &format!("/api/runs/{id}/usage"),
            &format!("/api/runs/{id}/live"),
            &format!("/api/runs/{id}/hooks"),
            &format!("/api/runs/{id}/checks"),
            &format!("/api/runs/{id}/context"),
        ] {
            let response = watch(&core, path, "new");
            assert_eq!(response.status, 200);
            let body = String::from_utf8(response.body).unwrap();
            for secret in [
                "private objective",
                "private sample instructions",
                "file.py",
                &attempt,
                "profile-home",
            ] {
                assert!(!body.contains(secret));
            }
        }
        let body = read(&core, &format!("/api/runs/{id}"), "new").unwrap();
        assert_eq!(body["allowedActions"], json!(["watch"]));
        assert_eq!(body["nodes"][2]["id"], "part__edit");
        assert_eq!(
            watch(&core, &format!("/api/runs/{id}/cancel"), "new").status,
            404
        );
        exercise_controls(&mut core, &doc);
        doc["localOnly"] = false.into();
        doc["executionVersion"] = 2.into();
        assert_eq!(
            core.call("start", &[&doc.to_string()]).unwrap_err(),
            "RESOURCE_REVIEW_REQUIRED"
        );
        core.call("session", &["pin", &id, "private design decision", "24"])
            .unwrap();
        let pins: Value = serde_json::from_str(
            &core
                .call("resource", &["pins", repo.to_str().unwrap()])
                .unwrap(),
        )
        .unwrap();
        assert_eq!(pins[0]["text"], "private design decision");
        assert_eq!(
            core.call("resource", &["pins", root.to_str().unwrap()])
                .unwrap(),
            "[]"
        );
        let pin = &pins[0]["id"];
        doc["nodes"][2]["config"]["nodes"][0]["config"]["memoryIds"] = json!([pin]);
        doc["nodes"].as_array_mut().unwrap().push(
            json!({"id":"audit","kind":"Agent","config":{"role":"review","provider":"codex"}}),
        );
        doc["edges"].as_array_mut().unwrap().extend([
            edge("check.final", "audit.target"),
            edge("ws.workspace", "audit.workspace"),
            edge("audit.findings", "ok.reviews"),
        ]);
        let mixed = core.call("start", &[&doc.to_string()]).unwrap();
        crate::decisions::exercise(&core, &repo, &mixed);
        let hook = home.join("review.py");
        fs::write(&hook, "print('review only')").unwrap();
        let hook = hook.to_str().unwrap();
        let info = core.call("resource", &["inspect", hook]).unwrap();
        let key = core
            .call(
                "resource",
                &["add", "hook", "review", hook, info.lines().next().unwrap()],
            )
            .unwrap();
        let mut with_hooks = doc.clone();
        with_hooks["nodes"][2]["config"]["nodes"][0]["config"]["hooks"] = json!([key]);
        let hooked = core.call("start", &[&with_hooks.to_string()]).unwrap();
        let args = [
            "policy",
            &hooked,
            "part__edit",
            &key,
            "",
            "beforeModel",
            "10",
            "once",
        ];
        let policy: Value = serde_json::from_str(&core.call("hook", &args).unwrap()).unwrap();
        assert_eq!(policy["eligible"], true);
        let ticket = core
            .call("hook", &["preview", &hooked, "part__edit", &key])
            .unwrap();
        assert!(ticket.contains("beforeModel"));
        core.call(
            "hook",
            &[
                "policy",
                &hooked,
                "part__edit",
                &key,
                policy["rule"]["revision"].as_str().unwrap(),
                "beforeModel",
                "10",
                "revoked",
            ],
        )
        .unwrap();
        assert_eq!(
            core.call(
                "hook",
                &[
                    "run",
                    &hooked,
                    "part__edit",
                    &key,
                    ticket.lines().next().unwrap()
                ]
            )
            .unwrap_err(),
            "HOOK_REVOKED"
        );
        assert!(!core.runs[&mixed].shareable());
        let key = core.runs[&mixed].attempt("part__edit").unwrap().to_owned();
        let local = core.call("task", &[&mixed, "part__edit", &key]).unwrap();
        assert!(
            local.contains("private design decision")
                && local.contains("private sample instructions")
        );
        let flow = core.runs[&mixed].flow();
        let base = core.runs[&mixed].folder().parent().unwrap();
        crate::resources::guard_handoff(base, flow, "approved summary").unwrap();
        assert_eq!(
            crate::resources::guard_handoff(base, flow, "summary private design decision")
                .unwrap_err(),
            "LOCAL_MATERIAL_IN_HANDOFF"
        );
        // Validate before reaching the terminal. This fixture opens no
        // provider or process, so an ordinary manual message reaches
        // TERMINAL_CLOSED while protected text cannot reach that boundary.
        let audit = core.runs[&mixed].attempt("audit").unwrap().to_owned();
        let protected = "private design decision";
        for (op, args) in [
            ("input", vec!["audit", protected, audit.as_str()]),
            ("team", vec!["place", "audit", protected, audit.as_str()]),
            (
                "team",
                vec!["post", "part__edit", "audit", protected, &key, &audit],
            ),
            (
                "team",
                vec!["relay", "part__edit", "audit", protected, &key, &audit],
            ),
        ] {
            let mut fields = vec![mixed.as_str()];
            fields.extend(args);
            assert_eq!(
                core.call(op, &fields).unwrap_err(),
                "LOCAL_MATERIAL_IN_HANDOFF"
            );
        }
        assert_eq!(
            core.call(
                "team",
                &[
                    &mixed,
                    "relay",
                    "part__edit",
                    "audit",
                    "summary",
                    &key,
                    &audit
                ]
            )
            .unwrap_err(),
            "LOCAL_RELAY_REVIEW_REQUIRED"
        );
        assert_eq!(
            core.call("input", &[&mixed, "audit", "safe message", &audit])
                .unwrap_err(),
            "TERMINAL_CLOSED"
        );
        assert_eq!(
            core.call("input", &[&mixed, "part__edit", protected, &key])
                .unwrap_err(),
            "TERMINAL_CLOSED"
        );
        doc["nodes"][6]["config"]["memoryIds"] = json!([pin]);
        assert!(
            core.call("start", &[&doc.to_string()])
                .unwrap_err()
                .starts_with("LOCAL_RESOURCE_ONLY")
        );
        core.call("session", &["unpin", &id, pins[0]["pin"].as_str().unwrap()])
            .unwrap();
        assert_eq!(
            core.call("task", &[&mixed, "part__edit", &key])
                .unwrap_err(),
            "REVIEW_MEMORY"
        );
        fs::write(file, "modified").unwrap();
        assert_eq!(
            core.call("task", &[&id, "part__edit", &attempt])
                .unwrap_err(),
            "RESOURCE_REVIEW_REQUIRED"
        );
    }
    fn exercise_controls(core: &mut Core, doc: &Value) {
        // Use the same wire boundary as both desktops, including the new
        // drill-down filters. Calling usage::command directly misses this.
        let mut query = Request {
            method: "POST".into(),
            target: "/rpc".into(),
            headers: HashMap::new(),
            body: serde_json::to_vec(&(
                "usage",
                [
                    "desk", "overview", "7d", "tokens", "*", "*", "*", "all", "", "", "", "0", "*",
                    "",
                ],
            ))
            .unwrap(),
        };
        let dashboard = rpc(&query, |op, fields| core.call(op, fields));
        let (ok, body): (bool, String) = serde_json::from_slice(&dashboard.body).unwrap();
        assert!(ok && body.starts_with('{'), "{body}");
        query.body = serde_json::to_vec(&("start", [""; 14])).unwrap();
        let blocked = rpc(&query, |_, _| panic!("too many fields"));
        assert_eq!(
            serde_json::from_slice::<(bool, String)>(&blocked.body)
                .unwrap()
                .1,
            "INVALID_RPC"
        );
        let stale = core.call("outbox", &["reserve", "start", ""]).unwrap();
        let result = core.call("outbox", &["inspect", &stale]).unwrap();
        assert!(result.contains("not_received"));
        assert!(outbox::deliver(core, Some(&stale), "start", |_| panic!("late delivery")).is_err());
        let delivered = core.call("outbox", &["reserve", "answer", ""]).unwrap();
        let lost = outbox::deliver(core, Some(&delivered), "answer", |_| {
            Ok("private answer".into())
        })
        .unwrap();
        assert_eq!(lost, "private answer");
        assert!(outbox::deliver(core, Some(&delivered), "answer", |_| panic!("replay")).is_err());
        let receipt = core.call("request", &[&delivered]).unwrap();
        assert!(receipt.contains("completed") && !receipt.contains("private answer"));
        assert!(read(core, "/api/capabilities", "new").unwrap()["post"].is_array());
        let mut controls = control::Controls::default();
        let mut req = Request {
            method: "POST".into(),
            target: "/api/flows/plan".into(),
            headers: HashMap::from([
                ("host".into(), "127.0.0.1:1000".into()),
                ("authorization".into(), "Bearer own".into()),
                ("content-type".into(), "application/json".into()),
            ]),
            body: json!({"graph":doc}).to_string().into_bytes(),
        };
        assert!(authorize(&req, 1000, "own"));
        let before = core.runs.len();
        let view = controls.dispatch(core, &req, "new");
        assert_eq!(view.status, 200);
        let plan: Value = serde_json::from_slice(&view.body).unwrap();
        assert_eq!(plan["allowed"], true);
        assert_eq!(plan["graph"]["nodes"][2]["id"], "part__edit");
        assert!(!plan.to_string().contains("private"));
        req.target = "/api/flows/validate".into();
        req.body = br#"{"graph":{}}"#.to_vec();
        let view = controls.dispatch(core, &req, "new");
        assert_eq!(
            serde_json::from_slice::<Value>(&view.body).unwrap()["allowed"],
            false
        );
        assert_eq!(before, core.runs.len());

        let id = core.call("start", &[&doc.to_string()]).unwrap();
        let decision: Value =
            serde_json::from_str(&core.call("decision", &[&id]).unwrap()).unwrap();
        assert_eq!(decision["state"], core.runs[&id].state());
        assert_eq!(decision["generation"], 0);
        let live_url = format!("/api/runs/{id}/live");
        let rev = core.runs[&id].live_revision();
        req.target = live_url.clone();
        req.body = json!({"action":"pause","revision":rev})
            .to_string()
            .into_bytes();
        assert_eq!(controls.dispatch(core, &req, "new").status, 403);
        req.headers
            .insert("x-daydream-control".into(), "new".into());
        assert_eq!(controls.dispatch(core, &req, "new").status, 400);
        let set_key = |req: &mut Request, number: u64| {
            req.headers.insert(
                "idempotency-key".into(),
                format!("7f7025c1-912e-48d2-aa7e-{number:012}"),
            );
        };
        set_key(&mut req, 1);
        assert_eq!(controls.dispatch(core, &req, "restarted").status, 403);
        assert!(!core.runs[&id].team_paused());
        for _ in 0..2 {
            assert_eq!(controls.dispatch(core, &req, "new").status, 200);
            assert!(core.runs[&id].team_paused());
        }
        req.body = json!({"action":"resume","revision":rev})
            .to_string()
            .into_bytes();
        let conflict = controls.dispatch(core, &req, "new");
        assert_eq!(conflict.body, b"IDEMPOTENCY_CONFLICT");
        set_key(&mut req, 2);
        assert_eq!(controls.dispatch(core, &req, "new").status, 409);
        let live = read(core, &live_url, "new").unwrap();
        assert_eq!(live["paused"], true);
        req.target = format!("/api/runs/{id}/cancel");
        req.body = json!({"stateVersion":rev}).to_string().into_bytes();
        assert_eq!(controls.dispatch(core, &req, "new").status, 409);
        req.target = live_url.clone();
        req.body = json!({"action":"resume","revision":live["revision"]})
            .to_string()
            .into_bytes();
        // Even failed deliveries have receipts. A corrected payload must use
        // a new key and may not overwrite a prior outcome across restarts.
        controls = control::Controls::load(core).unwrap();
        assert_eq!(
            controls.dispatch(core, &req, "new").body,
            b"IDEMPOTENCY_CONFLICT"
        );
        assert_eq!(
            controls
                .receipt(core, &req.headers["idempotency-key"])
                .unwrap()["receipt"]["status"],
            "error"
        );
        set_key(&mut req, 20);
        assert_eq!(controls.dispatch(core, &req, "new").status, 200);
        assert!(!core.runs[&id].team_paused());
        let node = "part__edit";
        let mut feed = events::Feed::default();
        let mut monitor = Request {
            method: "GET".into(),
            headers: HashMap::new(),
            body: vec![],
            target: format!("/api/requests/{}", req.headers["idempotency-key"]),
        };
        let receipt = feed.get(core, &monitor, "new", &controls);
        let outcome: Value = serde_json::from_slice(&receipt.body).unwrap();
        assert_eq!(outcome["receipt"]["runId"], id);
        monitor.target = "/api/runs/snapshot".into();
        let snapshot = feed.get(core, &monitor, "new", &controls);
        let cursor = serde_json::from_slice::<Value>(&snapshot.body).unwrap()["cursor"]
            .as_u64()
            .unwrap();
        monitor.target = format!("/api/events?after={cursor}");
        assert_eq!(feed.get(core, &monitor, "new", &controls).body, b"[]");
        for (i, op) in ["pause", "resume"].iter().enumerate() {
            set_key(&mut req, 10 + i as u64);
            req.target = format!("/api/runs/{id}/{op}");
            req.body = json!({"stateVersion":core.runs[&id].live_revision()})
                .to_string()
                .into_bytes();
            assert_eq!(controls.dispatch(core, &req, "new").status, 200);
            assert_eq!(core.runs[&id].team_paused(), *op == "pause");
        }
        // Simulate loss of a running participant. Never start a real model.
        let old = core.runs.remove(&id).unwrap();
        let dir = old.folder().to_owned();
        drop(old);
        let path = dir.join("run.json");
        let mut record: Value = read_json(&path).unwrap();
        record["steps"][2]["state"] = "running".into();
        save(&path, &record).unwrap();
        core.runs.insert(id.clone(), Run::load(dir).unwrap());
        set_key(&mut req, 12);
        let version = core.runs[&id].live_revision();
        req.target = format!("/api/runs/{id}/retry/preview");
        req.body = json!({"role":node,"stateVersion":version})
            .to_string()
            .into_bytes();
        let preview = controls.dispatch(core, &req, "new");
        assert_eq!(preview.status, 200);
        let preview: Value = serde_json::from_slice(&preview.body).unwrap();
        assert_eq!(preview["prepareOnly"], true);
        req.target = format!("/api/runs/{id}/retry");
        assert_eq!(controls.dispatch(core, &req, "new").status, 409);
        req.body = json!({"role":node,"stateVersion":version,"planHash":preview["planHash"]})
            .to_string()
            .into_bytes();
        set_key(&mut req, 21);
        for _ in 0..2 {
            assert_eq!(controls.dispatch(core, &req, "new").status, 200);
        }
        assert_eq!(core.runs[&id].count(), 0);
        set_key(&mut req, 13);
        assert_eq!(controls.dispatch(core, &req, "new").status, 409);
        let attempt = core.runs[&id].attempt(node).unwrap().to_string();
        core.action(&id, "question", &[node, "private query", &attempt])
            .unwrap();
        let live = read(core, &live_url, "new").unwrap();
        let question = live["waiting"][0]["questionId"].as_str().unwrap();
        let changes = feed.get(core, &monitor, "new", &controls);
        let changes: Value = serde_json::from_slice(&changes.body).unwrap();
        assert!(
            changes
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["action"] == "question")
        );
        monitor.target = format!("/api/runs/{id}/events?after=0");
        monitor
            .headers
            .insert("accept".into(), "text/event-stream".into());
        let sse = feed.get(core, &monitor, "new", &controls);
        assert!(sse.content_type.starts_with("text/event-stream"));
        let body = String::from_utf8(sse.body).unwrap();
        assert!(
            body.contains("data: {") && !body.contains("private query") && !body.contains(&attempt)
        );
        monitor.target = "/api/events?after=9999999999".into();
        assert_eq!(feed.get(core, &monitor, "new", &controls).status, 409);
        monitor.target = "/api/events?after=-1".into();
        assert_eq!(feed.get(core, &monitor, "new", &controls).status, 400);
        assert!(
            read(core, "/api/ui/questions", "new")
                .unwrap()
                .to_string()
                .contains(question)
        );
        assert!(!live.to_string().contains("private query"));
        let attempt = core.runs[&id].attempt(node).unwrap();
        assert_ne!(question, attempt);
        assert!(!live.to_string().contains(attempt));
        req.target = format!("/api/runs/{id}/human");
        set_key(&mut req, 3);
        let answer = |q: &str| {
            json!({"node":node,"answer":"private answer","questionId":q})
                .to_string()
                .into_bytes()
        };
        req.body = answer("stale");
        assert_eq!(controls.dispatch(core, &req, "new").status, 409);
        req.body = answer(question);
        set_key(&mut req, 22);
        let reply = controls.dispatch(core, &req, "new");
        assert_eq!(reply.status, 200);
        assert!(
            !String::from_utf8(reply.body)
                .unwrap()
                .contains("private answer")
        );
        assert_eq!(core.runs[&id].step_state(node).unwrap(), "ready");
        set_key(&mut req, 4);
        assert_eq!(controls.dispatch(core, &req, "new").status, 409);
        req.target = format!("/api/runs/{id}/cancel");
        req.body = br#"{"stateVersion":0}"#.to_vec();
        assert_eq!(controls.dispatch(core, &req, "new").status, 409);
        req.body = json!({"stateVersion":core.runs[&id].live_revision()})
            .to_string()
            .into_bytes();
        set_key(&mut req, 23);
        assert_eq!(controls.dispatch(core, &req, "new").status, 200);
        assert_eq!(core.runs[&id].state(), "cancelled");
        req.headers
            .insert("origin".into(), "http://127.0.0.1:1000".into());
        assert!(!authorize(&req, 1000, "own"));
        req.headers.remove("origin");
        assert!(authorize(&req, 1000, "own"));
        for op in [
            "apply",
            "console",
            "auto",
            "hooks",
            "undo",
            "cancel?foo",
            "live/",
            "../../live",
        ] {
            req.target = format!("/api/runs/{id}/{op}");
            assert!(!authorize(&req, 1000, "own"));
        }
    }
    #[test]
    fn bearer_only_local_pc_read_requests() {
        let mut req = Request {
            method: "GET".into(),
            target: "/api/health".into(),
            headers: HashMap::from([
                ("host".into(), "127.0.0.1:1000".into()),
                ("authorization".into(), "Bearer own".into()),
            ]),
            body: vec![],
        };
        assert!(authorize(&req, 1000, "own"));
        assert!(!authorize(&req, 1001, "own"));
        assert!(!authorize(&req, 1000, "other"));
        for key in ["origin", "sec-fetch-site"] {
            req.headers
                .insert(key.into(), "http://127.0.0.1:1000".into());
            assert!(!authorize(&req, 1000, "own"));
            req.headers.remove(key);
        }
        req.body = vec![1];
        assert!(!authorize(&req, 1000, "own"));
        req.body.clear();
        req.method = "POST".into();
        req.headers
            .insert("content-type".into(), "application/json".into());
        assert!(!authorize(&req, 1000, "own"));
        req.target = "/rpc".into();
        assert!(authorize(&req, 1000, "own"));
        req.method = "GET".into();
        assert!(!authorize(&req, 1000, "own"));
    }
}
