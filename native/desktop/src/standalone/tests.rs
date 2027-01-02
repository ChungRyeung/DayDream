use super::*;
#[test]
fn native_canvas_and_navigation_fit_the_shared_form() {
    if !native_core() {
        // Isolate the native mode flag from tests for the older viewer.
        let status = std::process::Command::new(std::env::current_exe().unwrap())
            .args([
                "--exact",
                "standalone::tests::native_canvas_and_navigation_fit_the_shared_form",
            ])
            .env("DD_NATIVE_CORE", "1")
            .status()
            .unwrap();
        assert!(status.success());
        return;
    }
    let mut s = State::default();
    for page in [
        Screen::Home,
        Screen::Compose,
        Screen::Commands,
        Screen::Arrangement,
        Screen::New,
        Screen::Help,
    ] {
        s.screen = page;
        let p = s.page();
        let frame = p.frame(1);
        let form = work::Form::parse(frame.strip_prefix("FORM\t").unwrap()).expect(p.title);
        assert_eq!(form.actions.len(), p.actions.len());
        if matches!(page, Screen::Home) {
            assert!(p.actions.iter().any(|(_, key, _)| *key == "n36"));
        }
    }
}

fn composer_form(s: &State) -> work::Form {
    let frame = s.compose_page().frame(8);
    work::Form::parse(frame.strip_prefix("FORM\t").unwrap()).unwrap()
}

#[test]
fn palette_drop_and_context_actions_preserve_selection_for_comparison() {
    let mut state = State::default();
    let first = state.draft.nodes.len();
    state.gesture(&["drop", "0", "123", "-45", "3"]).unwrap();
    assert_eq!(
        (state.draft.nodes[first].x, state.draft.nodes[first].y),
        (123, -45)
    );
    state.gesture(&["drop", "0", "430", "99", "11"]).unwrap();
    let ids = format!("{first},{}", first + 1);
    state.gesture(&["band", "0", "0", "0", &ids]).unwrap();
    state
        .gesture(&["context", &first.to_string(), "4", "8", "1"])
        .unwrap();
    assert_eq!(state.selection.len(), 2);
    assert!(state.page().actions.iter().any(|a| a.1 == "n36"));
    state.press("n36", &[]).unwrap();
    assert!(matches!(state.screen, Screen::Compare));
    assert!(state.page().body.contains("code") && state.page().body.contains("review"));
    state.press("compare.edit", &[first.to_string()]).unwrap();
    assert!(matches!(state.screen, Screen::Edit));
    state.gesture(&["context", "0", "20", "50", "0"]).unwrap();
    state.press("compare.add", &[]).unwrap();
    assert!(matches!(state.screen, Screen::Add));
    assert_eq!(state.pos, (20, 50));
}
#[test]
fn composer_review_and_role_use_one_validated_graph() {
    let temp = Fixture::new();
    let mut s = State {
        screen: Screen::Compose,
        selection: vec![0],
        ..State::default()
    };
    let form = composer_form(&s);
    let mut fields: Vec<_> = form.fields.iter().map(|f| f.value.clone()).collect();
    fields[1] = temp.project().dir;
    fields[2] = "app.mjs".into();
    fields[3] = "app.test.mjs".into();
    fields[4] = "구현 후 검토".into();
    let nav = form.request(true, 24, &fields).unwrap();
    assert!(s.apply(&s.compose_page(), 9, &nav).is_err());
    assert!(s.project.dir.is_empty());
    s.compose_action("compose.review", &fields).unwrap();
    assert!(matches!(s.screen, Screen::Full));
    assert_eq!(s.draft.files, ["app.mjs"]);
    assert_eq!(s.draft.tests, ["app.test.mjs"]);
    assert!(
        s.draft
            .nodes
            .iter()
            .any(|n| n.kind == "input" && n.task == fields[4])
    );
    assert!(s.runner.snap.run.is_empty());
    let before = s.draft.clone();
    s.screen = Screen::Compose;
    fields[2] = ".env".into();
    assert!(s.compose_action("compose.canvas", &fields).is_err());
    assert!(s.draft == before);
    assert_eq!(composer_form(&s).fields[2].value, ".env");
    fields[2] = "app.mjs".into();
    fields[7] = form.fields[7].choices[0].1.clone();
    s.compose_action("compose.role", &fields).unwrap();
    assert!(matches!(s.screen, Screen::Edit));
    assert_eq!(s.selection[0].to_string(), fields[7]);
    assert!(!s.composer.pending());
}

