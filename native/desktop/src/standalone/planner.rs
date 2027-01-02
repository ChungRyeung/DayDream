//! History supplies evidence, never a model ID or an automatic provider change.
use super::{
    Screen, State,
    graph::{self, PAID},
    live::Reply,
    ui::Page,
};
use dd_client::call;
#[derive(Default)]
pub(super) struct Planner {
    rows: Vec<Route>,
    options: Vec<(String, String)>,
    prices: [String; 3],
    estimate: String,
    note: String,
    chosen: String,
}
struct Route {
    provider: String,
    model: String,
    count: u64,
    ok: u64,
    ms: u64,
    known: u64,
    input: u64,
    output: u64,
}
impl Route {
    fn parse(line: &str) -> Option<Self> {
        let [p, m, n, ok, ms, known, input, output]: [&str; 8] =
            line.split('\t').collect::<Vec<_>>().try_into().ok()?;
        let row = Self {
            provider: p.into(),
            model: m.into(),
            count: n.parse().ok()?,
            ok: ok.parse().ok()?,
            ms: ms.parse().ok()?,
            known: known.parse().ok()?,
            input: input.parse().ok()?,
            output: output.parse().ok()?,
        };
        (row.count > 0 && row.count >= row.ok && row.ok >= row.known).then_some(row)
    }
    fn order(&self) -> (bool, std::cmp::Reverse<u64>, u64) {
        (
            self.count < 3,
            std::cmp::Reverse(self.ok.saturating_mul(10_000) / self.count),
            self.ms.checked_div(self.ok).unwrap_or(u64::MAX),
        )
    }
    fn describe(&self) -> String {
        let elapsed = if self.ok > 0 {
            format!("{:.1}초", self.ms as f64 / 1000. / self.ok as f64)
        } else {
            "—".into()
        };
        let tokens = match (
            self.input.checked_div(self.known),
            self.output.checked_div(self.known),
        ) {
            (Some(i), Some(o)) => format!("입력 {i} · 출력 {o} 토큰"),
            _ => "토큰 미보고".into(),
        };
        format!(
            "{}   {}\n성공 {}/{}  ·  {}  ·  {}{}",
            graph::display_name(&self.provider),
            self.model,
            self.ok,
            self.count,
            elapsed,
            tokens,
            if self.count < 3 {
                " · 표본 부족"
            } else {
                ""
            }
        )
    }
    fn estimate(&self, prices: &[String; 3], calls: u8) -> Reply<String> {
        let amount = |s: &str| {
            s.trim()
                .parse::<f64>()
                .ok()
                .filter(|v| v.is_finite() && (0.0..=1e9).contains(v))
                .ok_or("단가와 예산은 0 이상의 유한한 숫자로 입력하세요.")
        };
        let input = amount(&prices[0])?;
        let output = amount(&prices[1])?;
        let budget = if prices[2].trim().is_empty() {
            None
        } else {
            Some(amount(&prices[2])?)
        };
        if self.known == 0 {
            return Err("토큰이 보고된 표본이 없습니다.".into());
        }
        let usd = (self.input as f64 * input + self.output as f64 * output) * f64::from(calls)
            / 1_000_000.
            / self.known as f64;
        let status = match budget {
            Some(v) if v < usd => " · 예산 초과 예상",
            Some(_) => " · 예산 이내 예상",
            None => "",
        };
        Ok(format!(
            "{} · 기록 {}건 기준\n{calls}회 예상 USD {usd:.5}{status}\n캐시 할인, 재시도, 다른 역할은 제외합니다. 실제 청구액과 다를 수 있으며 강제 지출 한도로 쓰이지 않습니다.",
            self.model, self.known
        ))
    }
}
impl State {
    pub(super) fn plan_action(&mut self, action: &str, args: &[String]) -> Reply<()> {
        let i = *self.selection.first().ok_or("에이전트를 선택하세요.")?;
        let n = self
            .draft
            .nodes
            .get(i)
            .filter(|n| n.agent())
            .ok_or("에이전트만 비교할 수 있습니다.")?;
        let p = n.provider.as_str();
        if action == "plan.open" {
            let mut st = Planner {
                chosen: n.model.clone(),
                ..Planner::default()
            };
            if let Ok(rates) = dd_client::cost::rows(&self.draft.cost_plan) {
                let id = self.draft.node_id(i);
                if let Some(r) = rates
                    .iter()
                    .find(|r| r["id"] == id && r["provider"] == p && r["model"] == n.model)
                {
                    st.prices = [
                        dd_client::cost::decimal(r["inputRate"].as_u64().unwrap_or_default(), 3),
                        dd_client::cost::decimal(r["outputRate"].as_u64().unwrap_or_default(), 3),
                        dd_client::cost::decimal(
                            self.draft.cost_plan["limit"].as_u64().unwrap_or_default(),
                            9,
                        ),
                    ];
                }
            }
            if !self.project.dir.is_empty() {
                let data = call("usage", &["routes", &self.project.dir, &n.kind])?;
                st.rows = data
                    .lines()
                    .filter_map(Route::parse)
                    .filter(|row| {
                        !self.draft.local_only
                            || matches!(row.provider.as_str(), "ollama" | "lmstudio")
                    })
                    .collect();
                st.rows.sort_by_key(Route::order);
            }
            if matches!(p, "ollama" | "lmstudio") || PAID.contains(&p) {
                match call("models", &[p]) {
                    Ok(data) => {
                        for id in data.lines().take(128).filter(|m| {
                            !m.is_empty() && m.len() <= 128 && !m.chars().any(char::is_control)
                        }) {
                            st.options.push((id.to_owned(), id.to_owned()));
                        }
                    }
                    Err(_) => {
                        st.note = "모델 목록을 읽지 못했습니다. 설치 상태와 연결 설정을 확인하세요."
                            .into()
                    }
                }
            } else {
                st.note="로그인 CLI의 모델 ID는 노드 편집에서 지정합니다. 비워 두면 CLI 기본값을 사용합니다.".into();
            }
            self.planner = st;
            self.screen = Screen::Planner;
            return Ok(());
        }
        if !matches!(self.screen, Screen::Planner) {
            return Err("모델 비교를 다시 여세요.".into());
        }
        let st = &mut self.planner;
        let offset = usize::from(!st.options.is_empty());
        if offset == 1 {
            st.chosen = args
                .first()
                .filter(|s| st.options.iter().any(|(_, v)| v == *s))
                .ok_or("모델을 다시 고르세요.")?
                .clone();
        }
        match action {
            "plan.choose" if offset == 1 => {
                let mut next = self.draft.clone();
                next.nodes[i].model = st.chosen.clone();
                self.change(next)?;
                self.screen = Screen::Edit;
            }
            "plan.estimate" => {
                st.prices = args
                    .get(offset..)
                    .unwrap_or_default()
                    .to_vec()
                    .try_into()
                    .map_err(|_| "단가 입력을 확인하세요.")?;
                st.estimate.clear();
                let row = st
                    .rows
                    .iter()
                    .find(|r| r.provider == p && r.model == st.chosen && st.chosen != "모델 비공개")
                    .ok_or("해당 모델과 역할의 최근 35일 토큰 기록이 없습니다.")?;
                st.estimate = row.estimate(&st.prices, n.repeat.limit)?;
            }
            _ => return Err("모델을 다시 선택하세요.".into()),
        }
        Ok(())
    }
    pub(super) fn plan_page(&self) -> Page {
        let mut details = String::new();
        let mut q = Page::new("모델 비교 · 35일", "같은 프로젝트와 역할의 기록입니다.");
        let st = &self.planner;
        if let Some(n) = self
            .selection
            .first()
            .and_then(|&i| self.draft.nodes.get(i))
        {
            details = format!(
                "{}   /   {}   {}\n{}\n{}",
                n.name,
                graph::display_name(&n.provider),
                n.model,
                st.note,
                st.estimate
            );
            if !st.options.is_empty() {
                q.choice("연결된 모델", &st.chosen, &st.options);
                q.btn("이 모델 선택", "plan.choose");
            }
        }
        details.push_str("\n\n같은 프로젝트 · 같은 역할의 성공률과 평균 소요 시간 순입니다. 실패한 호출은 토큰 평균에서 제외합니다.\n");
        if st.rows.is_empty() {
            details.push_str("\n기록이 없습니다. 모델을 자동으로 바꾸지 않습니다.")
        }
        for row in st.rows.iter().take(50) {
            details.push_str(&format!("\n{}\n", row.describe()))
        }
        q.body = details;
        for (label, v) in ["입력 $ / 1M", "출력 $ / 1M", "예산 $ · 선택"]
            .into_iter()
            .zip(&st.prices)
        {
            q.entry(label, 'e', v)
        }
        q.btn("비용 예상", "plan.estimate");
        q.btn("역할별 비용 계획", "au.prices");
        q.btn("노드 편집", "n8");
        q.btn("캔버스", "home");
        q
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn history_never_treats_unknown_as_free() {
        let row = Route::parse("ollama\tgemma\t4\t3\t5500\t2\t1000\t100").unwrap();
        let prices = ["2".into(), "8".into(), "0.001".into()];
        let cost = row.estimate(&prices, 2).unwrap();
        assert!(cost.contains("0.00280") && cost.contains("초과"));
        assert!(
            Route::parse("codex\tgpt\t4\t3\t1000\t0\t0\t0")
                .unwrap()
                .estimate(&prices, 1)
                .is_err()
        );
        assert!(
            row.estimate(&["NaN".into(), "0".into(), "".into()], 1)
                .is_err()
        );
    }
}
