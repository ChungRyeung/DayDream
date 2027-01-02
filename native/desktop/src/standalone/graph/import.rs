//! Convert schema-1 workflow documents to editable, typed drafts.
//! Never execute incoming data, change working folders, or silently drop an
//! option. Unknown behavior stays available in the original file/reader.
use super::*;
use std::collections::BTreeSet;

const LOSS: &str =
    "이 그래프에는 편집기로 옮길 수 없는 설정이나 연결이 있습니다. 원본은 그대로 두었습니다.";
fn strings(v: &Value) -> Result<Vec<String>> {
    if v.is_null() {
        return Ok(vec![]);
    }
    v.as_array()
        .ok_or(LOSS)?
        .iter()
        .map(|s| s.as_str().map(str::to_string).ok_or(LOSS))
        .collect()
}
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or_default()
}
fn safe(s: &str) -> String {
    s.chars()
        .filter(|c| c.is_alphanumeric() || "-_. ".contains(*c))
        .take(50)
        .collect()
}
fn node_hint(node: &Value) -> String {
    format!(
        "{} ({})",
        safe(text(&node["label"])),
        safe(text(&node["id"]))
    )
}
fn mismatch(out: &Value, src: &Value) -> String {
    match src {
        Value::Object(m) => m
            .iter()
            .find_map(|(k, v)| {
                if out.get(k).is_some_and(|a| covers(a, v)) {
                    return None;
                }
                Some(format!(
                    "{} {}",
                    safe(k),
                    if out.get(k).is_some() {
                        mismatch(&out[k], v)
                    } else {
                        String::new()
                    }
                ))
            })
            .unwrap_or_default(),
        Value::Array(a) => a
            .iter()
            .enumerate()
            .find_map(|(i, v)| {
                (!covers(&out[i], v)).then(|| {
                    format!(
                        "#{} {} {}",
                        i + 1,
                        if v.get("id").is_some() {
                            node_hint(v)
                        } else {
                            String::new()
                        },
                        mismatch(&out[i], v)
                    )
                })
            })
            .unwrap_or_default(),
        _ => String::new(),
    }
}
fn covers(edited: &Value, source: &Value) -> bool {
    match source {
        Value::Object(obj) => {
            edited.is_object()
                && obj
                    .iter()
                    .all(|(k, value)| edited.get(k).is_some_and(|item| covers(item, value)))
        }
        Value::Array(items) => edited.as_array().is_some_and(|out| {
            out.len() == items.len() && out.iter().zip(items).all(|(a, b)| covers(a, b))
        }),
        _ => edited == source,
    }
}

