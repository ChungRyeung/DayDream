//! UI receives only short labels and percentages. Missing measurement is -1.
use super::*;
use chrono::Timelike;
use std::fmt::Write;
fn stamp(at: u64, fmt: &str) -> String {
    Local
        .timestamp_opt(at as i64, 0)
        .single()
        .map(|d| d.format(fmt).to_string())
        .unwrap_or_else(|| "—".into())
}
fn value(n: Option<f64>, m: &str) -> String {
    match n {
        None => "—".into(),
        Some(n) if m == "cost" => format!("$ {:.5}", n),
        Some(n) if m == "time" => format!("{n:.1}초"),
        Some(n) => format!("{n:.0}"),
    }
}
fn label(metric: &str) -> &str {
    match metric {
        "input" => "입력",
        "output" => "출력",
        "cache" => "캐시 읽기",
        "cost" => "비용 USD",
        "calls" => "시도",
        "time" => "실행 시간",
        _ => "토큰",
    }
}
#[derive(Default, Clone)]
struct Total {
    sum: f64,
    n: usize,
}
impl Total {
    fn add(&mut self, v: Option<f64>) {
        if let Some(n) = v {
            self.sum += n;
            self.n += 1;
        }
    }
    fn get(&self) -> Option<f64> {
        (self.n > 0).then_some(self.sum)
    }
    fn show(&self, m: &str) -> String {
        value(self.get(), m)
    }
}
#[derive(Default)]
struct Stats {
    tokens: Total,
    input: Total,
    output: Total,
    cached: Total,
    written: Total,
    base: f64,
    cost: Total,
    estimate: Total,
    measured: Total,
    duration: Total,
    metric: Total,
    calls: usize,
    failed: usize,
    retry: usize,
    legacy: usize,
    aggregate: usize,
}
impl Stats {
    fn add(&mut self, row: &Entry, key: &str) {
        self.metric.add(row.metric(key));
        self.tokens.add(row.metric("tokens"));
        self.input.add(row.metric("input"));
        self.output.add(row.metric("output"));
        self.cached.add(row.metric("cache"));
        self.written.add(row.written.map(|n| n as f64));
        if row.cached.is_some() {
            self.base += row.input.unwrap_or_default() as f64;
        }
        self.cost.add(row.metric("cost"));
        self.measured.add(row.reported);
        if row.reported.is_none() {
            self.estimate.add(row.estimate);
        }
        self.duration.add(row.metric("time"));
        self.calls += (!row.aggregate && row.purpose != "terminal") as usize;
        self.aggregate += row.aggregate as usize;
        self.failed += row.failed as usize;
        self.retry += row.retry as usize;
        self.legacy += row.legacy as usize;
    }
    fn hit(&self) -> String {
        if self.base > 0. {
            format!("{:.1}%", 100. * self.cached.sum / self.base)
        } else {
            "—".into()
        }
    }
    fn line(&self) -> String {
        format!(
            "{}회 · {} 토큰 (입력 {} / 출력 {}) · 캐시 읽기 {} / 쓰기 {} · 적중 {} · {}",
            self.calls,
            self.tokens.show("tokens"),
            self.input.show("input"),
            self.output.show("output"),
            self.cached.show("cache"),
            self.written.show("cache"),
            self.hit(),
            self.cost.show("cost")
        )
    }
}
struct Chart {
    kind: &'static str,
    title: String,
    columns: Vec<String>,
    rows: Vec<(String, Vec<Option<f64>>)>,
}
impl Chart {
    fn finish(mut self, metric: &str) -> String {
        self.rows.truncate(64);
        if self.rows.is_empty() {
            self.rows
                .push(("기록 없음".into(), vec![None; self.columns.len()]));
        }
        let max = if self.kind == "line" {
            100.
        } else {
            let peak = self
                .rows
                .iter()
                .flat_map(|(_, v)| v.iter().flatten())
                .copied()
                .reduce(f64::max);
            let _ = write!(self.title, " · 최고 {}", value(peak, metric));
            peak.unwrap_or(0.)
        };
        let mut data = vec![
            self.kind.to_owned(),
            self.title,
            self.columns.len().to_string(),
            self.rows.len().to_string(),
        ];
        data.extend(self.columns);
        for (name, values) in self.rows {
            data.push(name);
            for v in values {
                let percent = match v {
                    None => -1,
                    Some(0.) => 0,
                    Some(n) => (n / max * 100.).round().clamp(1., 100.) as i16,
                };
                data.push(percent.to_string());
            }
        }
        data.join("\t")
    }
}
fn buckets(n: usize) -> Vec<Total> {
    vec![Total::default(); n]
}
fn points(items: &[Total]) -> Vec<Option<f64>> {
    items.iter().map(Total::get).collect()
}
fn rank(map: &BTreeMap<String, Stats>) -> Vec<(&String, &Stats)> {
    let mut sorted = map.iter().collect::<Vec<_>>();
    sorted.sort_by(|a, b| b.1.metric.sum.total_cmp(&a.1.metric.sum));
    sorted
}
fn timeline(q: &Query, l: &Ledger, out: &mut String) -> Chart {
    let length = q.end - q.start;
    let n = match length {
        ..=10801 => 18,
        10802..=86401 => 24,
        86402..=604801 => 28,
        _ => 35,
    };
    let interval = length.div_ceil(n as u64);
    let fmt = if length <= DAY + 1 {
        "%H:%M"
    } else if length <= 7 * DAY + 1 {
        "%d %H시"
    } else {
        "%m/%d"
    };
    let mut groups = BTreeMap::new();
    let mut totals = buckets(n);
    for row in &l.rows {
        let series = groups
            .entry(row.provider.clone())
            .or_insert_with(|| buckets(n));
        let i = ((row.at - q.start) / interval) as usize;
        let v = row.metric(q.metric);
        series[i].add(v);
        totals[i].add(v)
    }
    let _ = writeln!(out, "\n구간 시작 · {} 합계", label(q.metric));
    let columns = (0..n)
        .map(|i| {
            let start = q.start + i as u64 * interval;
            if totals[i].n > 0 {
                let _ = writeln!(
                    out,
                    "{}  {}",
                    stamp(start, "%m/%d %H:%M"),
                    totals[i].show(q.metric)
                );
            }
            stamp(start, fmt)
        })
        .collect();
    Chart {
        kind: "bars",
        title: format!("타임라인 · {}", label(q.metric)),
        columns,
        rows: groups.into_iter().map(|(p, v)| (p, points(&v))).collect(),
    }
}
fn heat(q: &Query, l: &Ledger, out: &mut String) -> Chart {
    let mut cells = vec![buckets(35); 24];
    let mut days = buckets(35);
    let start = Local
        .timestamp_opt(q.start as i64, 0)
        .single()
        .expect("validated date")
        .date_naive();
    for row in &l.rows {
        let Some(time) = Local.timestamp_opt(row.at as i64, 0).single() else {
            continue;
        };
        let i = (time.date_naive() - start).num_days() as usize;
        if i >= 35 {
            continue;
        }
        let v = row.metric(q.metric);
        cells[time.hour() as usize][i].add(v);
        days[i].add(v);
    }
    let _ = writeln!(out, "\n최근 35일 · PC 현지 시각 · 일별 합계 / 피크");
    let columns = (0..35)
        .map(|i| {
            let date = (start + chrono::Days::new(i as u64))
                .format("%m/%d")
                .to_string();
            if let Some((hour, peak)) = cells
                .iter()
                .enumerate()
                .filter(|(_, c)| c[i].n != 0)
                .max_by(|a, b| a.1[i].sum.total_cmp(&b.1[i].sum))
            {
                let _ = writeln!(
                    out,
                    "{date}  {}  ·  {hour:02}시  {}",
                    days[i].show(q.metric),
                    peak[i].show(q.metric)
                );
            }
            date
        })
        .collect();
    Chart {
        kind: "heat",
        title: format!("35일 히트맵 · {}", label(q.metric)),
        columns,
        rows: cells
            .iter()
            .enumerate()
            .map(|(h, c)| (format!("{h:02}시"), points(c)))
            .collect(),
    }
}
/// A trend is meaningful only within the same measured reset window.
/// Exclude stale samples, resets, credits, duplicate times and flat usage.
pub(super) fn forecast(history: &[&limits::Limit], now: u64) -> Option<u64> {
    let last = *history.last()?;
    let end = last.reset?;
    let start = end.saturating_sub(last.window * 60);
    if last.expired(now) || last.at > now || now.saturating_sub(last.at) > last.window * 15 {
        return None;
    }
    let mut points = history
        .iter()
        .copied()
        .filter(|v| v.reset == Some(end) && (start..end).contains(&v.at))
        .collect::<Vec<_>>();
    points.dedup_by_key(|r| r.at);
    let first = *points.first()?;
    let elapsed = last.at.checked_sub(first.at)?;
    let spent = last.percent - first.percent;
    if points.len() < 3
        || elapsed < 300
        || spent < 1.
        || points.windows(2).any(|a| a[0].percent > a[1].percent)
    {
        return None;
    }
    let at = last
        .at
        .saturating_add(((100. - last.percent) * elapsed as f64 / spent).ceil() as u64);
    (at >= now).then_some(at)
}
fn limits(q: &Query, l: &Ledger, out: &mut String, now: u64) -> Chart {
    let (window, name) = if q.tab == "5h" {
        (300, "5시간")
    } else {
        (10080, "주간")
    };
    let mut groups: BTreeMap<&str, Vec<&limits::Limit>> = BTreeMap::new();
    for item in &l.limits {
        if item.window == window && (q.provider == "*" || q.provider == item.provider) {
            groups.entry(&item.provider).or_default().push(item);
        }
    }
    let _ = writeln!(
        out,
        "\n계정 한도 · {name} · PC 조회 시점 기준\n{}\n모델·역할·작업 범위는 DayDream 집계에만 적용합니다.\nOllama는 로컬 실행으로 구독 한도가 없습니다.",
        l.status
    );
    let columns = (0..=40)
        .map(|x| format!("{:.0}%", x as f64 * 2.5))
        .collect::<Vec<_>>();
    let mut rows = vec![];
    for (p, history) in groups {
        let Some(last) = history.last() else { continue };
        let reset = last
            .reset
            .map(|r| stamp(r, "%m/%d %H:%M"))
            .unwrap_or_else(|| "미제공".into());
        let expired = last.expired(now);
        let _ = writeln!(
            out,
            "\n{p}  {:.1}% 사용 · 잔여 {:.1}% · {} 관측{}\n초기화 {reset}",
            last.percent,
            100. - last.percent,
            stamp(last.at, "%m/%d %H:%M"),
            if expired { " · 이전 구간" } else { "" }
        );
        if expired {
            continue;
        }
        let mut series = vec![None; 41];
        if let Some(end) = last.reset {
            let start = end.saturating_sub(window * 60);
            for v in history
                .iter()
                .filter(|v| v.reset == Some(end) && (start..end).contains(&v.at))
            {
                let i = ((v.at - start) * 40 / (window * 60)).min(40) as usize;
                series[i] = Some(v.percent);
            }
            let pace = 100. * last.at.saturating_sub(start) as f64 / (window * 60) as f64;
            let _ = writeln!(
                out,
                "시간 경과 {pace:.1}% · 사용 차이 {:+.1}%p",
                last.percent - pace
            );
            let expected = match forecast(&history, now) {
                Some(at) if at < end => format!(
                    "소진 예상 {} · 현재 사용 속도 기준",
                    stamp(at, "%m/%d %H:%M")
                ),
                Some(_) => "현재 사용 속도에서는 초기화가 먼저입니다.".into(),
                None => "소진 예상 보류 · 같은 구간의 최근 증가 표본 3개 이상 필요".into(),
            };
            let _ = writeln!(out, "{expected}");
        } else {
            let _ = writeln!(out, "초기화 시각이 없어 경과율 그래프에서 제외했습니다.");
            continue;
        }
        if rows.len() < 6 {
            rows.push((p.into(), series));
        }
    }
    if rows.is_empty() {
        let _ = writeln!(
            out,
            "\n이 구간에 표시할 관측값이 없습니다. ‘한도 조회’에서 제공사를 선택하세요."
        );
    }
    let _ = writeln!(
        out,
        "\n곡선은 같은 초기화 시각의 관측값만 연결합니다. 계정 전환 시 서비스를 다시 시작하세요."
    );
    Chart {
        kind: "line",
        title: format!("{name} 사용률 · 경과율 → 사용률"),
        columns,
        rows,
    }
}
fn matrix(q: &Query, l: &Ledger, out: &mut String) -> Chart {
    let cols = l
        .rows
        .iter()
        .map(|r| r.role.clone())
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>();
    let mut groups = BTreeMap::new();
    for row in &l.rows {
        let group = groups
            .entry(format!("{} · {}", row.provider, row.model))
            .or_insert_with(|| buckets(cols.len()));
        if let Ok(i) = cols.binary_search(&row.role) {
            group[i].add(row.metric(q.metric))
        }
    }
    let _ = writeln!(out, "\n제공사 · 모델별 역할 분포");
    for (name, items) in groups.iter().take(64) {
        let _ = writeln!(
            out,
            "{name}\n{}",
            cols.iter()
                .zip(items)
                .filter(|(_, t)| t.n != 0)
                .map(|(k, v)| format!("{k} {}", v.show(q.metric)))
                .collect::<Vec<_>>()
                .join(" · ")
        );
    }
    Chart {
        kind: "heat",
        title: format!("역할 매트릭스 · {}", label(q.metric)),
        columns: if cols.is_empty() {
            vec!["역할".into()]
        } else {
            cols
        },
        rows: groups.into_iter().map(|(k, v)| (k, points(&v))).collect(),
    }
}
pub(super) fn render(q: &Query, l: &Ledger, now: u64, desktop: bool) -> (String, String) {
    let mut sums = Stats::default();
    let mut models = BTreeMap::<String, Stats>::new();
    let mut providers = BTreeMap::<String, Stats>::new();
    for row in &l.rows {
        sums.add(row, q.metric);
        providers
            .entry(row.provider.clone())
            .or_default()
            .add(row, q.metric);
        models
            .entry(format!("{} · {}", row.provider, row.model))
            .or_default()
            .add(row, q.metric);
    }
    let mut out = format!(
        "{} — {}  ·  PC 현지 시각\n{}\n실패 {} · 추가 시도 {} · 측정 누락 {} · 이전 프로필 {}건\n보고 비용 {} · 추산 {} · 가격 정보 {}/{}건",
        stamp(q.start, "%Y/%m/%d %H:%M"),
        stamp(q.end - 1, "%m/%d %H:%M"),
        sums.line(),
        sums.failed,
        sums.retry,
        l.rows.len() - sums.tokens.n,
        sums.legacy,
        sums.measured.show("cost"),
        sums.estimate.show("cost"),
        sums.cost.n,
        l.rows.len()
    );
    if sums.aggregate > 0 {
        let _ = write!(
            out,
            "\n이전 네이티브 집계 {}건은 실행 시작 시각에 합산 · 횟수 제외",
            sums.aggregate
        );
    }
    if l.omitted > 0 {
        let _ = write!(out, "\n이전 기록 {}건을 읽지 못했습니다.", l.omitted);
    }
    if l.rows.is_empty() {
        out.push_str("\n선택한 기간과 범위에 기록이 없습니다.");
    }
    if q.purpose == "terminal" {
        let _ = writeln!(
            out,
            "\n참여 CLI 접속 기록 {}건 · 직접 조작, 토큰과 모델 호출로 집계하지 않음",
            l.rows.len()
        );
    } else {
        let _ = writeln!(
            out,
            "\n재시도 {} · 후속 호출 {} · 자문 {}",
            l.rows.iter().filter(|r| r.retry).count(),
            l.rows.iter().filter(|r| r.followup).count(),
            l.rows.iter().filter(|r| r.purpose == "consult").count()
        );
    }
    out.push('\n');
    let chart = match q.tab {
        "5h" | "7d" => limits(q, l, &mut out, now),
        "timeline" => timeline(q, l, &mut out),
        "heat" => heat(q, l, &mut out),
        "matrix" => matrix(q, l, &mut out),
        _ => {
            let data = if q.tab == "plan" { &providers } else { &models };
            if q.tab == "calls" {
                let _ = writeln!(out, "\n최근 시도 250건 · {} / 실행 시간", label(q.metric));
                for r in l.rows.iter().rev().take(250) {
                    let _ = writeln!(
                        out,
                        "{}  {} · {} · {}{}\n{} / {}",
                        stamp(r.at, "%m/%d %H:%M:%S"),
                        r.provider,
                        r.model,
                        r.role,
                        if r.failed {
                            " · 실패"
                        } else if r.aggregate {
                            " · 누계"
                        } else {
                            ""
                        },
                        value(r.metric(q.metric), q.metric),
                        value(r.metric("time"), "time")
                    );
                }
            } else if q.tab == "plan" {
                let _ = writeln!(
                    out,
                    "\n작업 계획 · 선택 기간 내 이전 시도 기준\n보고값 평균이며 구독 한도나 향후 요금 예측값이 아닙니다."
                );
                for (provider, s) in rank(data) {
                    let mean = |t: &Total| t.get().map(|n| n / t.n as f64);
                    let _ = writeln!(
                        out,
                        "\n{provider}  ·  {}회 중 실패 {}회\n평균 {} 토큰 · {} · {}",
                        s.calls,
                        s.failed,
                        if s.aggregate == 0 {
                            value(mean(&s.tokens), "tokens")
                        } else {
                            "—".into()
                        },
                        value(mean(&s.duration), "time"),
                        value(mean(&s.cost), "cost")
                    );
                }
            } else {
                let _ = writeln!(out, "\n제공사 합계");
                for (p, s) in rank(&providers) {
                    let _ = writeln!(out, "{p} · {}", s.line());
                }
                let _ = writeln!(out, "\n모델별 {} · 상위 64개", label(q.metric));
                for (name, s) in rank(data).into_iter().take(64) {
                    let share = if sums.metric.sum > 0. && s.metric.n > 0 {
                        format!("{:.1}%", s.metric.sum / sums.metric.sum * 100.)
                    } else {
                        "—".into()
                    };
                    let _ = writeln!(
                        out,
                        "\n{name} · {} ({share})\n{}",
                        s.metric.show(q.metric),
                        s.line()
                    );
                }
            }
            Chart {
                kind: "bars",
                title: format!(
                    "{}별 {}",
                    if q.tab == "plan" {
                        "제공사"
                    } else {
                        "모델"
                    },
                    label(q.metric)
                ),
                columns: vec![label(q.metric).into()],
                rows: rank(data)
                    .into_iter()
                    .take(64)
                    .map(|(name, s)| (name.clone(), vec![s.metric.get()]))
                    .collect(),
            }
        }
    };
    out.push_str("\n— 는 미제공입니다. 실제 보고된 작업 수치만 합산합니다.\n직접 조작 CLI는 전송 횟수·토큰 합산에서 제외합니다. 이전 프로필은 최근 최대 200개 기록을 포함합니다. 비용은 구독 청구액과 다를 수 있습니다.");
    if !desktop {
        return (chart.finish(q.metric), out);
    }
    // The desktop receives only filtered, displayable values, never the raw
    // ledger, identifiers, file paths, command output or credential metadata.
    let fields = |a: &Stats| {
        [
            a.tokens.show("tokens"),
            a.input.show("input"),
            a.output.show("output"),
            a.hit(),
            a.calls.to_string(),
            a.cost.show("cost"),
            a.cached.show("cache"),
            a.written.show("cache"),
            a.failed.to_string(),
            a.estimate.n.to_string(),
            a.cost.n.to_string(),
            a.tokens.n.to_string(),
        ]
    };
    let limits = ["codex","claude"].map(|provider| {
        [300,10080].map(|window| {
            if q.provider != "*" && q.provider != provider {return None;}
            let matching = || l.limits.iter().filter(|r| r.provider == provider && r.window == window);
            let last = matching().next_back().filter(|r| !r.expired(now))?;
            let mut dots = vec![];
            if let Some(end) = last.reset {
                let start = end.saturating_sub(window*60);
                // Bound each series while retaining the most recent reading.
                for r in matching().rev().filter(|r|r.reset==Some(end) && (start..end).contains(&r.at)).take(256) {
                    dots.push((100. * (r.at-start) as f64 / (window*60) as f64, r.percent,stamp(r.at,"%m/%d %H:%M")));
                }
                dots.reverse();
            }
            let projected=forecast(&matching().collect::<Vec<_>>(),now);
            Some(serde_json::json!({"used":last.percent,"dots":dots,"at":stamp(last.at,"%m/%d %H:%M"),"reset":last.reset.map(|t|stamp(t,"%m/%d %H:%M")),
             "forecast":projected.zip(last.reset).map(|(at,reset)|if at>=reset{"reset".to_owned()}else{stamp(at,"%m/%d %H:%M")})}))
        })
    });
    let table = rank(&models)
        .into_iter()
        .take(64)
        .map(|(k, a)| (k, fields(a)))
        .collect::<Vec<_>>();
    let local = providers.get("ollama").map(fields);
    let series = chart
        .rows
        .iter()
        .take(64)
        .map(|(name, points)| {
            (
                name,
                points
                    .iter()
                    .map(|n| value(*n, q.metric))
                    .collect::<Vec<_>>(),
                points,
            )
        })
        .collect::<Vec<_>>();
    // Native samples record completion; migrated reports record the start.
    // Durations are given in ms. Never invent a duration for old aggregates.
    let mut intervals = Vec::new();
    if q.tab == "timeline" {
        for r in l
            .rows
            .iter()
            .rev()
            .filter(|r| !r.aggregate)
            .skip(l.page.saturating_mul(250))
            .take(250)
        {
            let t = r.at.saturating_mul(1000);
            let elapsed = r.duration.unwrap_or(0);
            let from = if r.legacy {
                t
            } else {
                t.saturating_sub(elapsed)
            };
            let to = if r.legacy {
                t.saturating_add(elapsed)
            } else {
                t
            };
            let elapsed = r
                .duration
                .map(|ms| {
                    if ms < 1000 {
                        format!("{ms}ms")
                    } else {
                        format!("{:.1}초", ms as f64 / 1000.)
                    }
                })
                .unwrap_or_else(|| "—".into());
            intervals.push(serde_json::json!([
                from,
                to,
                stamp(from / 1000, "%m/%d %H:%M:%S"),
                format!(
                    "{} · {}{}{}{}",
                    r.provider,
                    r.role,
                    if r.purpose == "consult" {
                        " · consult"
                    } else if r.purpose == "terminal" {
                        " · CLI"
                    } else {
                        ""
                    },
                    if r.retry { " · retry" } else { "" },
                    if r.followup { " · follow-up" } else { "" }
                ),
                r.model,
                elapsed,
                value(r.metric(q.metric), q.metric),
                r.failed,
                r.run,
                r.provider,
                r.role,
                r.node,
                r.sequence,
                r.purpose,
                r.retry,
                r.followup
            ]));
        }
    }
    let dates = if q.tab == "heat" {
        let start = Local
            .timestamp_opt(q.start as i64, 0)
            .single()
            .expect("validated date")
            .date_naive();
        (0..35)
            .map(|i| {
                (start + chrono::Days::new(i))
                    .format("%Y-%m-%d")
                    .to_string()
            })
            .collect::<Vec<_>>()
    } else {
        vec![]
    };
    let summary = serde_json::json!({
        "dates":dates,"purpose":q.purpose,"hour":q.hour,
        "page":l.page,"calls":l.rows.iter().filter(|r|!r.aggregate).count(),
        "intervals":intervals,"tab": q.tab, "title":chart.title,"cols":chart.columns,"series":series,
        "limits":limits,"local":local,"totals":fields(&sums),"table":table,
        "range":format!("{} – {}",stamp(q.start,"%m/%d %H:%M"),stamp(q.end-1,"%m/%d %H:%M")),
        "metric":label(q.metric),"providers":providers.len(),"models":models.len(),
        "provider":q.provider,"role":q.role,"model":q.model,"scope":q.scope,"now":stamp(now,"%H:%M:%S"),
    });
    (summary.to_string(), out)
}
