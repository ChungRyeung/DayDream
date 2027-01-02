//! Selection never mutates a draft or a running instance. Only the host can
//! determine which results are still reusable and validate a preview seal.
use super::{INVALID, Reply, Runner, Screen, State, Tab, call};
use crate::standalone::ui::Page;
use serde_json::{Value, json};
use std::collections::BTreeMap;

#[derive(Default)]
pub(super) struct Panel {
    source: String,
    target: String,
    projection: String,
    from: Vec<String>,
    edits: BTreeMap<String, Value>,
    mode: String,
    raw: String,
    seal: String,
    summary: String,
}

fn lang(ko: &'static str, en: &'static str) -> &'static str {
    if crate::prefs::english() { en } else { ko }
}

impl State {
    pub(super) fn output_action(&mut self, cmd: &str, values: &[String]) -> Reply<()> {
        let current = self.draft.json(&self.project.dir)?;
        let runner = &mut self.runner;
        if cmd == "rt.output" {
            runner.view(Tab::Output);
            let mut selected = String::new();
            for (i, n) in self.draft.nodes.iter().enumerate() {
                if n.agent() || matches!(n.kind.as_str(), "merge" | "check" | "approval" | "apply")
                {
                    let key = self.draft.node_id(i);
                    if self.selection.first() == Some(&i) {
                        selected = key.clone();
                    }
                    runner.choices.push((format!("{} · {key}", n.name), key));
                }
            }
            if runner.choices.is_empty() {
                return Err("실행할 출력이 없습니다.".into());
            }
            runner.replay = Panel {
                source: current,
                target: selected,
                ..Panel::default()
            };
            self.screen = Screen::Run;
            return Ok(());
        }
        if runner.tab != Tab::Output || runner.replay.source != current {
            return Err("초안이 바뀌었습니다. 출력을 다시 선택하세요.".into());
        }
        match cmd {
            "rt.output_preview" => {
                let target = runner.field(values)?.to_string();
                let output = call("project-output", &[&current, &target])?;
                let v: Value = serde_json::from_str(&output).map_err(|_| INVALID)?;
                let list = v["nodes"]
                    .as_array()
                    .ok_or(INVALID)?
                    .iter()
                    .map(|node| {
                        let c = &node["config"];
                        format!(
                            "{} · {}  {} {}",
                            node["id"].as_str().unwrap_or(""),
                            node["label"]
                                .as_str()
                                .or(node["kind"].as_str())
                                .unwrap_or(""),
                            c["provider"].as_str().unwrap_or(""),
                            c["model"].as_str().unwrap_or("")
                        )
                    })
                    .collect::<Vec<_>>()
                    .join("\n");
                let effect = if v["scope"] == "applicable" {
                    lang(
                        "전체 적용 경로 · 검사 후 별도 승인 필요",
                        "Full apply path · approval required after checks",
                    )
                } else {
                    lang(
                        "선택 출력 · 승인 및 원본 적용 없음",
                        "Output only · no approval or apply",
                    )
                };
                runner.replay.target = target;
                runner.replay.summary = format!("{effect}\n\n{list}");
                runner.replay.projection = output;
            }
            "rt.output_back" => {
                runner.replay.summary.clear();
                runner.replay.projection.clear();
            }
            "rt.output_start" if !runner.replay.projection.is_empty() => {
                let output = call("project-output", &[&current, &runner.replay.target])?;
                if output != runner.replay.projection {
                    return Err("출력 범위가 바뀌었습니다. 다시 검토하세요.".into());
                }
                let id = call("start", &[&output])?;
                self.linked = Some((
                    id.trim().to_owned(),
                    self.project.dir.clone(),
                    self.draft.clone(),
                ));
                runner.replay = Panel::default();
                runner.open(id.trim())?;
            }
            _ => return Err(INVALID.into()),
        }
        Ok(())
    }
}