#[test]
fn composer_keeps_notes_but_respects_newer_canvas_scope() {
    let mut s = State {
        screen: Screen::Compose,
        ..State::default()
    };
    let mut values: Vec<_> = composer_form(&s)
        .fields
        .into_iter()
        .map(|f| f.value)
        .collect();
    values[4] = "메모 유지".into();
    s.remember_form(&values).unwrap();
    s.screen = Screen::Home;
    s.draft.local_only = true;
    s.changed();
    let form = composer_form(&s);
    assert_eq!(form.fields[4].value, values[4]);
    assert_eq!(form.fields[6].value, "local");
    s.screen = Screen::Commands;
    s.command_action("command.filter", &["usage".into()])
        .unwrap();
    assert!(s.command_page().frame(12).contains(&work::encode("n18")));
    assert!(
        s.command_action("command.open", &["usage".into(), "n7".into()])
            .is_err()
    );
}

#[test]
fn linked_run_tracks_position_changes_but_never_a_different_task_or_project() {
    let mut s = State::default();
    s.project.dir = "one".into();
    s.linked = Some(("run".into(), s.project.dir.clone(), s.draft.clone()));
    s.draft.nodes[0].x += 50;
    assert_eq!(s.linked_run(), Some("run"));
    s.project.dir = "two".into();
    assert_eq!(s.linked_run(), None);
    s.project.dir = "one".into();
    s.draft.nodes[0].task.push('x');
    assert_eq!(s.linked_run(), None);
}

#[test]
fn authored_templates_export_valid_host_graphs_and_reopen_with_their_ports() {
    let temp = Fixture::new();
    let p = temp.project();
    let dir = temp.0.join("drafts");
    for &(_, key) in graph::PRESETS {
        let mut draft = Draft::preset(key).unwrap_or_else(|e| panic!("{key}: {e}"));
        draft.nodes[0].task = "예제 요청".into();
        draft.files.push("app.mjs".into());
        draft.tests.push("app.test.mjs".into());
        draft.parallel = 3;
        draft.timeout = 123;
        draft.order().unwrap_or_else(|e| panic!("{key}: {e}"));
        let raw = draft.json(&p.dir).unwrap();
        if key == "empty" {
            assert!(dd_host::validate_canvas(&raw).is_err());
            continue;
        }
        dd_host::validate_canvas(&raw).unwrap_or_else(|e| panic!("{key}: {e}"));
        let (path, visual) =
            Draft::from_document(&raw, |_| Err(BAD)).unwrap_or_else(|e| panic!("{key}: {e}"));
        assert_eq!(path, p.dir);
        dd_host::validate_canvas(&visual.json(&path).unwrap()).unwrap();
        let id = catalog::save(&dir, &p, &draft).unwrap();
        let (_, loaded) = catalog::load(&dir, &id).unwrap();
        assert!(loaded == draft, "{key}");
        assert_eq!(loaded.json(&p.dir).unwrap(), raw, "{key}");
    }
}
#[test]
fn cost_plan_editor_import_immutable_catalog_and_undo() {
    use serde_json::Value;
    let tmp = Fixture::new();
    let project = tmp.project();
    let mut draft = Draft::preset("local").unwrap();
    draft.nodes[0].task = "cost".into();
    draft.files.push("app.mjs".into());
    draft.tests.push("app.test.mjs".into());
    let mut rows = vec![];
    for i in 0..draft.nodes.len() {
        if draft.nodes[i].agent() {
            draft.nodes[i].model = "test".into();
            rows.push(format!("{},1000,500,0.001,0.025", draft.node_id(i)))
        }
    }
    let mut state = State {
        draft,
        ..State::default()
    };
    state.author("au.prices", &[]).unwrap();
    state
        .author("au.price_form", &["0.000987654".into(), rows.join("\n")])
        .unwrap();
    let id = rows[0].split(',').next().unwrap().to_string();
    let values = ["0.000987654", "1000", "500", "0.001", "0.025", &id].map(str::to_owned);
    state.author("au.price_pick", &values).unwrap();
    assert_eq!(state.author_page().fields.len(), 6);
    state.author("au.price_commit", &values).unwrap();
    let structured = state.draft.cost_plan.clone();
    state.author("au.prices", &[]).unwrap();
    state
        .author("au.set_prices", &["0.000987654".into(), rows.join("\n")])
        .unwrap();
    assert_eq!(state.draft.cost_plan, structured);
    let raw = state.draft.json(&project.dir).unwrap();
    dd_host::validate_canvas(&raw).unwrap();
    let (_, draft) = Draft::from_document(&raw, |_| Err(BAD)).unwrap();
    assert_eq!(draft.cost_plan["limit"], 987654);
    let store = tmp.0.join("versions");
    let key = catalog::save(&store, &project, &draft).unwrap();
    assert_eq!(
        catalog::load(&store, &key).unwrap().1.cost_plan,
        draft.cost_plan
    );
    let mut wrong: Value = serde_json::from_str(&raw).unwrap();
    wrong["costPlan"]["rates"][0]["model"] = "other".into();
    assert_eq!(
        dd_host::validate_canvas(&wrong.to_string()).unwrap_err(),
        "COST_PLAN_CHANGED"
    );
    wrong["costPlan"]["rates"][0]["inputRate"] = (-1).into();
    assert!(Draft::from_document(&wrong.to_string(), |_| Err(BAD)).is_err());
    state.author("au.prices", &[]).unwrap();
    state.author("au.clear_prices", &[]).unwrap();
    assert!(state.draft.cost_plan.is_null());
    assert_eq!(state.undo.last().unwrap().cost_plan, draft.cost_plan);
}

