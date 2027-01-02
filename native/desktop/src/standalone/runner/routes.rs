//! PC-only, per-run participation review. The graph and provider IDs stay
//! unchanged. Raw model output, secrets and account state never enter the form.
use super::*;
use crate::{
    prefs::english,
    standalone::{graph::PAID, ui::Page},
};
use serde_json::{Value, json};

const PAGE: usize = 6;
const REVIEW: &str = "역할과 실행 경로를 다시 확인하세요.";
#[derive(Default)]
pub(super) struct Plan {
    graph: String,
    page: usize,
    rows: Vec<Row>,
}
struct Row {
    id: String,
    label: String,
    provider: String,
    model: String,
    choices: Vec<(String, String)>,
    selected: String,
    reason: String,
}
fn pair(kr: &'static str, en: &'static str) -> &'static str {
    if english() { en } else { kr }
}
pub(super) fn label(mode: &str) -> &'static str {
    match mode {
        "interactive" => pair("참여 CLI · 직접 입력", "Live CLI · direct input"),
        "local" => pair("로컬 모델 · 요청 시 생성", "Local · generate on request"),
        "auto" => pair(
            "로컬 자동 1회 · 결과 검토",
            "Local auto once · review output",
        ),
        "paid" => pair("유료 API · 호출별 승인", "Paid API · per-call consent"),
        "manual" => pair("수동 인계 · 직접 편집", "Manual handoff · owner edit"),
        _ => pair("실행 시 직접 선택", "Choose at this step"),
    }
}
fn reason(code: &str) -> &'static str {
    match code {
        "official" => pair(
            "CLI 확인 · 로그인·모델은 공식 화면에서 확인, 자동 요청 없음",
            "CLI found · verify login and model in the official UI. No unattended invocation.",
        ),
        "organization" => pair(
            "Gemini CLI · 조직 자격은 공식 앱에서 확인. Gemini API와 별개",
            "Gemini CLI · verify organisation access in the official app. Separate from Gemini API.",
        ),
        "cli_missing" => pair(
            "직접 입력 차단 · 지원되는 네이티브 CLI를 찾지 못함",
            "Live CLI blocked · trusted native binary unavailable",
        ),
        "restricted" => pair(
            "직접 입력 차단 · 읽기 전용 또는 비용 계획",
            "Live CLI blocked · read-only or cost plan",
        ),
        "consent" => pair(
            "등록 모델 · 예산 확인과 이번 호출 승인이 별도로 필요",
            "Configured model · budget check and separate approval required for each call",
        ),
        "api_missing" => pair(
            "API 차단 · 키 설정 또는 허용 모델 확인",
            "API blocked · check dedicated key configuration and allowed model",
        ),
        "model_missing" => pair(
            "생성 차단 · 로컬 서버와 명시한 설치 모델 확인",
            "Generation blocked · check the local server and select an installed model",
        ),
        "bounded" => pair(
            "직접 입력 차단 · 읽기·출력·단계 제한을 로컬 어댑터에서 적용",
            "CLI blocked · local adapter enforces read, output or step limits",
        ),
        "local_no_cli" => pair(
            "로컬 모델 확인 · CLI 미설치 또는 읽기·비용 제한",
            "Local model found · CLI unavailable or blocked by scope or cost",
        ),
        "local" => pair(
            "로컬 목록 확인 · 호출 시 격리와 모델을 다시 확인",
            "Local inventory checked · isolation and model rechecked at call time",
        ),
        "manual" => pair(
            "사용자가 직접 작성 · 제공사 호출 없음",
            "Owner input · no provider call",
        ),
        _ => pair(
            "공식 앱에서 작업 후 결과만 인계",
            "Use the official app and return a reviewed result",
        ),
    }
}
impl Plan {
    fn load(graph: String, raw: &str) -> Reply<Self> {
        let value: Vec<Value> = serde_json::from_str(raw).map_err(|_| REVIEW)?;
        if value.is_empty() || value.len() > 256 {
            return Err(REVIEW.into());
        }
        let mut rows = vec![];
        for v in value {
            let field = |name: &str| v[name].as_str().ok_or(REVIEW);
            let provider = field("provider")?;
            let mut choices = vec![];
            for item in v["modes"].as_array().ok_or(REVIEW)? {
                let mode = item.as_str().ok_or(REVIEW)?;
                if !matches!(mode, "manual" | "interactive" | "local" | "auto" | "paid") {
                    return Err(REVIEW.into());
                }
                choices.push((label(mode).to_owned(), mode.to_owned()));
            }
            let selected = choices
                .iter()
                .find(|(_, m)| m != "auto")
                .ok_or(REVIEW)?
                .1
                .clone();
            rows.push(Row {
                id: field("id")?.into(),
                label: field("label")?.into(),
                provider: provider.into(),
                model: field("model")?.into(),
                choices,
                selected,
                reason: field("reason")?.into(),
            });
        }
        Ok(Self {
            graph,
            page: 0,
            rows,
        })
    }
    fn range(&self) -> std::ops::Range<usize> {
        self.page * PAGE..((self.page + 1) * PAGE).min(self.rows.len())
    }
    fn update(&mut self, graph: &str, args: &[String]) -> Reply<()> {
        if self.graph != graph || self.range().len() != args.len() {
            return Err(REVIEW.into());
        }
        for (i, mode) in self.range().zip(args) {
            let row = &mut self.rows[i];
            if !row.choices.iter().any(|(_, key)| key == mode) {
                return Err(REVIEW.into());
            }
            row.selected.clone_from(mode);
        }
        Ok(())
    }
    fn export(&self) -> String {
        Value::Array(
            self.rows
                .iter()
                .map(|r| json!([r.id, r.provider, r.model, r.selected]))
                .collect(),
        )
        .to_string()
    }
    fn page(&self) -> Page {
        let warning = pair(
            "이 실행에서만 적용합니다. 로컬 자동은 해당 역할이 준비되면 한 번 생성하고 결과 검토에서 멈춥니다. 로그인 CLI에는 자동으로 입력하지 않습니다. 유료 API는 별도 승인을 받습니다.",
            "This run only. Local auto generates once when ready, then waits for your review. No automatic input to signed-in CLIs. Paid APIs require separate approval.",
        );
        let mut q = Page::new(
            pair("역할별 실행 방식", "Role participation"),
            format!(
                "{} / {}   ·   {warning}\n",
                self.page + 1,
                self.rows.len().div_ceil(PAGE)
            ),
        );
        for row in &self.rows[self.range()] {
            let context = if row.model.is_empty() {
                pair("기본 모델", "default model")
            } else {
                &row.model
            };
            let caption = format!("{} · {}", row.label, row.provider);
            q.body.push_str(&format!(
                "\n{caption}  ·  {context}\n{}\n",
                reason(&row.reason)
            ));
            q.choice(&caption, &row.selected, &row.choices);
        }
        if self.page > 0 {
            q.btn(pair("이전 역할", "Previous roles"), "rt.routes.prev");
        }
        if self.range().end < self.rows.len() {
            q.btn(pair("다음 역할", "Next roles"), "rt.routes.next");
        } else {
            let prior = self.rows[..self.range().start]
                .iter()
                .map(|r| format!("{} · {}", r.label, label(&r.selected)))
                .collect::<Vec<_>>();
            if !prior.is_empty() {
                q.body.push_str(&format!("\n{}", prior.join("\n")));
            }
            q.confirm(pair("선택한 방식으로 시작","Start with these routes"),"rt.start_routes",
                pair("선택한 경로로 시작할까요? 로컬 자동을 선택한 역할은 준비 시 한 번 생성합니다. 결과 전달과 적용은 직접 확인합니다.",
                "Start as selected? Roles set to local auto will generate once when ready. Review results and approve changes separately."));
        }
        q.btn(pair("연결 다시 확인", "Refresh availability"), "rt.routes");
        q.btn(pair("실행 준비로", "Back to review"), "rt.routes.close");
        q
    }
}
impl State {
    pub(super) fn route_review(&self) -> Option<Page> {
        let plan = self.runner.routes.as_ref()?;
        if plan.graph != self.draft.json(&self.project.dir).ok()? {
            return None;
        }
        Some(plan.page())
    }
    pub(super) fn role_summary(&self) -> String {
        let mut lines = vec![
            pair(
                "역할별 실행 방식에서 연결 확인 · 자동 호출은 선택한 로컬 모델에만 허용",
                "Check participation per role · only selected local models may run automatically",
            )
            .into(),
        ];
        for n in self.draft.nodes.iter().filter(|n| n.agent()) {
            let text = match n.provider.as_str() {
                "codex" | "claude"
                    if self.draft.scope == "read_only"
                        || !self.draft.cost_plan.is_null()
                        || n.detail["readOnly"] == true =>
                {
                    reason("restricted")
                }
                "codex" | "claude" => pair(
                    "직접 입력 또는 수동 인계 · 로그인 자동 호출 차단",
                    "Direct input or handoff · no automated account use",
                ),
                "ollama" | "lmstudio" => pair(
                    "로컬 요청 · 자동 1회 선택 가능 · 실행 시 모델 확인",
                    "Local request · optional single generation · model rechecked at launch",
                ),
                "gemini" => reason("organization"),
                p if PAID.contains(&p) => label("paid"),
                _ => label("manual"),
            };
            lines.push(format!("{} ({}) · {text}", n.name, n.provider));
        }
        format!("{}\n\n", lines.join("\n"))
    }
    pub(super) fn route_action(&mut self, action: &str, args: &[String]) -> Reply<()> {
        let graph = self.draft.json(&self.project.dir)?;
        match action {
            "rt.routes" => {
                let raw = call("preview", &[&graph, "routes"])?;
                self.runner.routes = Some(Plan::load(graph, &raw)?);
            }
            "rt.routes.close" => self.runner.routes = None,
            "rt.routes.next" | "rt.routes.prev" => {
                let plan = self.runner.routes.as_mut().ok_or(REVIEW)?;
                plan.update(&graph, args)?;
                match action {
                    "rt.routes.next" if plan.range().end < plan.rows.len() => plan.page += 1,
                    "rt.routes.prev" if plan.page > 0 => plan.page -= 1,
                    _ => return Err(REVIEW.into()),
                }
            }
            _ => return Err(REVIEW.into()),
        }
        Ok(())
    }
    pub(super) fn start_with_routes(&mut self, graph: &str, args: &[String]) -> Reply<String> {
        let plan = self.runner.routes.as_mut().ok_or(REVIEW)?;
        if plan.range().end != plan.rows.len() {
            return Err(REVIEW.into());
        }
        plan.update(graph, args)?;
        let id = call("start", &[graph, &plan.export()])?;
        self.runner.routes = None;
        Ok(id)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn role_routes_review_paginates_without_automatic_consent() {
        let rows = (0..7)
            .map(|i| {
                json!({"id":i.to_string(),"label":"test","provider":"ollama",
            "model":"local","modes":["auto","local","manual"],"reason":"local"})
            })
            .collect::<Vec<_>>();
        let mut plan = Plan::load("known".into(), &json!(rows).to_string()).unwrap();
        assert_eq!(plan.page().fields.len(), PAGE);
        assert!(plan.rows.iter().all(|r| r.selected == "local"));
        assert!(plan.update("stale", &vec!["auto".into(); PAGE]).is_err());
        assert!(plan.update("known", &vec!["paid".into(); PAGE]).is_err());
        plan.update("known", &vec!["auto".into(); PAGE]).unwrap();
        plan.page = 1;
        assert_eq!(plan.page().fields.len(), 1);
        plan.update("known", &["manual".into()]).unwrap();
        let out: Value = serde_json::from_str(&plan.export()).unwrap();
        assert_eq!(out[0][3], "auto");
        assert_eq!(out[6][3], "manual");
    }
    #[test]
    fn role_routes_on_live_nodes_drive_available_controls() {
        let steps=Snapshot::parse("run","ready\t\tmsg\nwrite\tready\tollama\tAgent\tcode\t0\t0\t\ta\tmodel\t80\t24\t\troute=manual\nreview\tready\tcodex\tReview\treview\t0\t0\twrite\tb\tmodel\t80\t24\t\tadvisory\troute=interactive").unwrap().steps;
        assert!(!steps[0].native_provider() && !steps[0].generates());
        assert!(steps[0].can_finish());
        assert!(steps[1].advisory && steps[1].native_provider());
    }
}