impl Runner {
    pub(super) fn output_page(&self) -> Page {
        let p = &self.replay;
        let mut q = Page::new(
            lang("여기까지 실행", "Run through node"),
            lang(
                "선택한 출력과 선행 연결만 새 실행에 포함합니다. 원래 캔버스는 그대로 유지합니다. 적용 노드를 선택한 경우에만 기존 승인 절차를 거칩니다.",
                "Run the selected output and its dependencies. The draft is preserved. Only an Apply endpoint includes the approval process.",
            ),
        );
        if p.projection.is_empty() {
            q.choice(lang("출력 노드", "Output node"), &p.target, &self.choices);
            q.btn(lang("실행 범위 확인", "Preview scope"), "rt.output_preview");
        } else {
            q.body.push_str(&format!("\n\n{}\n{}", p.target, p.summary));
            q.confirm(
                lang("선택 범위 시작", "Start selection"),
                "rt.output_start",
                lang(
                    "표시된 범위로 새 사본을 만들까요?",
                    "Create a new working copy for this selection?",
                ),
            );
            q.btn(lang("출력 다시 선택", "Choose output"), "rt.output_back");
        }
        q.btn(lang("실행 준비", "Prepare"), "n10");
        q.btn(lang("캔버스", "Canvas"), "home");
        q
    }
    pub(super) fn can_replay(&self) -> bool {
        self.idle_draft() || matches!(self.snap.state.as_str(), "completed" | "waiting_selection")
    }
    fn replay_choices(&self) -> Vec<(String, String)> {
        self.snap
            .steps
            .iter()
            .map(|s| {
                let mark = if self.replay.from.contains(&s.id) {
                    "✓"
                } else {
                    "·"
                };
                (
                    format!("{mark} {} · {} · {}", s.label, s.id, super::phase(&s.state)),
                    s.id.clone(),
                )
            })
            .collect()
    }
    pub(super) fn replay_page(&self) -> Page {
        let p = &self.replay;
        let mut q = Page::new(
            lang("부분 재실행", "Partial replay"),
            format!(
                "{}  {}\n\n{}",
                lang("기준 실행", "Source"),
                p.source,
                p.summary
            ),
        );
        if p.seal.is_empty() {
            q.body.push_str(&format!("{}  {}\n{}\n\n{}",lang("다시 계산","Recalculate"),p.from.join(" · "),
                lang("선택 단계와 의존하는 후속 작업을 다시 계산합니다. 모델과 지시는 원하는 역할만 변경하세요.",
                     "Recompute the selection and downstream steps. Model and instruction changes are optional."),
                lang("비교는 기존 검토를 유지합니다. 대체는 새 사본이 준비되면 이전 실행과 승인 대상을 닫습니다. 검사와 전송 동의는 다시 받습니다.",
                     "Compare preserves the original review. Replace closes the older run and approval when the new copy is ready. Checks and consent are renewed.")));
            for (id, edit) in &p.edits {
                q.body.push_str(&format!(
                    "\n{id}  {}  {}",
                    edit["model"].as_str().unwrap_or(""),
                    edit["instruction"].as_str().unwrap_or("")
                ));
            }
            q.choice(
                lang("다시 계산할 단계", "Step"),
                &p.target,
                &self.replay_choices(),
            );
            q.choice(
                lang("기존 검토 처리", "Review handling"),
                &p.mode,
                &[
                    (
                        lang(
                            "비교용 새 실행 · 기존 검토 보존",
                            "Compare · preserve review",
                        )
                        .into(),
                        "compare".into(),
                    ),
                    (
                        lang(
                            "기존 실행 대체 · 기존 검토 닫기",
                            "Replace · close old review",
                        )
                        .into(),
                        "replace".into(),
                    ),
                ],
            );
            q.entry(
                lang("선택 역할의 새 모델 · 선택 사항", "New model · optional"),
                'e',
                "",
            );
            q.entry(
                lang(
                    "선택 역할의 새 지시 · 선택 사항",
                    "New instruction · optional",
                ),
                'm',
                "",
            );
            q.btn(lang("선택 추가 · 변경", "Add or update"), "rt.replay_add");
            q.btn(lang("선택 제외", "Remove"), "rt.replay_remove");
            q.btn(
                lang("영향 미리 보기", "Preview impact"),
                "rt.replay_preview",
            );
        } else {
            q.confirm(
                lang("확인 후 진행", "Continue"),
                "rt.replay_start",
                lang(
                    "표시한 영향과 기존 검토 처리 방식대로 진행할까요?",
                    "Proceed with the displayed impact on the original review?",
                ),
            );
            if p.mode != "rewind" {
                q.btn(lang("대상 변경", "Edit selection"), "rt.replay_back");
            }
        }
        q.btn(lang("노드로", "Back to node"), "rt.node");
        q
    }
    fn replay_summary(&self, plan: &Value) -> String {
        let names = |key: &str| {
            let labels = plan[key]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|id| self.snap.steps.iter().find(|s| id == &s.id))
                .map(|s| format!("{} ({})", s.label, s.id))
                .collect::<Vec<_>>();
            if labels.is_empty() {
                "—".to_string()
            } else {
                labels.join(", ")
            }
        };
        let mode = match plan["mode"].as_str() {
            Some("compare") => lang(
                "비교용 새 실행 · 기존 검토 유지",
                "New comparison · preserve review",
            ),
            Some("replace") => lang(
                "기존 실행 대체 · 이전 실행 종료",
                "Replace · close previous run",
            ),
            _ => lang(
                "기존 실행 다시 진행 · 현재 사본에서 재개",
                "Continue the existing run with this draft",
            ),
        };
        let approval = match plan["approval"].as_str() {
            Some("preserve") => lang("기존 승인 대상 유지", "Preserve original approval"),
            Some("invalidate") => lang("기존 승인 무효화", "Invalidate previous approval"),
            _ => lang("이전 승인 없음", "No prior approval"),
        };
        format!(
            "{mode}\n{approval}\n\n{}  {}\n{}  {}\n{}  {}\n{}  {}\n{}  {}\n\n{}",
            lang("선택", "Selection"),
            names("from"),
            lang("변경된 역할", "Edited"),
            names("edited"),
            lang("재사용할 결과", "Reuse"),
            names("reuse"),
            lang("다시 호출할 후보", "Rerun candidates"),
            names("rerun"),
            lang("영향받는 단계", "Affected steps"),
            names("affected"),
            lang(
                "새 실행에는 이전 승인·검사 증명·유료 호출 동의·참여 터미널을 넘기지 않습니다. 분기 결과에 따라 실제 호출 수가 달라집니다.",
                "New runs never inherit approval, check receipts, API consent or live terminals. Branches may reduce the number of calls."
            )
        )
    }
    pub(super) fn replay_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let run = self.snap.run.clone();
        if cmd == "rt.replay" || cmd == "rt.rewind" {
            let rewind = cmd == "rt.rewind";
            if !self.can_replay() || (rewind && (self.tab != Tab::Control || !self.can_rewind())) {
                return Err(INVALID.into());
            }
            let target = self.step()?.id.clone();
            self.view(Tab::Replay);
            self.replay = Panel {
                source: run.clone(),
                from: vec![target.clone()],
                target,
                mode: if rewind { "rewind" } else { "compare" }.into(),
                ..Panel::default()
            };
            if !rewind {
                return Ok(String::new());
            }
        }
        if self.tab != Tab::Replay || run != self.replay.source || !self.can_replay() {
            return Err(INVALID.into());
        }
        match cmd {
            "rt.replay_start" if !self.replay.seal.is_empty() => {
                let id = call(
                    "replay",
                    &[&run, "start", &self.replay.raw, &self.replay.seal],
                )?;
                self.replay = Panel::default();
                self.open(id.trim())?;
                return Ok(String::new());
            }
            "rt.replay_back" => {
                self.replay.seal.clear();
                self.replay.summary.clear();
                return Ok(String::new());
            }
            "rt.replay_add" | "rt.replay_remove" | "rt.replay_preview"
                if self.replay.seal.is_empty() =>
            {
                let [id, mode, model, instruction] = args else {
                    return Err(INVALID.into());
                };
                let step = self
                    .snap
                    .steps
                    .iter()
                    .find(|s| s.id == *id)
                    .ok_or(INVALID)?;
                if !matches!(mode.as_str(), "compare" | "replace") {
                    return Err(INVALID.into());
                }
                let p = &mut self.replay;
                p.mode = mode.clone();
                p.target = id.clone();
                if cmd == "rt.replay_remove" {
                    p.from.retain(|s| s != id);
                    p.edits.remove(id);
                    return Ok(String::new());
                }
                let edited = !model.trim().is_empty() || !instruction.trim().is_empty();
                if edited {
                    if step.provider.is_empty() {
                        return Err("모델과 지시는 에이전트에서만 변경할 수 있습니다.".into());
                    }
                    let mut changes = json!({});
                    if !model.trim().is_empty() {
                        changes["model"] = model.trim().into();
                    }
                    if !instruction.trim().is_empty() {
                        changes["instruction"] = instruction.clone().into();
                    }
                    p.edits.insert(id.clone(), changes);
                }
                if (cmd == "rt.replay_add" || edited) && !p.from.contains(id) {
                    p.from.push(id.clone());
                }
                if cmd == "rt.replay_add" {
                    return Ok(String::new());
                }
                if p.from.is_empty() {
                    return Err("다시 계산할 단계를 먼저 추가하세요.".into());
                }
            }
            "rt.rewind" => {}
            _ => return Err(INVALID.into()),
        }
        let p = &self.replay;
        let raw = json!({"mode":p.mode,"from":p.from,"edits":p.edits}).to_string();
        let data = call("replay", &[&run, "preview", &raw])?;
        let doc: Value = serde_json::from_str(&data).map_err(|_| INVALID)?;
        self.replay.summary = self.replay_summary(&doc["plan"]);
        self.replay.raw = raw;
        self.replay.seal = doc["seal"].as_str().ok_or(INVALID)?.to_owned();
        Ok(String::new())
    }
}
