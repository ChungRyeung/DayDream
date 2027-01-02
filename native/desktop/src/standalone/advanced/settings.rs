//! Settings are materialized into ordinary Settings/Agent nodes. Bindings
//! never mutate a published recipe, permission or model in the background.
use super::*;
type Reply<T> = std::result::Result<T, String>;
fn text(v: &Value) -> &str {
    v.as_str().unwrap_or("")
}
fn service(args: &[&str]) -> Reply<Value> {
    serde_json::from_str(&call("preferences", args)?).map_err(|_| BAD.into())
}

fn caption(v: &Value) -> String {
    format!("{} · v{}", text(&v["name"]), v["version"])
}
fn layers() -> [(String, String); 2] {
    [
        ("프로젝트".into(), "project".into()),
        ("레시피".into(), "recipe".into()),
    ]
}
fn describe(cfg: &Value) -> String {
    let mut out = vec![text(&cfg["context"]).to_owned()];
    if !text(&cfg["model"]).is_empty() {
        out.push(format!(
            "기본 모델  {} · {}",
            graph::display_name(text(&cfg["provider"])),
            text(&cfg["model"])
        ));
    }
    for (i, kind) in ["스킬", "컨텍스트", "훅"].iter().enumerate() {
        for item in cfg["refs"][i].as_array().into_iter().flatten() {
            out.push(format!("{kind}  {}", text(item)))
        }
    }
    out.join("\n")
}
impl State {
    fn selected_setting(&self) -> Result<&Node> {
        self.selection
            .first()
            .and_then(|&k| self.draft.nodes.get(k))
            .filter(|n| n.kind == "settings")
            .ok_or("공통 설정 노드를 먼저 선택하세요.")
    }
    fn settings_book(&mut self) -> Reply<()> {
        self.editor.body = service(&["list", &self.project.dir, &self.draft.name])?;
        self.editor.choices = self.editor.body["rows"]
            .as_array()
            .ok_or(BAD)?
            .iter()
            .map(|row| {
                let mut title = caption(row);
                for (label, k) in layers() {
                    if row["digest"] == self.editor.body[k] {
                        title.push_str(&format!(" · {label} 기본"))
                    }
                }
                (title, text(&row["digest"]).into())
            })
            .collect();
        self.panel("defaults");
        Ok(())
    }
    fn settings_preview(
        &self,
        entry: &Value,
        selection: &str,
        models: &str,
    ) -> Result<(Draft, String, usize)> {
        let cfg = &entry["config"];
        let mut draft = self.draft.clone();
        let label = caption(entry);
        let anchor = draft.free_position();
        let mut node = Node::new("settings", anchor.0, anchor.1)?;
        node.name = label.clone();
        node.refs = serde_json::from_value(cfg["refs"].clone()).map_err(|_| BAD)?;
        node.detail = json!({"context":cfg["context"],"snapshot":entry["digest"]});
        let targets = draft
            .nodes
            .iter()
            .enumerate()
            .filter_map(|(i, n)| {
                ((n.agent() || n.kind == "fanout")
                    && (selection == "all" || self.selection.contains(&i)))
                .then_some(i)
            })
            .collect::<Vec<_>>();
        if targets.is_empty() {
            return Err("연결할 에이전트 또는 병렬 팀을 선택하세요.");
        }
        let idx =
            if let Some(i) = draft.nodes.iter().position(|n| {
                n.kind == "settings" && n.detail == node.detail && n.refs == node.refs
            }) {
                i
            } else {
                draft.nodes.push(node);
                draft.nodes.len() - 1
            };
        let mut changes = vec![label, describe(cfg), "\n추가할 연결과 모델 변경".into()];
        let provider = text(&cfg["provider"]);
        let model = text(&cfg["model"]);
        let matches = |p: &str, m: &str| {
            !model.is_empty()
                && p == provider
                && model != m
                && (models == "replace" || models == "empty" && m.is_empty())
        };
        for i in targets {
            if !draft.edges.contains(&(idx, i)) {
                changes.push(format!("설정 → {}", draft.nodes[i].name));
                draft.toggle(idx, i)?;
            }
            let n = &mut draft.nodes[i];
            if n.agent() && matches(&n.provider, &n.model) {
                changes.push(format!(
                    "{} · {} → {model}",
                    n.name,
                    if n.model.is_empty() {
                        "미지정"
                    } else {
                        &n.model
                    }
                ));
                n.model = model.into();
            }
            if n.kind == "fanout" {
                for m in n.detail["agents"].as_array_mut().ok_or(BAD)? {
                    let c = &m["config"];
                    if matches(text(&c["provider"]), text(&c["model"])) {
                        changes.push(format!(
                            "{} / {} · {} → {model}",
                            n.name,
                            text(&m["id"]),
                            text(&c["model"])
                        ));
                        m["config"]["model"] = model.into();
                    }
                }
            }
        }
        if self.draft == draft {
            return Err("이미 같은 설정이 연결되어 있습니다.");
        }
        draft.validate()?;
        Ok((draft, changes.join("\n"), idx))
    }
    pub(super) fn pref_action(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        let f = |i: usize| args.get(i).map(String::as_str).ok_or(BAD);
        match cmd {
            "au.pref.open" => self.settings_book()?,
            "au.pref.edit" => {
                self.press("edit", args)?;
                self.settings_book()?;
            }
            "au.pref.publish" => {
                self.selected_setting()?;
                self.panel("publish")
            }
            "au.pref.save" if self.editor.mode == "publish" => {
                let n = self.selected_setting()?;
                let cfg = json!({"context":n.detail["context"],"refs":n.refs,"provider":f(1)?,"model":f(2)?.trim()});
                let id = call("preferences", &["publish", f(0)?.trim(), &cfg.to_string()])?;
                self.editor.pin = service(&["show", &id])?;
                self.panel("setting");
            }
            "au.pref.view" if self.editor.mode == "defaults" => {
                let digest = f(0)?;
                if !self.editor.choices.iter().any(|(_, k)| k == digest) {
                    return Err(BAD.into());
                }
                self.editor.pin = service(&["show", digest])?;
                self.panel("setting");
            }
            "au.pref.bind" | "au.pref.clear" if self.editor.mode == "setting" => {
                let layer = f(0)?;
                let key = match layer {
                    "recipe" => &self.draft.name,
                    "project" => &self.project.dir,
                    _ => return Err(BAD.into()),
                };
                let old = text(&self.editor.body[layer]);
                let new = if cmd == "au.pref.bind" {
                    text(&self.editor.pin["digest"])
                } else {
                    if old != text(&self.editor.pin["digest"]) {
                        return Err("이 버전은 선택한 범위의 기본값이 아닙니다.".into());
                    }
                    ""
                };
                call("preferences", &["bind", layer, key, old, new])?;
                self.settings_book()?;
            }
            "au.pref.preview" if self.editor.mode == "setting" => {
                let (_, preview, _) = self.settings_preview(&self.editor.pin, f(1)?, f(2)?)?;
                self.editor.preview = preview;
                self.editor.params = (f(1)?.into(), f(2)?.into());
                self.panel("review_setting");
            }
            "au.pref.apply" if self.editor.mode == "review_setting" => {
                let entry = service(&["show", text(&self.editor.pin["digest"])])?;
                let (draft, preview, index) =
                    self.settings_preview(&entry, &self.editor.params.0, &self.editor.params.1)?;
                if preview != self.editor.preview {
                    return Err("구성이 변경되었습니다. 다시 확인하세요.".into());
                }
                self.change(draft)?;
                self.selection = vec![index];
                self.screen = Screen::Home;
            }
            _ => return Err(BAD.into()),
        }
        Ok(())
    }
    pub(super) fn pref_page(&self) -> Page {
        let ed = &self.editor;
        let mut q = match ed.mode {
            "defaults" => {
                let mut q = Page::new(
                    "공유 설정 버전",
                    "프로젝트와 레시피의 기본값은 아래 목록에 표시됩니다. 버전을 확인하고 미리 본 뒤 현재 캔버스에 적용하세요. 기존 모델이나 자료는 자동으로 바뀌지 않습니다.",
                );
                if !ed.choices.is_empty() {
                    let selected = ["recipe", "project"]
                        .iter()
                        .map(|k| text(&ed.body[*k]))
                        .find(|s| !s.is_empty())
                        .unwrap_or("");
                    q.choice("저장한 버전", selected, &ed.choices);
                    q.btn("버전 확인", "au.pref.view");
                } else {
                    q.body
                        .push_str("\n공통 설정 노드를 선택해 첫 버전을 저장하세요.")
                }
                if self.selected_setting().is_ok() {
                    q.btn("새 버전 저장", "au.pref.publish")
                }
                q
            }
            "publish" => {
                let mut q = Page::new(
                    "공유 설정 저장",
                    "같은 이름으로 저장하면 다음 버전이 생깁니다. 권한과 승인은 저장되지 않습니다.",
                );
                if let Ok(n) = self.selected_setting() {
                    q.body.push_str(&format!(
                        "\n{}",
                        describe(&json!({"context":n.detail["context"],"refs":n.refs}))
                    ));
                    q.entry("설정 이름", 'e', &n.name);
                    let mut choices = vec![("모델 지정 안 함".into(), "".into())];
                    choices.extend(
                        node::providers(self.draft.local_only)
                            .into_iter()
                            .filter(|(_, v)| v != "manual"),
                    );
                    q.choice("모델 제공사", "", &choices);
                    q.entry("기본 모델 ID · 선택 사항", 'e', "");
                    q.confirm(
                        "새 버전 저장",
                        "au.pref.save",
                        "이 설정과 자료 참조를 이 PC에 새 버전으로 저장할까요?",
                    );
                }
                q.btn("목록", "au.pref.open");
                q
            }
            "setting" => {
                let mut q = Page::new(
                    "공유 설정 연결",
                    format!(
                        "{}\n{}\n\n프로젝트  {}\n레시피  {}\n기본 지정은 새 버전의 자동 적용을 허용하지 않습니다.",
                        caption(&ed.pin),
                        describe(&ed.pin["config"]),
                        self.project.dir,
                        self.draft.name
                    ),
                );
                q.choice("기본값 지정 범위", "project", &layers());
                q.choice(
                    "적용 대상",
                    "selected",
                    &[
                        ("선택한 에이전트와 팀".into(), "selected".into()),
                        ("모든 에이전트와 팀".into(), "all".into()),
                    ],
                );
                q.choice(
                    "같은 제공사 모델",
                    "keep",
                    &[
                        ("기존 모델 유지".into(), "keep".into()),
                        ("미지정만 채우기".into(), "empty".into()),
                        ("기존 모델도 교체".into(), "replace".into()),
                    ],
                );
                q.btn("적용 미리보기", "au.pref.preview");
                q.confirm("기본 지정","au.pref.bind","선택 범위의 기존 기본값을 이 버전으로 교체할까요? 현재 캔버스는 그대로 둡니다.");
                q.confirm(
                    "기본 해제",
                    "au.pref.clear",
                    "선택 범위에서 이 기본값을 해제할까요?",
                );
                q.btn("목록", "au.pref.open");
                q
            }
            _ => {
                let mut q = Page::new("설정 변경 미리보기", &ed.preview);
                q.confirm(
                    "연결 반영",
                    "au.pref.apply",
                    "표시된 연결과 모델 변경을 적용할까요? Ctrl+Z로 되돌릴 수 있습니다.",
                );
                q.btn("취소", "au.pref.open");
                q
            }
        };
        q.btn("캔버스", "home");
        q
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn settings_review_respects_provider_and_model_selection_and_undo() {
        let mut state = State::default();
        state.draft.files.push("app.mjs".into());
        state.selection = vec![2, 3];
        let original = state.draft.clone();
        let pin = json!({"name":"공유","version":1,"digest":"a".repeat(64),"config":{"context":"설계 지시","refs":[[],[],[]],"provider":"ollama","model":"example"}});
        let (next, _, _) = state.settings_preview(&pin, "selected", "empty").unwrap();
        assert_eq!(next.nodes[2].model, original.nodes[2].model);
        let (next, preview, _) = state.settings_preview(&pin, "selected", "replace").unwrap();
        assert!(preview.contains("example"));
        assert_eq!(next.nodes[2].model, "example");
        assert_eq!(next.nodes[3].model, original.nodes[3].model);
        let doc = next.json("").unwrap();
        assert!(!doc.contains("snapshot"));
        dd_host::validate_canvas(&doc).unwrap();
        state.change(next).unwrap();
        state.gesture(&["undo", "0", "0", "0", "0"]).unwrap();
        assert!(state.draft == original);
    }
}
