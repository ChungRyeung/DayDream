//! Local DayDream dashboard. Charts share the native Direct2D canvas.
//! Only the separately confirmed PC action may ask a provider for plan data.
use super::{INVALID, Reply, Runner, Tab, call, displayable, work};
use crate::standalone::ui::Page;
#[derive(Clone, Copy, PartialEq)]
enum Panel {
    Snapshot,
    Main,
    Assign,
    Filters,
    Limits,
}
#[derive(Clone)]
pub(super) struct Dashboard {
    purpose: String,
    hour: String,
    page: usize,
    automatic: bool,
    tab: String,
    period: String,
    metric: String,
    provider: String,
    model: String,
    role: String,
    scope: String,
    from: String,
    to: String,
    target: String,
    chart: String,
    providers: Choices,
    models: Choices,
    roles: Choices,
    panel: Panel,
}
type Choices = Vec<(String, String)>;
impl Dashboard {
    fn drill(&mut self, cell: &str) -> Reply<()> {
        if self.panel != Panel::Main {
            return Err(INVALID.into());
        }
        let (i, j) = cell.split_once(':').ok_or(INVALID)?;
        let i = i.parse::<usize>().ok().filter(|n| *n < 64).ok_or(INVALID)?;
        let j = j
            .parse::<usize>()
            .ok()
            .filter(|n| *n < 200)
            .ok_or(INVALID)?;
        let d: serde_json::Value = serde_json::from_str(&self.chart).map_err(|_| INVALID)?;
        if !d["series"][i][2][j].is_number() {
            return Err(INVALID.into());
        }
        match self.tab.as_str() {
            "heat" if i < 24 => {
                let date = d["dates"][j].as_str().ok_or(INVALID)?;
                self.from = date.to_string();
                self.to = date.to_string();
                self.period = "custom".into();
                self.hour = i.to_string();
            }
            "matrix" => {
                let (provider, model) = d["series"][i][0]
                    .as_str()
                    .and_then(|s| s.split_once(" · "))
                    .ok_or(INVALID)?;
                self.provider = provider.into();
                self.model = model.into();
                self.role = d["cols"][j].as_str().ok_or(INVALID)?.into();
            }
            _ => return Err(INVALID.into()),
        }
        self.page = 0;
        self.tab = "timeline".into();
        Ok(())
    }
}
fn choices(options: &[(&str, &str)]) -> Choices {
    options
        .iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect()
}
fn series(line: &str) -> Choices {
    let mut list = choices(&[("전체", "*")]);
    list.extend(
        line.split('\t')
            .filter(|v| !v.is_empty() && v.len() < 128)
            .take(400)
            .map(|v| (v.into(), v.into())),
    );
    list
}
impl Default for Dashboard {
    fn default() -> Self {
        Self {
            purpose: "*".into(),
            hour: String::new(),
            page: 0,
            automatic: true,
            tab: "overview".into(),
            period: "7d".into(),
            metric: "tokens".into(),
            provider: "*".into(),
            model: "*".into(),
            role: "*".into(),
            scope: "all".into(),
            from: String::new(),
            to: String::new(),
            target: "codex".into(),
            chart: String::new(),
            providers: series(""),
            models: series(""),
            roles: series(""),
            panel: Panel::Main,
        }
    }
}
fn frame(line: &str, rev: u64) -> Option<String> {
    if line.starts_with('{') {
        let value: serde_json::Value = serde_json::from_str(line).ok()?;
        value["tab"].as_str()?;
        value["totals"].as_array().filter(|a| a.len() == 12)?;
        return Some(format!("VIS\t{rev}\tusage\t{}", work::encode(line)));
    }
    let mut parts = line.split('\t');
    let kind = parts.next()?;
    if !matches!(kind, "bars" | "line" | "heat") {
        return None;
    }
    let title = work::encode(parts.next()?);
    let n = parts
        .next()?
        .parse::<usize>()
        .ok()
        .filter(|v| (1..=200).contains(v))?;
    let k = parts
        .next()?
        .parse::<usize>()
        .ok()
        .filter(|v| (1..=64).contains(v))?;
    let mut fields = vec![format!("VIS\t{rev}\t{kind}\t{title}\t{n}\t{k}")];
    for _ in 0..n {
        fields.push(work::encode(parts.next()?));
    }
    for _ in 0..k {
        fields.push(work::encode(parts.next()?));
        for _ in 0..n {
            fields.push(
                parts
                    .next()?
                    .parse::<i16>()
                    .ok()
                    .filter(|v| (-1..=100).contains(v))?
                    .to_string(),
            );
        }
    }
    if parts.next().is_some() {
        return None;
    }
    Some(fields.join("\t"))
}
impl Runner {
    pub(in crate::standalone) fn usage_live(&self) -> bool {
        self.tab == Tab::Reports
            && self.report == "usage"
            && self.usage.panel == Panel::Main
            && self.usage.automatic
            && !matches!(self.usage.tab.as_str(), "timeline" | "resources" | "calls")
    }
    pub(in crate::standalone) fn refresh_usage(&mut self, rev: u64) -> Option<String> {
        let before = self.usage.chart.clone();
        self.load_usage(self.usage.clone()).ok()?;
        (before != self.usage.chart)
            .then(|| self.chart(rev))
            .flatten()
    }
    pub(in crate::standalone) fn chart(&self, rev: u64) -> Option<String> {
        if self.tab != Tab::Reports || self.report != "usage" {
            return None;
        }
        if self.meter_visible() {
            return self.meter_frame(rev);
        }
        if self.usage.panel != Panel::Main && self.usage.chart.starts_with('{') {
            let mut data = serde_json::from_str::<serde_json::Value>(&self.usage.chart).ok()?;
            data["subPanel"] = true.into();
            return frame(&data.to_string(), rev);
        }
        frame(&self.usage.chart, rev)
    }
    pub(in crate::standalone) fn meter_visible(&self) -> bool {
        self.tab == Tab::Reports
            && self.report == "usage"
            && self.usage.tab == "resources"
            && self.usage.panel == Panel::Main
    }
    fn meter_frame(&self, rev: u64) -> Option<String> {
        let mut d = serde_json::from_str::<serde_json::Value>(&self.usage.chart).ok()?;
        let sample = call("usage", &["participants"])
            .ok()
            .and_then(|s| serde_json::from_str::<(u32, Vec<u32>, usize)>(&s).ok());
        let (host, cli, active) = sample.unwrap_or_default();
        let a = dd_platform_win::measure(&[std::process::id(), host], &cli, true);
        d["tab"] = "resources".into();
        d["metrics"] = serde_json::json!([
            a.cpu,
            a.app_cpu,
            a.available_mib,
            a.app_mib,
            a.gpu,
            a.vram_mib,
            a.vram_free_mib,
            a.cli_mib,
            if host == 0 { None } else { Some(active) },
            if host == 0 { None } else { Some(cli.len()) }
        ]);
        frame(&d.to_string(), rev)
    }
    pub(super) fn load_usage(&mut self, mut candidate: Dashboard) -> Reply<()> {
        // Leaving the date editor via "back" must not orphan the dashboard
        // with an incomplete custom interval.
        if candidate.period == "custom" && (candidate.from.is_empty() || candidate.to.is_empty()) {
            candidate.period = "7d".into();
        }
        let data = displayable(call(
            "usage",
            &[
                "desk",
                if candidate.tab == "resources" {
                    "overview"
                } else {
                    &candidate.tab
                },
                &candidate.period,
                &candidate.metric,
                &candidate.provider,
                &candidate.model,
                &candidate.role,
                &candidate.scope,
                &self.snap.run,
                &candidate.from,
                &candidate.to,
                &candidate.page.to_string(),
                &candidate.purpose,
                &candidate.hour,
            ],
        )?)?;
        let mut parts = data.splitn(5, '\n');
        let chart = parts.next().ok_or(INVALID)?;
        frame(chart, 0).ok_or(INVALID)?;
        candidate.page = serde_json::from_str::<serde_json::Value>(chart)
            .ok()
            .and_then(|v| v["page"].as_u64())
            .unwrap_or(0) as usize;
        candidate.chart = if chart.starts_with('{') {
            let mut data = serde_json::from_str::<serde_json::Value>(chart).map_err(|_| INVALID)?;
            // Send the selected keys rather than guessing them from translated labels.
            data["periodKey"] = candidate.period.as_str().into();
            data["metricKey"] = candidate.metric.as_str().into();
            data.to_string()
        } else {
            chart.into()
        };
        candidate.providers = series(parts.next().ok_or(INVALID)?);
        candidate.models = series(parts.next().ok_or(INVALID)?);
        candidate.roles = series(parts.next().ok_or(INVALID)?);
        let body = parts.next().ok_or(INVALID)?;
        self.view(Tab::Reports);
        self.report = "usage".into();
        self.data = if candidate.tab == "resources" {
            "PC 자원 · 2초마다 갱신\n운영체제가 제공하는 현재 CPU, 메모리, GPU와 참여 터미널 지표를 표시합니다.\n앱은 이 창과 로컬 서비스 프로세스만 합산합니다.\nCLI는 실행에 연결된 터미널 프로세스만 포함합니다.\n사용량 필터는 PC 전체 수치에 적용되지 않습니다.\n값을 확인할 수 없으면 —로 표시합니다.".into()
        } else {
            body.into()
        };
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&candidate.chart) {
            let mut summary = String::new();
            if candidate.purpose != "*" || !candidate.hour.is_empty() {
                summary.push_str(&format!(
                    "호출 구분 {}  ·  시간 {}\n",
                    candidate.purpose,
                    if candidate.hour.is_empty() {
                        "전체"
                    } else {
                        &candidate.hour
                    }
                ));
            }
            if matches!(candidate.tab.as_str(), "overview" | "5h" | "7d") {
                for (i, name) in ["Codex", "Claude Code"].iter().enumerate() {
                    for (j, window) in ["5H", "7D"].iter().enumerate() {
                        let row = &v["limits"][i][j];
                        if let Some(reset) = row["reset"].as_str() {
                            let value = match row["forecast"].as_str() {
                                Some("reset") => "초기화 먼저",
                                None => "표본 부족",
                                Some(s) => s,
                            };
                            summary.push_str(&format!(
                                "{name} {window} · 소진 예상 {value} · 초기화 {reset}\n"
                            ));
                        }
                    }
                }
            }
            self.data.insert_str(0, &summary);
        }
        self.usage = candidate;
        Ok(())
    }
    pub(super) fn usage_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let mut state = self.usage.clone();
        let mut notice = String::new();
        if !matches!(
            cmd,
            "rt.usage_previous" | "rt.usage_next" | "rt.usage_back" | "rt.usage_tab"
        ) {
            state.page = 0;
        }
        match cmd {
            "rt.usage_previous" | "rt.usage_next"
                if state.tab == "timeline" && state.panel == Panel::Main =>
            {
                state.page = if cmd == "rt.usage_next" {
                    state.page.saturating_add(1)
                } else {
                    state.page.saturating_sub(1)
                };
            }
            "rt.usage_auto" if state.panel == Panel::Main => state.automatic = !state.automatic,
            "rt.usage" => {
                state.panel = Panel::Main;
                if self.snap.run.is_empty() && matches!(state.scope.as_str(), "run" | "project") {
                    state.scope = "all".into();
                }
            }
            "rt.usage_tab" if self.report == "usage" && self.tab == Tab::Reports => {
                let [tab] = args else {
                    return Err(INVALID.into());
                };
                // Header shortcuts only read the local report. Selecting an account
                // opens the existing confirmation form. It never performs a sync.
                match tab.as_str() {
                    "filters" | "period:custom" => {
                        state.panel = Panel::Filters;
                        if tab == "period:custom" {
                            state.period = "custom".into();
                        }
                        self.usage = state;
                        return Ok(String::new());
                    }
                    "account:codex" | "account:claude" | "account:ollama" => {
                        state.target = tab["account:".len()..].to_owned();
                        state.panel = Panel::Limits;
                        if state.tab != "5h" {
                            state.tab = "7d".into();
                        }
                        self.usage = state;
                        return Ok(String::new());
                    }
                    "refresh" | "reset" | "period:3h" | "period:24h" | "period:7d"
                    | "period:35d" | "metric:tokens" | "metric:output" | "metric:cache"
                    | "metric:cost" | "metric:calls" => {
                        if tab == "reset" {
                            state = Dashboard::default();
                        } else if let Some(k) = tab.strip_prefix("period:") {
                            state.period = k.into();
                            state.page = 0;
                        } else if let Some(k) = tab.strip_prefix("metric:") {
                            state.metric = k.into();
                            state.page = 0;
                        }
                        state.panel = Panel::Main;
                        self.load_usage(state)?;
                        return Ok(String::new());
                    }
                    _ => {}
                }
                if let Some(cell) = tab.strip_prefix("cell:") {
                    state.drill(cell)?;
                    self.load_usage(state)?;
                    return Ok(String::new());
                }
                // Resolve only a row in the already displayed, revision-bound PC report.
                // Provider text and imported records cannot nominate an arbitrary run.
                if let Some(index) = tab
                    .strip_prefix("open:")
                    .or_else(|| tab.strip_prefix("past:"))
                {
                    if state.tab != "timeline"
                        || !matches!(state.panel, Panel::Main | Panel::Snapshot)
                    {
                        return Err(INVALID.into());
                    }
                    let i = index
                        .parse::<usize>()
                        .ok()
                        .filter(|i| *i < 250)
                        .ok_or(INVALID)?;
                    let data: serde_json::Value =
                        serde_json::from_str(&state.chart).map_err(|_| INVALID)?;
                    let row = &data["intervals"][i];
                    let run = row[8]
                        .as_str()
                        .filter(|run| super::valid_id(run))
                        .ok_or(INVALID)?;
                    if tab.starts_with("past:") {
                        let number = row[12].as_u64().ok_or(INVALID)?;
                        self.data =
                            displayable(call("usage", &["snapshot", run, &number.to_string()])?)?;
                        self.usage.panel = Panel::Snapshot;
                        return Ok(String::new());
                    }
                    self.open(run)?;
                    if let Some(id) = row[11].as_str()
                        && let Some(n) = self.snap.steps.iter().position(|s| s.id == id)
                    {
                        self.current = n;
                        return Ok("선택한 호출의 실행과 담당 노드를 열었습니다.".into());
                    }
                    let mut candidates = self.snap.steps.iter().enumerate().filter(|(_, step)| {
                        row[9].as_str() == Some(step.provider.as_str())
                            && row[10].as_str() == Some(step.kind.as_str())
                    });
                    if let Some((n, _)) = candidates.next()
                        && candidates.next().is_none()
                    {
                        self.current = n;
                        return Ok("선택한 호출의 실행과 담당 노드를 열었습니다.".into());
                    }
                    return Ok("실행을 열었습니다. 담당 노드를 선택하세요.".into());
                }
                if !matches!(
                    tab.as_str(),
                    "overview"
                        | "5h"
                        | "7d"
                        | "matrix"
                        | "timeline"
                        | "heat"
                        | "telemetry"
                        | "calls"
                        | "plan"
                        | "resources"
                ) {
                    return Err(INVALID.into());
                }
                state.tab = tab.clone();
                state.page = 0;
                state.panel = Panel::Main;
            }
            "rt.usage_assign" if state.panel == Panel::Main && state.tab == "plan" => {
                state.panel = Panel::Assign
            }
            "rt.usage_back" => state.panel = Panel::Main,
            "rt.usage_reset" => state = Dashboard::default(),
            "rt.usage_apply" | "rt.usage_filters" | "rt.usage_limits"
                if state.panel == Panel::Main =>
            {
                let [tab, period, metric] = args else {
                    return Err(INVALID.into());
                };
                state.tab = tab.clone();
                state.period = period.clone();
                state.metric = metric.clone();
                if cmd == "rt.usage_limits" {
                    state.panel = Panel::Limits;
                    if state.tab != "5h" {
                        state.tab = "7d".into();
                    }
                    state.period = "7d".into();
                    state.provider = "*".into();
                } else if cmd == "rt.usage_filters"
                    || state.period == "custom" && (state.from.is_empty() || state.to.is_empty())
                {
                    state.panel = Panel::Filters;
                    self.usage = state;
                    return Ok(String::new());
                }
            }
            "rt.usage_filter_apply" if state.panel == Panel::Filters => {
                let [provider, model, role, purpose, scope, period, from, to] = args else {
                    return Err(INVALID.into());
                };
                state.provider = provider.clone();
                state.model = model.clone();
                state.role = role.clone();
                state.purpose = purpose.clone();
                state.hour.clear();
                state.page = 0;
                if purpose == "terminal" {
                    state.tab = "timeline".into();
                    state.metric = "time".into();
                }
                state.scope = scope.clone();
                state.period = period.clone();
                state.from = from.trim().into();
                state.to = to.trim().into();
                if state.period == "custom" && (state.from.is_empty() || state.to.is_empty()) {
                    return Err("시작일과 종료일을 모두 입력하세요.".into());
                }
                state.panel = Panel::Main;
            }
            "rt.usage_sync" if state.panel == Panel::Limits => {
                let [target, tab] = args else {
                    return Err(INVALID.into());
                };
                if !matches!(target.as_str(), "codex" | "claude" | "ollama")
                    || !matches!(tab.as_str(), "5h" | "7d")
                {
                    return Err(INVALID.into());
                }
                state.target = target.clone();
                state.tab = tab.clone();
                state.provider = "*".into();
                notice = call("usage", &["sync", target])?;
            }
            "rt.usage_refresh" if state.panel == Panel::Limits => {
                let [target, tab] = args else {
                    return Err(INVALID.into());
                };
                state.target = target.clone();
                state.tab = tab.clone();
            }
            _ => return Err(INVALID.into()),
        }
        self.load_usage(state)?;
        Ok(notice)
    }
    pub(super) fn usage_page(&self) -> Page {
        let u = &self.usage;
        let periods = choices(&[
            ("3시간", "3h"),
            ("24시간", "24h"),
            ("7일", "7d"),
            ("35일", "35d"),
            ("직접 지정", "custom"),
        ]);
        let mut q = match u.panel {
            Panel::Snapshot => {
                let mut p = Page::new("사용량 · 호출 당시 기록", &self.data);
                p.btn("타임라인으로", "rt.usage_back");
                p
            }
            Panel::Main => {
                let mut p = Page::new(
                    "사용량 대시보드",
                    format!(
                        "{}  ·  {}  ·  {}  ·  {}\n{}",
                        match u.scope.as_str() {
                            "project" => "현재 작업 폴더",
                            "run" => "현재 실행",
                            "native" => "네이티브",
                            "legacy" => "이전 프로필",
                            _ => "전체 기록",
                        },
                        if u.provider == "*" {
                            "전체 제공사"
                        } else {
                            &u.provider
                        },
                        if u.model == "*" {
                            "전체 모델"
                        } else {
                            &u.model
                        },
                        if u.role == "*" {
                            "전체 역할"
                        } else {
                            &u.role
                        },
                        self.data
                    ),
                );
                p.choice(
                    "보기",
                    &u.tab,
                    &choices(&[
                        ("진행률 %", "overview"),
                        ("텔레메트리", "telemetry"),
                        ("5시간 한도", "5h"),
                        ("주간 한도", "7d"),
                        ("타임라인", "timeline"),
                        ("역할 매트릭스", "matrix"),
                        ("35일 히트맵", "heat"),
                        ("작업 계획", "plan"),
                        ("호출 상세", "calls"),
                        ("PC 자원", "resources"),
                    ]),
                );
                p.choice("기간", &u.period, &periods);
                p.choice(
                    "지표",
                    &u.metric,
                    &choices(&[
                        ("총 토큰", "tokens"),
                        ("입력", "input"),
                        ("출력", "output"),
                        ("캐시 읽기", "cache"),
                        ("시도 횟수", "calls"),
                        ("비용 USD", "cost"),
                        ("실행 시간", "time"),
                    ]),
                );
                p.btn("조회 · 갱신", "rt.usage_apply");
                p.btn("필터", "rt.usage_filters");
                if u.tab == "plan" {
                    p.btn("역할 배정", "rt.usage_assign")
                } else {
                    p.btn("한도 조회", "rt.usage_limits");
                }
                if self.snap.steps.iter().any(|s| s.paid()) {
                    p.btn("프로젝트 예산", "rt.budget");
                }
                p.btn("초기화", "rt.usage_reset");
                if u.tab == "timeline" {
                    if u.page > 0 {
                        p.btn("최근 250건", "rt.usage_previous");
                    }
                    let count = serde_json::from_str::<serde_json::Value>(&u.chart)
                        .ok()
                        .and_then(|v| v["calls"].as_u64())
                        .unwrap_or(0) as usize;
                    if count > (u.page + 1) * 250 {
                        p.btn("이전 250건", "rt.usage_next");
                    }
                } else if !matches!(u.tab.as_str(), "resources" | "calls") {
                    p.btn(
                        if u.automatic {
                            "그래프 갱신 중지"
                        } else {
                            "그래프 자동 갱신"
                        },
                        "rt.usage_auto",
                    );
                }
                p
            }
            Panel::Assign => {
                let mut p = Page::new(
                    "사용량 · 역할 배정",
                    format!(
                        "현재 캔버스 초안에서 역할을 선택하세요. 진행 중인 실행에는 영향을 주지 않습니다.\n\n{}",
                        self.data
                    ),
                );
                p.btn("돌아가기", "rt.usage_back");
                p
            }
            Panel::Filters => {
                let mut p = Page::new(
                    "사용량 필터",
                    "직접 지정은 PC 날짜를 YYYY-MM-DD 형식으로 입력하세요. 마지막 날짜를 포함합니다.\n히트맵은 마지막 날짜에서 35일을 표시합니다. 한도 그래프는 제공사와 5시간·주간 구간만 적용합니다.",
                );
                p.choice("제공사", &u.provider, &u.providers);
                p.choice("모델", &u.model, &u.models);
                p.choice("역할", &u.role, &u.roles);
                p.choice(
                    "호출 구분",
                    &u.purpose,
                    &choices(&[
                        ("전체 호출", "*"),
                        ("계획", "plan"),
                        ("구현", "code"),
                        ("테스트", "test"),
                        ("리뷰", "review"),
                        ("종합", "synthesis"),
                        ("재시도", "retry"),
                        ("후속 호출", "followup"),
                        ("자문", "consult"),
                        ("목적 미기록", "unknown"),
                        ("참여 CLI 회차 · 호출 제외", "terminal"),
                    ]),
                );
                let mut scopes = choices(&[
                    ("전체 기록", "all"),
                    ("네이티브", "native"),
                    ("이전 프로필", "legacy"),
                ]);
                if !self.snap.run.is_empty() {
                    scopes.extend(choices(&[
                        ("현재 작업 폴더", "project"),
                        ("현재 실행", "run"),
                    ]));
                }
                p.choice("범위", &u.scope, &scopes);
                p.choice("기간", &u.period, &periods);
                p.entry("시작일", 'e', &u.from);
                p.entry("종료일", 'e', &u.to);
                p.btn("적용", "rt.usage_filter_apply");
                p.btn("초기화", "rt.usage_reset");
                p.btn("돌아가기", "rt.usage_back");
                p
            }
            Panel::Limits => {
                let mut p = Page::new(
                    "플랜 한도 · PC 전용",
                    format!(
                        "공식 CLI의 계정 조회 또는 로컬 모델 목록만 요청합니다. 계정별로 조회 후 ‘새로고침’을 누르세요.\n\n{}",
                        self.data
                    ),
                );
                p.choice(
                    "조회 대상",
                    &u.target,
                    &choices(&[
                        ("Codex", "codex"),
                        ("Claude Code", "claude"),
                        ("Ollama", "ollama"),
                    ]),
                );
                p.choice(
                    "한도 구간",
                    &u.tab,
                    &choices(&[("5시간", "5h"), ("주간", "7d")]),
                );
                p.confirm("지금 조회","rt.usage_sync","선택한 공식 CLI에서 한도를 읽거나 로컬 Ollama 모델 수를 확인할까요? 모델 호출과 신뢰 승인은 수행하지 않습니다.");
                p.btn("새로고침", "rt.usage_refresh");
                p.btn("돌아가기", "rt.usage_back");
                p
            }
        };
        if !self.snap.run.is_empty() {
            q.btn("현재 실행", "rt.node");
        }
        q.btn("현황 · 기록", "rt.reports");
        // The report header also has the Runs shortcut. Keep the compact
        // action grid to eight cells when both pagination controls are shown.
        if q.actions.len() < 7 {
            q.btn("실행 목록", "rt.list");
        }
        if q.actions.len() >= 8 {
            q.actions.retain(|(_, key, _)| *key != "rt.reports");
        }
        q.btn("캔버스", "home");
        q
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn usage_click_opens_only_the_displayed_time_or_role() {
        let mut heat = Dashboard {
            tab: "heat".into(),
            chart: r#"{"dates":["2026-12-01"],"series":[["hour",[],[3]]]}"#.into(),
            ..Dashboard::default()
        };
        assert!(heat.drill("66:0").is_err());
        heat.drill("0:0").unwrap();
        assert_eq!(heat.tab, "timeline");
        assert_eq!(heat.hour, "0");
        assert_eq!(heat.from, "2026-12-01");
        let mut matrix = Dashboard {
            tab: "matrix".into(),
            chart: r#"{"cols":["code"],"series":[["ollama · model",[],[0]]]}"#.into(),
            ..Dashboard::default()
        };
        matrix.drill("0:0").unwrap();
        assert_eq!(
            (
                matrix.provider.as_str(),
                matrix.model.as_str(),
                matrix.role.as_str()
            ),
            ("ollama", "model", "code")
        );
    }
    #[test]
    fn chart_frames_are_strict_and_revision_bound() {
        assert_eq!(
            frame("heat\tt\t2\t1\ta\tb\tc\t-1\t0", 9).unwrap(),
            "VIS\t9\theat\t74\t2\t1\t61\t62\t63\t-1\t0"
        );
        for bad in [
            "line\tt\t3\t1\ta\tb",
            "bars\tt\t1\t1\tx\tr\t101",
            "board\tt\t1\t1\tx\tr\t0",
        ] {
            assert!(frame(bad, 1).is_none());
        }
    }
    #[test]
    fn toolbar_shortcuts_cannot_invoke_an_external_provider() {
        let mut r = Runner::default();
        r.view(Tab::Reports);
        r.report = "usage".into();
        let choose = |r: &mut Runner, key: &str| r.usage_action("rt.usage_tab", &[key.into()]);
        assert!(choose(&mut r, "account:claude").is_ok());
        assert!(r.usage.panel == Panel::Limits);
        assert_eq!(r.usage.target, "claude");
        assert!(choose(&mut r, "account:other").is_err());
        assert!(choose(&mut r, "sync").is_err());
        assert!(choose(&mut r, "metric:custom").is_err());
        assert!(choose(&mut r, "period:custom").is_ok());
        assert!(r.usage.panel == Panel::Filters);
        assert_eq!(r.usage.period, "custom");
    }
    #[test]
    fn dashboard_forms_fit() {
        let mut r = Runner::default();
        r.snap.run = "active".into();
        for panel in [Panel::Main, Panel::Filters, Panel::Limits, Panel::Assign] {
            r.usage.panel = panel;
            let q = r.usage_page();
            assert!(q.fields.len() <= 10 && q.actions.len() <= 8);
        }
    }
}
