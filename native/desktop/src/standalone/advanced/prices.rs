//! Bind the price sheet to concrete agent IDs, never to row positions.
use super::*;
use dd_client::cost::{decimal, rows, scaled, summary};

#[derive(Default)]
pub(super) struct Form {
    limit: String,
    current: usize,
    values: Vec<[String; 4]>,
}

pub(super) struct Role {
    id: String,
    provider: String,
    model: String,
}
const INVALID: &str = "한도와 역할별 입력·출력 예상량, 단가를 확인하세요. 유료 API는 양쪽 단가가 0보다 크고 출력 상한이 256~4096이어야 합니다.";
impl State {
    pub(super) fn open_prices(&mut self) -> std::result::Result<(), String> {
        let mut roles = Vec::new();
        for (i, n) in self
            .draft
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.agent())
        {
            roles.push(Role {
                id: self.draft.node_id(i),
                provider: n.provider.clone(),
                model: n.model.clone(),
            });
        }
        if self
            .draft
            .nodes
            .iter()
            .any(|n| matches!(n.kind.as_str(), "fanout" | "subflow"))
        {
            // Ask the preview resolver for pinned/nested nodes. This copy is
            // never persisted or sent to the start operation.
            let mut copy = self.draft.clone();
            copy.cost_plan = Value::Null;
            let raw = copy.json(&self.project.dir)?;
            let expanded: Value =
                serde_json::from_str(&call("preview", &[&raw])?).map_err(|_| BAD)?;
            for n in expanded["nodes"]
                .as_array()
                .ok_or(BAD)?
                .iter()
                .filter(|n| n["kind"] == "Agent")
            {
                let id = n["id"].as_str().ok_or(BAD)?;
                if !roles.iter().any(|r| r.id == id) {
                    roles.push(Role {
                        id: id.into(),
                        provider: n["config"]["provider"].as_str().unwrap_or_default().into(),
                        model: n["config"]["model"].as_str().unwrap_or_default().into(),
                    });
                }
            }
        }
        self.editor.roles = roles;
        self.panel("prices");
        Ok(())
    }
    pub(super) fn price_page(&self) -> Page {
        let plan = &self.draft.cost_plan;
        let mut text="단가는 백만 토큰당 USD로 소수 셋째 자리까지 입력합니다. 역할과 모델 ID를 먼저 지정하세요.\n직접 API는 출력 256~4096 토큰과 양쪽 단가가 필요합니다. 프로젝트 예산도 별도로 적용합니다.\n대화형 CLI는 사용량을 확정할 수 없어 제한됩니다. 로컬 모델도 매 호출 및 팀 질의마다 예약하고 정산합니다.".to_owned();
        if let Ok(summary) = summary(plan) {
            text.push_str(&format!("\n\n{summary}"))
        }
        let mut lines = Vec::new();
        for role in &self.editor.roles {
            text.push_str(&format!(
                "\n{}   {} / {}",
                role.id,
                role.provider,
                if role.model.is_empty() {
                    "모델 미지정"
                } else {
                    &role.model
                }
            ));
            let previous = plan["rates"].as_array().and_then(|rs| {
                rs.iter().find(|r| {
                    r["id"] == role.id && r["provider"] == role.provider && r["model"] == role.model
                })
            });
            let line = if let Some(r) = previous {
                format!(
                    "{},{},{},{},{}",
                    role.id,
                    r["input"],
                    r["output"],
                    decimal(r["inputRate"].as_u64().unwrap_or(0), 3),
                    decimal(r["outputRate"].as_u64().unwrap_or(0), 3)
                )
            } else {
                format!("{},10000,2000,,", role.id)
            };
            lines.push(line)
        }
        let mut q = Page::new("역할별 비용 계획", text);
        q.entry(
            "실행별 총 한도 · USD",
            'e',
            &plan["limit"]
                .as_u64()
                .map(|n| decimal(n, 9))
                .unwrap_or_default(),
        );
        q.entry(
            "역할 ID, 예상 입력, 예상 출력, 입력 단가, 출력 단가",
            'm',
            &lines.join("\n"),
        );
        if !lines.is_empty() {
            q.btn("역할별 입력", "au.price_form");
            q.btn("비용 계획 반영", "au.set_prices")
        }
        if !plan.is_null() {
            q.confirm("비용 계획 해제","au.clear_prices","이 초안에서만 실행 비용 한도를 해제할까요? 기존 실행과 프로젝트 API 예산은 유지합니다.")
        }
        q.btn("고급 구성", "au.home");
        q
    }
    pub(super) fn commit_rates(&mut self, limit: &str, lines: &str) -> Result<()> {
        let mut draft = self.draft.clone();
        // Bind costs to stable IDs even after the user rearranges the canvas.
        for (i, node) in draft.nodes.iter_mut().enumerate() {
            node.id = self.draft.node_id(i);
        }
        draft.cost_plan = read(&self.editor.roles, limit, lines)?;
        self.change(draft)?;
        self.editor.rate_form = Form::default();
        self.panel("home");
        Ok(())
    }
    pub(super) fn begin_rate_form(&mut self, limit: &str, lines: &str) -> Result<()> {
        let roles = &self.editor.roles;
        if roles.is_empty() {
            return Err(INVALID);
        }
        let mut values = vec![None; roles.len()];
        for line in lines.lines().filter(|s| !s.trim().is_empty()) {
            let fields: Vec<_> = line.split(',').map(str::trim).collect();
            let [id, a, b, c, d] = fields.as_slice() else {
                return Err(INVALID);
            };
            let i = roles.iter().position(|r| r.id == *id).ok_or(INVALID)?;
            if values[i]
                .replace([*a, *b, *c, *d].map(str::to_owned))
                .is_some()
            {
                return Err(INVALID);
            }
        }
        let values = values
            .into_iter()
            .collect::<Option<Vec<_>>>()
            .ok_or(INVALID)?;
        self.editor.rate_form = Form {
            limit: limit.into(),
            current: 0,
            values,
        };
        self.panel("rate_form");
        Ok(())
    }
    pub(super) fn rate_form_page(&self) -> Page {
        let ed = &self.editor;
        let f = &ed.rate_form;
        let role = &ed.roles[f.current];
        let entries = &f.values[f.current];
        let labels = ed
            .roles
            .iter()
            .map(|r| {
                (
                    format!("{} · {} · {}", r.id, r.provider, r.model),
                    r.id.clone(),
                )
            })
            .collect::<Vec<_>>();
        let mut p = Page::new(
            "역할별 비용 입력",
            format!(
                "{} / {}   {} · {} · {}\n단가 단위는 100만 토큰당 USD입니다. 직접 API는 출력 256~4096 토큰과 양쪽 단가가 필요합니다. 모든 역할을 입력한 뒤 계획을 반영하세요.\n\n{}",
                f.current + 1,
                ed.roles.len(),
                role.id,
                role.provider,
                role.model,
                ed.roles
                    .iter()
                    .zip(&f.values)
                    .map(|(r, v)| {
                        let quote = read(
                            std::slice::from_ref(r),
                            "1",
                            &format!("{},{}", r.id, v.join(",")),
                        )
                        .ok()
                        .and_then(|plan| dd_client::cost::forecast(&plan["rates"][0]).ok())
                        .map(|n| format!("1회 ${}", decimal(n, 9)))
                        .unwrap_or_else(|| "입력 확인".into());
                        format!("{}  ·  {}", r.id, quote)
                    })
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        );
        p.entry("실행별 총 한도 · USD", 'e', &f.limit);
        for (label, value) in [
            "예상 입력 토큰",
            "예상 출력 토큰",
            "입력 단가 · USD",
            "출력 단가 · USD",
        ]
        .iter()
        .zip(entries)
        {
            p.entry(label, 'e', value)
        }
        p.choice("이동할 역할", &role.id, &labels);
        p.btn("이전 역할", "au.price_back");
        p.btn("다음 역할", "au.price_next");
        p.btn("선택 역할로", "au.price_pick");
        p.btn("비용 계획 반영", "au.price_commit");
        p.confirm(
            "취소",
            "au.prices",
            "이번에 입력한 단가를 버리고 이전 계획을 열까요?",
        );
        p
    }
    pub(super) fn edit_rate_form(&mut self, cmd: &str, args: &[String]) -> Result<()> {
        let [limit, a, b, c, d, id] = args else {
            return Err(INVALID);
        };
        if [a, b, c, d].iter().any(|v| v.contains([',', '\r', '\n'])) {
            return Err(INVALID);
        }
        let roles = &self.editor.roles;
        let f = &mut self.editor.rate_form;
        let n = roles.len();
        let Some(row) = f.values.get_mut(f.current) else {
            return Err(INVALID);
        };
        *row = [a, b, c, d].map(|s| s.trim().to_string());
        f.limit = limit.trim().to_string();
        f.current = match cmd {
            "au.price_back" => (f.current + n - 1) % n,
            "au.price_next" => (f.current + 1) % n,
            "au.price_pick" => roles.iter().position(|r| &r.id == id).ok_or(INVALID)?,
            "au.price_commit" => {
                let lines = roles
                    .iter()
                    .zip(&f.values)
                    .map(|(r, v)| format!("{},{}", r.id, v.join(",")))
                    .collect::<Vec<_>>()
                    .join("\n");
                return self.commit_rates(limit, &lines);
            }
            _ => return Err(INVALID),
        };
        Ok(())
    }
}
pub(super) fn read(roles: &[Role], limit: &str, entries: &str) -> Result<Value> {
    let mut rates = Vec::new();
    for line in entries.lines().filter(|s| !s.trim().is_empty()) {
        let fields = line.split(',').map(str::trim).collect::<Vec<_>>();
        let [id, input, output, ir, or] = fields.as_slice() else {
            return Err(INVALID);
        };
        let role = roles.iter().find(|r| r.id == *id).ok_or(INVALID)?;
        if role.model.is_empty() {
            return Err("역할별 모델 ID를 먼저 지정하세요.");
        }
        rates.push(json!({"id":id,"provider":role.provider,"model":role.model,
            "input":scaled(input,0).map_err(|_|INVALID)?,"output":scaled(output,0).map_err(|_|INVALID)?,
            "inputRate":scaled(ir,3).map_err(|_|INVALID)?,"outputRate":scaled(or,3).map_err(|_|INVALID)?}));
    }
    let plan = json!({"limit":scaled(limit,9).map_err(|_|INVALID)?,"rates":rates});
    if rows(&plan).map_err(|_| INVALID)?.len() != roles.len() {
        return Err("모든 역할의 단가를 입력하세요.");
    }
    Ok(plan)
}