impl Draft {
    // Legacy reviewWave() waited for the terminal read-only planner without
    // an explicit dependency. Surface that advisory edge, retaining every
    // original direct reviewer-to-approval link. The host independently
    // rechecks the source, merge and each final reviewer before launch.
    fn expose_review_summary(&mut self) -> Result<()> {
        if self.scope != "applicable" {
            return Ok(());
        }
        let Some(gate) = self.nodes.iter().position(|n| n.kind == "approval") else {
            return Ok(());
        };
        let links = self.routes();
        let sources = |target, port: &str| {
            links
                .iter()
                .filter(|(_, to, (_, input))| *to == target && input == port)
                .map(|(i, _, (signal, _))| (*i, signal.as_str()))
                .collect::<Vec<_>>()
        };
        let votes = sources(gate, "reviews");
        let mut summaries = vec![];
        for (i, n) in self.nodes.iter().enumerate() {
            if n.kind != "plan"
                || n.detail["readOnly"] != true
                || n.detail["orchestrator"] == true
                || links.iter().any(|(a, _, _)| *a == i)
                || !sources(i, "when").is_empty()
            {
                continue;
            }
            let merged = sources(i, "results");
            let &[(group, "results")] = merged.as_slice() else {
                continue;
            };
            if self.nodes[group].kind != "merge" {
                continue;
            }
            let items = sources(group, "items");
            if items.len()>=2&&items.iter().all(|&(j,out)|out=="findings"&&self.nodes[j].kind=="review"&&votes.contains(&(j,out))
                 &&matches!(sources(j,"target").as_slice(),[(check,"final")] if self.nodes[*check].kind=="check")){
                summaries.push(i);
            }
        }
        for i in summaries {
            self.link(i, gate, ("plan".into(), "summary".into()))?;
        }
        Ok(())
    }
    pub fn from_document(
        raw: &str,
        resolve: impl Fn(&Value) -> Result<Value>,
    ) -> Result<(String, Self)> {
        Self::convert_document(raw, resolve, &mut String::new())
    }
    pub fn import_review(
        raw: &str,
        resolve: impl Fn(&Value) -> Result<Value>,
    ) -> std::result::Result<(String, Self), String> {
        let mut key = String::new();
        Self::convert_document(raw,resolve,&mut key).map_err(|e|{
            if key.is_empty(){e.into()}else{format!("{key} · {e} 실행 결과가 달라질 수 있어 가져오기를 중지했습니다. 원본은 유지됩니다.")}
        })
    }
    fn convert_document(
        raw: &str,
        resolve: impl Fn(&Value) -> Result<Value>,
        key: &mut String,
    ) -> Result<(String, Self)> {
        if raw.len() > 524_288 {
            return Err("캔버스 파일은 최대 512 KiB입니다.");
        }
        let mut src: Value =
            serde_json::from_str(raw.trim_start_matches('\u{feff}')).map_err(|_| LOSS)?;
        if let Some(plan) = src.get("costPlan") {
            dd_client::cost::rows(plan)?;
        }
        // An older single new-test definition used a workspace path and
        // separate source module. Preserve both as an editable proof row.
        let creates = src["nodes"]
            .as_array()
            .into_iter()
            .flatten()
            .find(|n| n["kind"] == "Workspace")
            .and_then(|n| n["config"]["create"].as_array())
            .cloned()
            .unwrap_or_default();
        if let [file] = creates.as_slice()
            && let Some(item) = src["nodes"]
                .as_array_mut()
                .and_then(|ns| ns.iter_mut().find(|n| n["kind"] == "Check"))
        {
            let c = &mut item["config"];
            if c["redGreen"] == true
                && text(&c["proofRows"]).trim().is_empty()
                && !text(&c["testModule"]).is_empty()
            {
                let vals = [
                    file,
                    &c["testId"],
                    &c["assertion"],
                    &c["expected"],
                    &c["testModule"],
                ]
                .map(text);
                if vals
                    .iter()
                    .any(|v| v.is_empty() || v.contains(['|', '\n', '\r']))
                {
                    return Err(LOSS);
                }
                let row = vals.join(" | ");
                for k in ["testId", "assertion", "expected", "newTest", "testModule"] {
                    c.as_object_mut().ok_or(LOSS)?.remove(k);
                }
                c["proofRows"] = row.into();
            }
        }
        if src["schema"] != 1 {
            return Err(LOSS);
        }
        let mut draft = Self {
            cost_plan: src["costPlan"].clone(),
            stop_at: src
                .get("stopAt")
                .map(|v| v.as_str().map(str::to_owned).ok_or(LOSS))
                .transpose()?,
            execution_version: match src.get("executionVersion") {
                Some(v) if v == 1 => Some(1),
                Some(v) if v == 2 => Some(2),
                Some(_) => return Err("지원하지 않는 실행 버전입니다. 원본은 그대로 두었습니다."),
                None => None,
            },
            nodes: vec![],
            edges: vec![],
            name: src["name"].as_str().ok_or(LOSS)?.into(),
            scope: src["scope"].as_str().ok_or(LOSS)?.into(),
            local_only: src["localOnly"] == true,
            parallel: src["maxParallel"]
                .as_u64()
                .unwrap_or(4)
                .try_into()
                .map_err(|_| LOSS)?,
            max_calls: src["maxCalls"]
                .as_u64()
                .unwrap_or(12)
                .try_into()
                .map_err(|_| LOSS)?,
            timeout: src["timeoutSec"]
                .as_u64()
                .unwrap_or(480)
                .try_into()
                .map_err(|_| LOSS)?,
            ..Self::default()
        };
        let mut root = None;
        let answers = src["answers"].clone();
        let nodes = src["nodes"]
            .as_array_mut()
            .filter(|a| !a.is_empty() && a.len() <= 48)
            .ok_or(LOSS)?;
        let reflow = nodes
            .iter()
            .all(|n| ["x", "y"].iter().all(|k| n[*k].as_i64().unwrap_or(0) == 0));
        for item in nodes {
            *key = node_hint(item);
            let cfg = &item["config"];
            let kind = text(&item["kind"]).to_ascii_lowercase();
            let role = if kind == "agent" {
                text(&cfg["role"])
            } else {
                &kind
            };
            let mut node = Node::new(
                role,
                item["x"]
                    .as_i64()
                    .unwrap_or(0)
                    .try_into()
                    .map_err(|_| LOSS)?,
                item["y"]
                    .as_i64()
                    .unwrap_or(0)
                    .try_into()
                    .map_err(|_| LOSS)?,
            )?;
            node.id = text(&item["id"]).into();
            if !wires::id(&node.id) {
                return Err(LOSS);
            }
            node.name = match text(&item["label"]) {
                "" => node.name,
                name => name.into(),
            };
            let mut options = cfg.as_object().ok_or(LOSS)?.clone();
            if node.agent() || role == "settings" {
                for (i, k) in ["skills", "contexts", "hooks"].into_iter().enumerate() {
                    node.refs[i] = strings(&cfg[k])?;
                    if role != "settings" || cfg.get(k).is_none() {
                        options.remove(k);
                    } else {
                        options.insert(k.into(), json!([]));
                    }
                }
            }
            if node.agent() {
                node.provider = text(&cfg["provider"]).into();
                node.model = text(&cfg["model"]).into();
                node.task = text(&cfg["instruction"]).into();
                if let Some(rep) = cfg.get("repeat") {
                    let until = &rep["until"];
                    node.repeat = Repeat::parse(
                        &rep["limit"].to_string(),
                        until["op"].as_str().unwrap_or("count"),
                        text(&until["value"]),
                    )?;
                }
                for key in ["provider", "role", "model", "instruction", "repeat"] {
                    options.remove(key);
                }
                if cfg["required"] == true {
                    options.remove("required");
                }
                if cfg["paths"] == json!([]) {
                    options.remove("paths");
                }
                if let Some(unknown) = options.keys().find(|k| {
                    !matches!(
                        k.as_str(),
                        "required"
                            | "effort"
                            | "outputTokens"
                            | "localSteps"
                            | "localCheck"
                            | "localDetail"
                            | "research"
                            | "inheritance"
                            | "contextMode"
                            | "skillsMode"
                            | "memoryIdsMode"
                            | "hooksMode"
                            | "modelMode"
                            | "memoryIds"
                            | "readOnly"
                            | "group"
                            | "groupId"
                            | "groupAttempts"
                            | "readPaths"
                            | "sendPaths"
                            | "paths"
                            | "orchestrator"
                            | "task"
                            | "context"
                    )
                }) {
                    key.push_str(&format!(" · config.{}", safe(unknown)));
                    return Err(LOSS);
                }
                if !options.is_empty() {
                    node.detail = Value::Object(options)
                }
            } else {
                match role {
                    "input" => {
                        node.task = text(&cfg["goal"]).into();
                        if cfg.get("targets").is_some() && cfg["targets"] != json!([]) {
                            node.detail = json!({"targets":cfg["targets"]})
                        }
                    }
                    "workspace" => {
                        if root.replace(text(&cfg["dir"]).to_string()).is_some() {
                            return Err(LOSS);
                        }
                        draft.files = strings(&cfg["files"])?;
                        draft.targets = strings(&cfg["moveTargets"])?;
                        draft.tests = strings(&cfg["tests"])?;
                    }
                    "apply" => node.post_test = cfg["postTest"] == true,
                    "approval" => {}
                    "check" => {
                        node.require_tool = cfg["requireTool"] == true;
                        if cfg["mode"] == "compete"
                            || cfg["redGreen"] == true
                            || cfg["requireTest"] != true
                            || cfg.get("join").is_some()
                        {
                            node.detail = json!({"mode":cfg["mode"].as_str().unwrap_or("integrate"),"join":cfg["join"].as_str().unwrap_or("all_succeeded"),"minSuccess":cfg["minSuccess"].as_u64().unwrap_or(1),"requireTest":cfg["requireTest"]==true});
                        }
                        if cfg["redGreen"] == true {
                            node.require_tool = true;
                            for k in [
                                "redGreen",
                                "testId",
                                "assertion",
                                "expected",
                                "proofRunner",
                                "proofRows",
                                "newTest",
                                "testModule",
                            ] {
                                if let Some(v) = cfg.get(k) {
                                    node.detail[k] = v.clone()
                                }
                            }
                        }
                    }
                    "subflow" => node.detail = resolve(cfg)?,
                    "retry" | "condition" | "human" | "merge" | "settings" | "fanout" => {
                        node.detail = Value::Object(options);
                        let d = node.detail.as_object_mut().ok_or(LOSS)?;
                        match role {
                            "human" => {
                                d.entry("choices").or_insert(json!([]));
                                if let Some(answer) = answers.get(&node.id) {
                                    d.insert("answer".into(), answer.clone());
                                }
                            }
                            "settings" => {
                                if !d.contains_key("settingPin") {
                                    d.entry("context").or_insert(json!(""));
                                }
                            }
                            "retry" => {
                                d.entry("role").or_insert(json!("auto"));
                                d.entry("timeoutSec").or_insert(json!(480));
                            }
                            "fanout" => {
                                for member in d
                                    .get_mut("agents")
                                    .and_then(Value::as_array_mut)
                                    .ok_or(LOSS)?
                                {
                                    let config = member
                                        .get_mut("config")
                                        .and_then(Value::as_object_mut)
                                        .ok_or(LOSS)?;
                                    config.entry("instruction").or_insert(json!(""));
                                    config.entry("model").or_insert(json!(""));
                                }
                            }
                            _ => {}
                        }
                    }
                    _ => return Err(LOSS),
                }
            }
            if item["label"] == "" {
                item.as_object_mut().ok_or(LOSS)?.remove("label");
            }
            // Both encodings mean "choose the model at run time". The
            // native exporter omits the empty model ID from an Agent.
            if node.agent() && item["config"]["model"] == "" {
                item["config"].as_object_mut().ok_or(LOSS)?.remove("model");
            }
            if node.agent() && item["config"]["contexts"] == json!([]) {
                item["config"]
                    .as_object_mut()
                    .ok_or(LOSS)?
                    .remove("contexts");
            }
            if let Err(e) = node.check_web_options() {
                let relevant = node
                    .detail
                    .as_object()
                    .into_iter()
                    .flat_map(|m| m.keys())
                    .take(8)
                    .map(|k| safe(k))
                    .collect::<Vec<_>>();
                key.push_str(&format!(" · {}", relevant.join(", ")));
                return Err(e);
            }
            draft.nodes.push(node);
        }
        *key = "Workspace.dir".into();
        let dir = root.ok_or(LOSS)?;
        *key = "연결 · edges".into();
        let endpoint = |s: &Value| -> Result<(usize, String)> {
            let (id, port) = text(s).split_once('.').ok_or(LOSS)?;
            let idx = draft.nodes.iter().position(|n| n.id == id).ok_or(LOSS)?;
            Ok((idx, port.into()))
        };
        let mut links = vec![];
        let mut seen = BTreeSet::new();
        for e in src["edges"]
            .as_array()
            .filter(|v| v.len() <= 256)
            .ok_or(LOSS)?
        {
            if e.as_object().is_none_or(|o| o.len() != 2) {
                return Err(LOSS);
            }
            let (i, a) = endpoint(&e["from"])?;
            let (j, b) = endpoint(&e["to"])?;
            let link = (i, j, a, b);
            if !seen.insert(link.clone()) {
                return Err(LOSS);
            }
            links.push(link);
        }
        for (i, j, a, b) in links {
            draft.link(i, j, (a, b))?;
        }
        let after = draft
            .routes()
            .into_iter()
            .map(|(i, j, (a, b))| (i, j, a, b))
            .collect::<BTreeSet<_>>();
        if after != seen {
            return Err(LOSS);
        }
        *key = "그래프 설정".into();
        let out: Value = serde_json::from_str(&draft.json(&dir)?).map_err(|_| LOSS)?;
        // The checked links may differ only in order when bundled checks were split.
        let obj = src.as_object_mut().ok_or(LOSS)?;
        obj.remove("edges");
        for k in ["resolved", "fragments"] {
            if obj.get(k) == Some(&json!([])) {
                obj.remove(k);
            }
        }
        if obj.get("answers") == Some(&json!({})) {
            obj.remove("answers");
        }
        if !covers(&out, &src) {
            *key = mismatch(&out, &src);
            return Err(LOSS);
        }
        if draft.execution_version.is_none() {
            draft.expose_review_summary()?
        }
        if reflow {
            draft.arrange()?
        }
        Ok((dir, draft))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        standalone::{Screen, State},
        work::Form,
    };
    #[test]
    fn options_targets_and_optional_review_survive_web_roundtrip() {
        let docs: Value = serde_json::from_str(include_str!("web-presets.json")).unwrap();
        let mut src = docs["gemma-team"].clone();
        src["nodes"][0]["config"]["targets"] = json!(["test_sum"]);
        let cfg = &mut src["nodes"][3]["config"];
        cfg["outputTokens"] = json!(1536);
        cfg["contexts"] = json!([]);
        cfg["localSteps"] = json!(3);
        cfg["localCheck"] = json!(true);
        cfg["localDetail"] = json!(true);
        cfg["inheritance"] = json!("replace");
        src["nodes"][6]["config"]["required"] = json!(false);
        let (dir, d) = Draft::import_review(&src.to_string(), |_| Err(BAD)).unwrap();
        let after: Value = serde_json::from_str(&d.json(&dir).unwrap()).unwrap();
        for k in [
            "outputTokens",
            "localSteps",
            "localCheck",
            "localDetail",
            "inheritance",
        ] {
            assert_eq!(after["nodes"][3]["config"][k], src["nodes"][3]["config"][k]);
        }
        assert_eq!(after["nodes"][0]["config"]["targets"], json!(["test_sum"]));
        assert_eq!(after["nodes"][6]["config"]["required"], false);
        src["nodes"][3]["config"]["futureFlag"] = json!("private value");
        let err = Draft::import_review(&src.to_string(), |_| Err(BAD))
            .err()
            .unwrap();
        assert!(
            err.contains("fix") && err.contains("futureFlag") && !err.contains("private value")
        );
    }
    #[test]
    fn legacy_filter_retains_version_answers_and_ports() {
        let mut doc = json!({
            "schema":1, "executionVersion":1, "name":"Static", "scope":"applicable", "localOnly":true,
            "nodes":[
                {"id":"input","kind":"Input","config":{"goal":"apply fix"}},
                {"id":"ws","kind":"Workspace","config":{"dir":"C:\\example","files":["code.py"]}},
                {"id":"choice","kind":"Human","config":{"question":"Which task?","choices":["fix","test"]}},
                {"id":"route","kind":"Condition","config":{"op":"equals","value":"fix"}},
                {"id":"a","kind":"Agent","config":{"role":"code","provider":"ollama"}},
                {"id":"b","kind":"Agent","config":{"role":"code","provider":"ollama"}},
                {"id":"check","kind":"Check","config":{"requireTest":false}},
                {"id":"gate","kind":"Approval","config":{}},
                {"id":"end","kind":"Apply","config":{}}
            ],"answers":{"choice":"fix"}
        });
        doc["edges"] = json!(
            [
                ("choice.answer", "route.source"),
                ("route.yes", "a.when"),
                ("route.no", "b.when"),
                ("input.request", "a.request"),
                ("input.request", "b.request"),
                ("ws.workspace", "a.workspace"),
                ("ws.workspace", "b.workspace"),
                ("a.patch", "check.patches"),
                ("b.patch", "check.patches"),
                ("check.final", "gate.final"),
                ("check.finalChecks", "gate.checks"),
                ("check.final", "end.final"),
                ("check.finalChecks", "end.checks"),
                ("gate.approval", "end.approval")
            ]
            .map(|(from, to)| json!({"from":from,"to":to}))
        );
        for answer in ["fix", "test"] {
            doc["answers"]["choice"] = answer.into();
            dd_host::validate_canvas(&doc.to_string()).unwrap();
            let (path, draft) = Draft::from_document(&doc.to_string(), |_| Err(LOSS)).unwrap();
            let out = draft.json(&path).unwrap();
            let copy: Value = serde_json::from_str(&out).unwrap();
            assert_eq!(copy["executionVersion"], 1);
            assert_eq!(copy["answers"], doc["answers"]);
            dd_host::validate_canvas(&out).unwrap();
        }
        doc["executionVersion"] = 3.into();
        assert!(Draft::from_document(&doc.to_string(), |_| Err(LOSS)).is_err());
    }
    #[test]
    fn web_template_imports_cover_every_runnable_fixture() {
        let fixtures: BTreeMap<String, Value> =
            serde_json::from_str(include_str!("web-presets.json")).unwrap();
        assert_eq!(fixtures.len(), 15);
        let mut failures = vec![];
        for (key, doc) in fixtures {
            let result = Draft::from_document(&doc.to_string(), |_| Err(LOSS))
                .map_err(String::from)
                .and_then(|(path, mut draft)| {
                    draft.arrange()?;
                    draft.order()?;
                    let visual = draft.visual(1, &[], true);
                    let expected = doc["edges"].as_array().unwrap().len()
                        + usize::from(key == "merge-reviews");
                    assert_eq!(visual.split('\t').nth(5).unwrap(), expected.to_string());
                    assert_eq!(
                        draft.nodes.len(),
                        doc["nodes"].as_array().unwrap().len(),
                        "{key}"
                    );
                    let mut state = State {
                        draft: draft.clone(),
                        screen: Screen::Edit,
                        ..State::default()
                    };
                    for (idx, node) in draft.nodes.iter().enumerate() {
                        state.selection = vec![idx];
                        let frame = state.page().frame(1);
                        let form = Form::parse(frame.strip_prefix("FORM\t").unwrap())
                            .unwrap_or_else(|| panic!("편집할 수 없는 노드 {key} / {}", node.id));
                        assert!(!form.fields.is_empty());
                        assert_eq!(form.fields[0].value, node.name);
                    }
                    let raw = draft.json(&path)?;
                    dd_host::validate_canvas(&raw)
                });
            if let Err(error) = result {
                failures.push((key, error))
            }
        }
        assert!(failures.is_empty(), "지원하지 않는 예제: {failures:?}");
    }
    #[test]
    fn synthesis_is_advisory_and_cannot_substitute_a_reviewer() {
        let docs: Value = serde_json::from_str(include_str!("web-presets.json")).unwrap();
        let (path, draft) =
            Draft::from_document(&docs["merge-reviews"].to_string(), |_| Err(LOSS)).unwrap();
        let mut raw: Value = serde_json::from_str(&draft.json(&path).unwrap()).unwrap();
        assert!(
            raw["edges"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["from"] == "digest.plan" && e["to"] == "approval.summary")
        );
        dd_host::validate_canvas(&raw.to_string()).unwrap();
        raw["edges"]
            .as_array_mut()
            .unwrap()
            .retain(|e| !(e["from"] == "coverage.findings" && e["to"] == "approval.reviews"));
        assert_eq!(
            dd_host::validate_canvas(&raw.to_string()).unwrap_err(),
            "INVALID_REVIEW_SUMMARY"
        );
    }
}