#[test]
fn inline_v1_import_roundtrips_through_editor_catalog_and_upgrade() {
    use serde_json::{Value, json};
    let tmp = Fixture::new();
    let project = tmp.project();
    let mut draft = Draft::preset("local").unwrap();
    assert!(draft.local_only);
    draft.nodes[0].task = "old inline graph".into();
    draft.files.push("app.mjs".into());
    draft.tests.push("app.test.mjs".into());
    let mut doc: Value = serde_json::from_str(&draft.json(&project.dir).unwrap()).unwrap();
    doc["executionVersion"] = 1.into();
    let mut inner = doc["nodes"][2].clone();
    inner["id"] = "planner".into();
    doc["nodes"][2]["kind"] = "Subflow".into();
    let block = json!({"nodes":[inner],"edges":[],
        "inputs":{"request":["planner.request"],"workspace":["planner.workspace"]},
        "outputs":{"plan":["planner.plan"]}});
    doc["nodes"][2]["config"] = block.clone();
    dd_host::validate_canvas(&doc.to_string()).unwrap();
    let mut state = State::default();
    state.stage_document(&doc.to_string()).unwrap();
    state.import_copy(&project.dir).unwrap();
    let store = tmp.0.join("versions");
    let key = catalog::save(&store, &project, &state.draft).unwrap();
    let (_, loaded) = catalog::load(&store, &key).unwrap();
    assert_eq!(loaded.execution_version, Some(1));
    assert_eq!(loaded.routes().len(), draft.routes().len());
    assert!(loaded.roster().iter().any(|s| s.contains("gemma4:12b")));
    let serialized = loaded.json(&project.dir).unwrap();
    let out: Value = serde_json::from_str(&serialized).unwrap();
    assert_eq!(out["nodes"][2]["config"], block);
    assert_eq!(out["executionVersion"], 1);
    dd_host::validate_canvas(&serialized).unwrap();
    state.selection = vec![2];
    state.screen = Screen::Edit;
    assert!(state.page().body.contains("내장 흐름"));
    state.author("au.home", &[]).unwrap();
    assert!(
        state
            .author_page()
            .actions
            .iter()
            .any(|a| a.1 == "au.upgrade")
    );
    state.author("au.upgrade", &[]).unwrap();
    assert_eq!(state.draft.execution_version, Some(2));
    dd_host::validate_canvas(&state.draft.json(&project.dir).unwrap()).unwrap();
    assert_eq!(
        catalog::load(&store, &key).unwrap().1.execution_version,
        Some(1)
    );
}
#[test]
fn import_document_restores_named_nodes_and_keeps_original_file() {
    let temp = Fixture::new();
    let project = temp.project();
    let raw = include_str!("../../../host/WORKFLOW.md")
        .split_once("```json")
        .unwrap()
        .1
        .split_once("```")
        .unwrap()
        .0
        .replace("example.txt", "app.mjs");
    let mut state = State::default();
    state.stage_document(&raw).unwrap();
    state.import_copy(&project.dir).unwrap();
    assert_eq!(state.draft.node_id(2), "pick");
    let out = state.draft.json(&project.dir).unwrap();
    dd_host::validate_canvas(&out).unwrap();
    let store = temp.0.join("copies");
    let key = catalog::save(&store, &project, &state.draft).unwrap();
    assert!(catalog::load(&store, &key).unwrap().1 == state.draft);
    let invalid = raw.replace(r#""schema": 1"#, r#""schema": 1,"unknown":"preserve""#);
    assert!(state.stage_document(&invalid).is_err());
    assert_eq!(out, state.draft.json(&project.dir).unwrap());
}

#[test]
fn port_picker_and_canvas_sockets_route_the_same_condition_and_preserve_history() {
    let mut state = State {
        draft: Draft::preset("branch").unwrap(),
        ..State::default()
    };
    let yes = ("yes".to_owned(), "when".to_owned());
    let no = ("no".to_owned(), "when".to_owned());
    assert_eq!(state.draft.wire(3, 5).unwrap(), no);
    state.gesture(&["connect", "3", "0", "0", "5"]).unwrap();
    assert!(matches!(state.screen, Screen::Advanced));
    let page = state.author_page();
    assert_eq!(page.fields.len(), 1);
    state.author("au.connect", &["yes|when".into()]).unwrap();
    assert_eq!(state.draft.wire(3, 5).unwrap(), yes);
    let inputs = state.draft.nodes[5].ports().0;
    let index = inputs.split(" · ").position(|p| p == "when").unwrap() + 1;
    state
        .gesture(&["connect", "3", "2", &index.to_string(), "5"])
        .unwrap();
    assert_eq!(state.draft.wire(3, 5).unwrap(), no);
    state.gesture(&["undo", "0", "0", "0", "0"]).unwrap();
    assert_eq!(state.draft.wire(3, 5).unwrap(), yes);
    state.gesture(&["redo", "0", "0", "0", "0"]).unwrap();
    assert_eq!(state.draft.wire(3, 5).unwrap(), no);
    let original = state.draft.clone();
    assert!(state.gesture(&["connect", "3", "0", "0", "0"]).is_err());
    assert!(state.draft == original);
    state.gesture(&["quick", "0", "12", "0", "0"]).unwrap();
    assert_eq!(state.draft.nodes.last().unwrap().kind, "human");
    assert!(matches!(state.screen, Screen::Edit));
    state.gesture(&["arrange", "0", "0", "0", "0"]).unwrap();
    assert!(state.draft.order().is_ok());
}

#[test]
fn invalid_and_disconnected_routes_are_not_runnable() {
    let mut draft = Draft::preset("branch").unwrap();
    draft.files.push("app.mjs".into());
    assert!(draft.link(3, 4, ("invalid".into(), "when".into())).is_err());
    let mut tampered: serde_json::Value = serde_json::from_str(&draft.json("").unwrap()).unwrap();
    tampered["edges"][0]["to"] = "d3.invalid".into();
    assert!(dd_host::validate_canvas(&tampered.to_string()).is_err());
    draft.toggle(2, 3).unwrap();
    assert!(dd_host::validate_canvas(&draft.json("").unwrap()).is_err());
}
use std::{
    fs,
    path::PathBuf,
    time::{SystemTime, UNIX_EPOCH},
};
struct Fixture(PathBuf);
impl Fixture {
    fn new() -> Self {
        static FIXTURE: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);
        let dir = std::env::temp_dir().join(format!(
            "daydream-local-{}-{}-{}",
            std::process::id(),
            FIXTURE.fetch_add(1, std::sync::atomic::Ordering::Relaxed),
            SystemTime::now()
                .duration_since(UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir(&dir).unwrap();
        let root = dir.join("한글 폴더");
        fs::create_dir(&root).unwrap();
        fs::write(root.join("app.mjs"), "export const value = 1\n").unwrap();
        fs::write(root.join("app.test.mjs"), "ok").unwrap();
        fs::write(root.join(".env"), "hidden").unwrap();
        fs::write(root.join("tokens.json"), "hidden").unwrap();
        Self(dir)
    }
    fn project(&self) -> Project {
        Project::open(self.0.join("한글 폴더").to_str().unwrap()).unwrap()
    }
}
#[test]
fn only_local_roles_can_reopen_pinned_attachments() {
    let temp = Fixture::new();
    let p = temp.project();
    let mut draft = Draft {
        local_only: true,
        ..Draft::default()
    };
    assert!(draft.validate().is_err());
    for n in draft.nodes.iter_mut().filter(|n| n.agent()) {
        n.provider = "ollama".into();
    }
    let key = format!("문서@{}", "a".repeat(64));
    for group in &mut draft.nodes[2].refs {
        group.push(key.clone());
    }
    draft.files.push("app.mjs".into());
    let json = draft.json(&p.dir).unwrap();
    for field in ["skills", "contexts", "hooks"] {
        assert!(json.contains(&format!(r#""{field}":["{key}"]"#)));
    }
    assert!(json.contains(r#""localOnly":true"#));
    let dir = temp.0.join("drafts");
    let id = catalog::save(&dir, &p, &draft).unwrap();
    let (_, saved) = catalog::load(&dir, &id).unwrap();
    assert!(saved == draft);
    draft.nodes[2].refs[0].push(key);
    assert!(draft.validate().is_err());
    draft.nodes[2].refs[0].clear();
    draft.local_only = false;
    assert!(draft.validate().is_err());
    let peer = draft
        .nodes
        .iter()
        .enumerate()
        .find(|(i, n)| *i != 2 && n.agent())
        .unwrap()
        .0;
    draft.nodes[peer].provider = "claude".into();
    draft.validate().unwrap();
    assert!(draft.material_disclosure().contains("ollama"));
    let mixed_id = catalog::save(&dir, &p, &draft).unwrap();
    assert!(catalog::load(&dir, &mixed_id).unwrap().1 == draft);
    draft.nodes[peer].refs[1] = draft.nodes[2].refs[1].clone();
    assert!(draft.validate().is_err());
}
impl Drop for Fixture {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}
#[test]
fn local_project_open_and_preview_limit_file_access() {
    let tmp = Fixture::new();
    let p = tmp.project();
    assert_eq!(p.files, ["app.mjs", "app.test.mjs"]);
    assert!(p.preview("app.mjs").unwrap().ends_with("value = 1\n"));
    for path in [".env", "tokens.json", "../app.mjs", "C:/app.mjs"] {
        assert!(p.preview(path).is_err());
    }
    assert!(Project::open("relative").is_err());
    assert!(Project::open("C:\\").is_err());
    #[cfg(target_os = "linux")]
    assert!(Project::open("/").is_err());
    assert!(Project::open("\\\\server\\folder").is_err());
}
#[test]
fn relocation_is_bound_to_verified_immutable_draft_and_structured_paths() {
    let tmp = Fixture::new();
    let store = tmp.0.join("drafts");
    let p = tmp.project();
    let mut draft = Draft::default();
    draft.files.push("app.mjs".into());
    draft.tests.push("app.test.mjs".into());
    draft.nodes[0].task = "keep literal app.mjs".into();
    let code = draft.nodes.iter().position(|n| n.kind == "code").unwrap();
    draft.nodes[code].detail = serde_json::json!({"paths":["app.mjs"],"sendPaths":["app.mjs"]});
    let id = catalog::save(&store, &p, &draft).unwrap();
    fs::rename(
        p.resolve("app.mjs").unwrap(),
        PathBuf::from(&p.dir).join("new.mjs"),
    )
    .unwrap();
    let p = tmp.project();
    assert!(catalog::load(&store, &id).is_err());
    let (moved, _) = catalog::relocated(&store, &id, &p, &draft, "app.mjs", "new.mjs").unwrap();
    assert_eq!(moved.files, ["new.mjs"]);
    assert_eq!(moved.tests, ["app.test.mjs"]);
    assert_eq!(moved.nodes[0].task, "keep literal app.mjs");
    assert_eq!(moved.nodes[code].detail["sendPaths"][0], "new.mjs");
    let saved = catalog::save(&store, &p, &moved).unwrap();
    assert_ne!(saved, id);
    assert!(catalog::load(&store, &saved).unwrap().1 == moved);
    fs::write(store.join(format!("{id}.json")), "{}").unwrap();
    assert!(catalog::relocated(&store, &id, &p, &draft, "app.mjs", "new.mjs").is_err());
}
#[test]
fn local_draft_is_reopened_only_if_its_immutable_export_is_unchanged() {
    let tmp = Fixture::new();
    let catalog = tmp.0.join("drafts");
    let p = tmp.project();
    let mut draft = Draft::default();
    draft.files.push("app.mjs".into());
    draft.tests.push("app.test.mjs".into());
    draft.nodes[0].task = "새 목표 · 日本語\n\"sample\" \\🧑".into();
    let id = catalog::save(&catalog, &p, &draft).unwrap();
    assert_eq!(catalog::recent(&catalog)[0].1, id);
    let (reopened, copy) = catalog::load(&catalog, &id).unwrap();
    assert_eq!(reopened.dir, p.dir);
    assert!(copy == draft);
    assert!(catalog::load(&catalog, "../bad").is_err());
    fs::write(catalog.join(format!("{id}.json")), "{}").unwrap();
    assert!(catalog::load(&catalog, &id).is_err());
    assert_eq!(
        fs::read_to_string(p.resolve("app.mjs").unwrap()).unwrap(),
        "export const value = 1\n"
    )
}
#[test]
fn native_forms_are_versioned_and_local_undo_preserves_ports() {
    let tmp = Fixture::new();
    let mut state = State {
        project: tmp.project(),
        selection: vec![2],
        ..State::default()
    };
    for i in 0..15 {
        let page = state.page();
        state.apply(&page, i, &format!("ACT\t{i}\tn{i}")).unwrap();
        let page = state.page();
        let text = page.frame(i + 1);
        let form = work::Form::parse(text.strip_prefix("FORM\t").unwrap()).unwrap();
        assert_eq!(form.fields.len(), page.fields.len());
        assert!(state.apply(&page, i + 1, &format!("ACT\t{i}\tn1")).is_err());
    }
    let orig = state.draft.clone();
    state.gesture(&["move", "2", "30", "-60", "0"]).unwrap();
    assert_eq!(state.draft.nodes[2].x, orig.nodes[2].x + 30);
    assert!(state.dirty);
    assert!(state.press("handoff", &[]).is_err());
    assert!(state.gesture(&["connect", "2", "0", "0", "1"]).is_err());
    state.gesture(&["connect", "2", "0", "0", "3"]).unwrap();
    assert_eq!(state.draft.edges.len(), orig.edges.len() - 1);
    state.gesture(&["undo", "0", "0", "0", "0"]).unwrap();
    state.gesture(&["undo", "0", "0", "0", "0"]).unwrap();
    assert!(state.draft == orig);
    state.gesture(&["redo", "0", "0", "0", "0"]).unwrap();
    assert!(state.draft != orig);
}
#[test]
fn schema_one_export() {
    let mut draft = Draft::default();
    draft.files.push("app.mjs".into());
    draft.tests.push("app.test.mjs".into());
    draft.nodes[0].task = "Fix quoted \"x\" and preserve \\ separators.\n추가".into();
    let dir = if cfg!(windows) {
        r"C:\projects\sample"
    } else {
        "/projects/sample"
    };
    let json = draft.json(dir).unwrap();
    assert!(json.contains("d7.approval"));
    assert!(json.contains(r#"\"x\""#));
    assert_eq!(json.matches(r#""from""#).count(), 16);
    println!("EXAMPLE {json}");
}

#[test]
fn repeated_agents_and_check_policy_round_trip_native_editors() {
    let temp = Fixture::new();
    let mut state = State {
        project: temp.project(),
        ..State::default()
    };
    state.draft.files.push("app.mjs".into());
    state.draft.tests.push("app.test.mjs".into());
    let original = state.draft.json(&state.project.dir).unwrap();
    assert!(
        !original.contains("\"repeat\"")
            && !original.contains("\"requireTool\"")
            && !original.contains("\"executionVersion\"")
    );
    assert!(original.contains("\"postTest\":true") && original.contains("\"maxCalls\":12"));
    let edit = |state: &mut State, i: usize, updates: &[(usize, &str)]| {
        state.selection = vec![i];
        state.screen = Screen::Edit;
        let page = state.page();
        let frame = page.frame(88);
        let form = work::Form::parse(frame.strip_prefix("FORM\t").unwrap()).unwrap();
        assert!(form.fields.len() <= 10 && form.actions.len() <= 8);
        let mut fields = form
            .fields
            .iter()
            .map(|f| f.value.clone())
            .collect::<Vec<_>>();
        for (index, value) in updates {
            fields[*index] = value.to_string()
        }
        let action = page
            .actions
            .iter()
            .position(|(_, cmd, _)| *cmd == "edit")
            .unwrap();
        let request = form.request(false, action, &fields).unwrap();
        state.apply(&page, 88, &request)
    };
    edit(&mut state, 0, &[(2, "40")]).unwrap();
    edit(&mut state, 2, &[(4, "2")]).unwrap();
    edit(
        &mut state,
        3,
        &[(4, "8"), (5, "contains"), (6, "결과 \"OK\"")],
    )
    .unwrap();
    edit(&mut state, 4, &[(4, "3"), (5, "nonempty")]).unwrap();
    edit(
        &mut state,
        6,
        &[(4, "2"), (5, "not_contains"), (6, "retry")],
    )
    .unwrap();
    edit(&mut state, 5, &[(1, "true")]).unwrap();
    edit(&mut state, 8, &[(1, "false")]).unwrap();
    let json = state.draft.json(&state.project.dir).unwrap();
    for key in [
        r#""executionVersion":2"#,
        r#""maxCalls":40"#,
        r#""repeat":{"limit":2}"#,
        r#""repeat":{"limit":8,"until":{"op":"contains","value":"결과 \"OK\""}}"#,
        r#""until":{"op":"nonempty"}"#,
        r#""requireTool":true"#,
        r#""postTest":false"#,
    ] {
        assert!(json.contains(key), "missing {key}");
    }
    assert_eq!(json.matches("\"repeat\"").count(), 4);
    assert!(state.draft.order().unwrap().contains("최대 8회"));
    assert_eq!(json.matches("\"from\"").count(), 16);
    let folder = temp.0.join("drafts");
    let id = catalog::save(&folder, &state.project, &state.draft).unwrap();
    let (_, saved) = catalog::load(&folder, &id).unwrap();
    assert!(state.draft == saved);
    assert!(edit(&mut state, 3, &[(6, "")]).is_err());
    assert!(edit(&mut state, 0, &[(2, "257")]).is_err());
    assert!(state.draft == saved);
    state.gesture(&["undo", "0", "0", "0", "0"]).unwrap();
    assert!(state.draft.nodes[8].post_test);
    state.gesture(&["redo", "0", "0", "0", "0"]).unwrap();
    assert!(state.draft == saved);
}
#[test]
fn repeat_limits_and_stop_text_are_validated() {
    for (limit, mode, value) in [
        ("0", "count", ""),
        ("9", "count", ""),
        ("1", "contains", "ok"),
        ("2", "equals", ""),
        ("2", "contains", "a\nb"),
        ("2", "nonempty", "unused"),
        ("2", "unknown", "ok"),
    ] {
        assert!(graph::Repeat::parse(limit, mode, value).is_err())
    }
    assert!(graph::Repeat::parse("2", "equals", &"한".repeat(1024)).is_ok());
    assert!(graph::Repeat::parse("2", "equals", &"한".repeat(1025)).is_err());
}
#[test]
fn marquee_duplicate_copies_internal_routes_only_and_undo_restores_original() {
    let mut state = State::default();
    let before = state.draft.clone();
    state.gesture(&["band", "0", "0", "0", "2,3,4"]).unwrap();
    assert!(state.gesture(&["band", "0", "0", "0", "3,3"]).is_err());
    assert_eq!(state.selection, [2, 3, 4]);
    state.gesture(&["clone", "0", "0", "0", "0"]).unwrap();
    let start = before.nodes.len();
    assert_eq!(state.selection, [start, start + 1, start + 2]);
    let internal = before
        .routes()
        .into_iter()
        .filter(|(i, j, _)| (2..5).contains(i) && (2..5).contains(j))
        .count();
    assert_eq!(state.draft.routes().len(), before.routes().len() + internal);
    state.gesture(&["undo", "0", "0", "0", "0"]).unwrap();
    assert!(state.draft == before);
}
