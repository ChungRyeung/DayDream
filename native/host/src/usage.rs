//! PC-only usage. The ledger saves counters, no command, output, account or project text.
#![forbid(unsafe_code)]
use crate::{Core, Result, catalog, epoch};
use chrono::{Local, NaiveDate, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
mod chart;
mod limits;
mod routes;
#[cfg(test)]
mod tests;
const INVALID: &str = "사용량 필터와 기간을 확인하세요.";
const DAY: u64 = 86_400;

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct Sample {
    #[serde(default)]
    pub(crate) purpose: String,
    #[serde(default)]
    pub(crate) retried: bool,
    #[serde(default)]
    pub(crate) continuation: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    history: Option<Checkpoint>,
    provider: String,
    model: String,
    role: String,
    at: u64,
    duration: u64,
    input: Option<u64>,
    output: Option<u64>,
    ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) estimate_nano: Option<u64>,
}
#[derive(Clone, Serialize, Deserialize)]
struct Checkpoint {
    node: String,
    attempt: String,
    states: Vec<String>,
    cancelled: bool,
}
impl Sample {
    pub(crate) fn belongs(&self, node: &str) -> bool {
        self.purpose != "consult" && self.history.as_ref().is_some_and(|h| h.node == node)
    }
    pub(crate) fn cli(&mut self, ok: bool) {
        self.purpose = "terminal".into();
        self.ok = ok;
    }
    pub(crate) fn remember<'a>(
        &mut self,
        id: &str,
        attempt: &str,
        states: impl Iterator<Item = &'a str>,
        cancelled: bool,
    ) {
        self.history = Some(Checkpoint {
            node: id.into(),
            attempt: attempt.into(),
            states: states.take(256).map(str::to_owned).collect(),
            cancelled,
        });
    }
    pub(super) fn watch_row(&self, number: usize) -> Value {
        let end = self.at.saturating_mul(1000);
        let known = self.input.zip(self.output).filter(|&t| t != (0, 0));
        let mut row = serde_json::json!({
            "number":number,"at":end.saturating_sub(self.duration),"endedAt":end,
            "state":if known.is_some() {"reported"} else {"unknown"},
            "outcome":if self.ok {"completed"} else {"failed"},
            "kind":if self.purpose=="consult"||self.role=="consult" {"consult"} else {"role"},
            "purpose":purpose(&self.purpose),"retried":self.retried,"continuation":self.continuation,
            "role":role(&self.role),"provider":catalog::provider(&self.provider),
            "model":catalog::model(&self.model)
        });
        if let Some((input, output)) = known {
            row["input"] = input.into();
            row["output"] = output.into();
        }
        if let Some(charge) = self.estimate_nano {
            row["estimate"] = charge.into();
        }
        row
    }
    pub(crate) fn new(
        node: &crate::flow::Node,
        counters: Option<(u64, u64)>,
        duration: u64,
    ) -> Self {
        Self {
            history: None,
            purpose: purpose(node.role()).into(),
            retried: false,
            continuation: false,
            provider: catalog::provider(node.field("provider")).to_string(),
            model: catalog::model(node.field("model")).to_string(),
            role: role(node.role()).into(),
            at: epoch(),
            duration,
            input: counters.map(|(i, _)| i),
            output: counters.map(|(_, o)| o),
            ok: counters.is_some(),
            estimate_nano: None,
        }
    }
}
fn purpose(v: &str) -> &str {
    match v {
        "plan" | "code" | "test" | "review" | "synthesis" | "consult" | "terminal" => v,
        _ => "unknown",
    }
}
fn role(v: &str) -> &str {
    match v {
        "plan" | "code" | "test" | "review" | "consult" | "synthesis" | "worker" | "coder"
        | "planner" | "reviewer" | "tester" | "orchestrator" | "research" | "manager" => v,
        _ => "기타",
    }
}
#[derive(Default, Clone)]
struct Entry {
    purpose: String,
    followup: bool,
    sequence: usize,
    node: Option<String>,
    // Transient PC chart target. Never store in Sample or accept from legacy files.
    run: Option<String>,
    provider: String,
    model: String,
    role: String,
    at: u64,
    duration: Option<u64>,
    input: Option<u64>,
    output: Option<u64>,
    cached: Option<u64>,
    written: Option<u64>,
    reported: Option<f64>,
    estimate: Option<f64>,
    failed: bool,
    retry: bool,
    legacy: bool,
    aggregate: bool,
}
impl Entry {
    fn migrated(v: &Value) -> Option<Self> {
        if v["state"] == "unsent" || v["awaitingSend"] == true {
            return None;
        }
        let at = v["at"].as_u64()?;
        let provider = catalog::provider(v["provider"].as_str().unwrap_or_default());
        let count = |key: &str| {
            v[key]
                .as_u64()
                .filter(|n| *n <= 10_000_000_000 && v["state"] == "reported")
        };
        let cached = count("cached");
        let written = count("written");
        let (mut input, output) = count("input").zip(count("output")).unzip();
        if matches!(provider, "claude" | "anthropic-api")
            && v["cacheBasis"] == "separate-field"
            && let Some(n) = input.as_mut()
        {
            *n += cached.unwrap_or_default() + written.unwrap_or_default();
        }
        let price = |key: &str| v[key].as_f64().filter(|n| (0.0..=1e18).contains(n));
        Some(Self {
            sequence: 0,
            node: None,
            run: None,
            provider: provider.into(),
            model: catalog::model(v["model"].as_str().unwrap_or_default()).into(),
            role: role(
                v["role"]
                    .as_str()
                    .or_else(|| v["purpose"].as_str())
                    .unwrap_or_default(),
            )
            .into(),
            purpose: if v["kind"] == "consult" {
                "consult".into()
            } else {
                purpose(v["purpose"].as_str().unwrap_or_default()).into()
            },
            at: at / 1000,
            duration: v["endedAt"].as_u64().and_then(|end| end.checked_sub(at)),
            input,
            output,
            cached: cached.filter(|n| input.is_some_and(|i| *n <= i)),
            written,
            reported: price("reportedUSD"),
            estimate: price("estimate").map(|n| n / 1e9),
            failed: v["outcome"] == "failed",
            retry: v["retried"] == true,
            followup: v["continuation"] == true,
            legacy: true,
            aggregate: false,
        })
    }
    fn metric(&self, key: &str) -> Option<f64> {
        match key {
            "tokens" => self
                .input
                .zip(self.output)
                .map(|(i, o)| i as f64 + o as f64),
            "input" => self.input.map(|n| n as f64),
            "output" => self.output.map(|n| n as f64),
            "cache" => self.cached.map(|n| n as f64),
            "cost" => self.reported.or(self.estimate),
            "time" => self.duration.map(|n| n as f64 / 1000.),
            "calls" => (!self.aggregate && self.purpose != "terminal").then_some(1.),
            _ => None,
        }
    }
}
struct Query<'a> {
    purpose: &'a str,
    hour: Option<u32>,
    tab: &'a str,
    metric: &'a str,
    scope: &'a str,
    provider: &'a str,
    model: &'a str,
    role: &'a str,
    run: &'a str,
    start: u64,
    end: u64,
}
fn midnight(s: &str, last: bool) -> Result<u64> {
    let mut date = NaiveDate::parse_from_str(s, "%Y-%m-%d").map_err(|_| INVALID)?;
    if last {
        date = date.succ_opt().ok_or(INVALID)?;
    }
    let t = Local
        .from_local_datetime(&date.and_hms_opt(0, 0, 0).ok_or(INVALID)?)
        .single()
        .ok_or(INVALID)?;
    u64::try_from(t.timestamp()).map_err(|_| INVALID.into())
}
impl<'a> Query<'a> {
    fn parse(args: &[&'a str], now: u64) -> Result<Self> {
        let &[
            tab,
            period,
            metric,
            provider,
            model,
            role,
            scope,
            run,
            from,
            to,
        ] = args
        else {
            return Err(INVALID.into());
        };
        if !matches!(
            tab,
            "overview"
                | "5h"
                | "7d"
                | "timeline"
                | "matrix"
                | "heat"
                | "telemetry"
                | "plan"
                | "calls"
        ) || !matches!(
            metric,
            "tokens" | "input" | "output" | "calls" | "cache" | "cost" | "time"
        ) || !matches!(scope, "all" | "run" | "project" | "native" | "legacy")
        {
            return Err(INVALID.into());
        }
        if [provider, model, role]
            .iter()
            .any(|s| s.len() > 128 || s.chars().any(char::is_control))
        {
            return Err(INVALID.into());
        }
        let (mut start, mut end) = match period {
            "custom" => (midnight(from, false)?, midnight(to, true)?.min(now + 1)),
            _ => {
                let length = match period {
                    "3h" => 10800,
                    "24h" => DAY,
                    "7d" => 7 * DAY,
                    "35d" => 35 * DAY,
                    _ => return Err(INVALID.into()),
                };
                (now.saturating_sub(length), now + 1)
            }
        };
        if start >= end || end - start > 367 * DAY {
            return Err(INVALID.into());
        }
        if tab == "heat" {
            let date = Local
                .timestamp_opt((end - 1) as i64, 0)
                .single()
                .ok_or(INVALID)?
                .date_naive();
            start = midnight(&(date - chrono::Days::new(34)).to_string(), false)?;
        } else if matches!(tab, "5h" | "7d") {
            start = now.saturating_sub(if tab == "5h" { 18000 } else { 7 * DAY });
            end = now + 1;
        }
        Ok(Self {
            tab,
            purpose: "*",
            hour: None,
            metric,
            scope,
            provider,
            model,
            role,
            run,
            start,
            end,
        })
    }
    fn accepts(&self, row: &Entry) -> bool {
        (self.start..self.end).contains(&row.at)
            && (self.provider == "*" || self.provider == row.provider)
            && (self.model == "*" || self.model == row.model)
            && (self.role == "*" || self.role == row.role)
            && self.hour.is_none_or(|hour| {
                Local
                    .timestamp_opt(row.at as i64, 0)
                    .single()
                    .is_some_and(|at| at.hour() == hour)
            })
            && match self.purpose {
                "*" => row.purpose != "terminal",
                "retry" => row.retry,
                "followup" => row.followup,
                key => purpose(&row.purpose) == key,
            }
    }
}
#[derive(Default)]
struct Ledger {
    page: usize,
    rows: Vec<Entry>,
    providers: BTreeSet<String>,
    models: BTreeSet<String>,
    roles: BTreeSet<String>,
    limits: Vec<limits::Limit>,
    status: String,
    omitted: usize,
}
impl Ledger {
    fn push(&mut self, q: &Query, row: Entry) {
        self.providers.insert(row.provider.clone());
        self.models.insert(row.model.clone());
        self.roles.insert(row.role.clone());
        if q.accepts(&row) {
            self.rows.push(row)
        }
    }
    fn legacy(&mut self, q: &Query, v: &Value) {
        let Some(e) = Entry::migrated(v) else { return };
        let mut take = |a: Option<u64>, items: &Value| {
            if let (Some(at), Some(values)) = (a, items.as_array()) {
                self.limits.extend(
                    values
                        .iter()
                        .take(8)
                        .filter_map(|v| limits::Limit::parse(&e.provider, at / 1000, v)),
                );
            }
        };
        take(
            v["observed"]
                .as_u64()
                .or_else(|| v["endedAt"].as_u64())
                .or_else(|| v["at"].as_u64()),
            &v["limits"],
        );
        if let Some(h) = v["limitHistory"].as_array() {
            for item in h.iter().take(32) {
                take(item["at"].as_u64(), &item["limits"])
            }
        }
        self.push(q, e);
    }
    fn load(core: &Core, q: &Query) -> Result<Self> {
        let (limits, status) = limits::snapshot()?;
        let mut ledger = Self {
            limits,
            status,
            ..Self::default()
        };
        for p in ["codex", "claude", "ollama"] {
            ledger.providers.insert(p.into());
        }
        let project = if matches!(q.scope, "project" | "run") {
            Some(
                core.runs
                    .get(q.run)
                    .ok_or("실행을 먼저 연 뒤 범위를 선택하세요.")?
                    .workspace()
                    .root(),
            )
        } else {
            None
        };
        for (id, r) in &core.runs {
            if q.scope == "legacy"
                || q.scope == "run" && q.run != id
                || q.scope == "project" && Some(r.workspace().root()) != project
            {
                continue;
            }
            let mut residual: BTreeMap<(String, String), (u64, u64)> = BTreeMap::new();
            for (p, m, i, o) in r.usage() {
                let sums = residual
                    .entry((catalog::provider(&p).into(), catalog::model(&m).into()))
                    .or_default();
                sums.0 = sums.0.saturating_add(i);
                sums.1 = sums.1.saturating_add(o);
            }
            for (idx, sample) in r.samples().iter().enumerate().chain(
                r.cli_attempts()
                    .iter()
                    .enumerate()
                    .filter(|_| q.purpose == "terminal")
                    .map(|(i, s)| (1_000_000 + i, s)),
            ) {
                let provider = catalog::provider(&sample.provider).to_owned();
                let model = catalog::model(&sample.model).to_owned();
                if let Some(sums) = residual.get_mut(&(provider.clone(), model.clone())) {
                    sums.0 = sums.0.saturating_sub(sample.input.unwrap_or_default());
                    sums.1 = sums.1.saturating_sub(sample.output.unwrap_or_default());
                }
                let counts = sample.input.zip(sample.output).filter(|v| *v != (0, 0));
                let (input, output) = counts.unzip();
                ledger.push(
                    q,
                    Entry {
                        run: (q.tab == "timeline").then(|| id.to_string()),
                        sequence: idx + 1,
                        node: sample
                            .history
                            .as_ref()
                            .filter(|_| q.tab == "timeline")
                            .map(|c| c.node.clone()),
                        provider,
                        model,
                        role: role(&sample.role).into(),
                        purpose: purpose(&sample.purpose).into(),
                        retry: sample.retried,
                        followup: sample.continuation,
                        at: sample.at,
                        duration: Some(sample.duration),
                        input,
                        output,
                        failed: !sample.ok,
                        estimate: sample.estimate_nano.map(|n| n as f64 / 1e9),
                        ..Entry::default()
                    },
                );
            }
            // v1.1/1.2 runs have only per-node cumulative counters. Never count
            // those as a known number of calls or count new attempts twice.
            for ((provider, model), (i, o)) in residual {
                if (i, o) != (0, 0) {
                    ledger.push(
                        q,
                        Entry {
                            provider,
                            model,
                            role: "기타".into(),
                            at: r.created(),
                            input: Some(i),
                            output: Some(o),
                            aggregate: true,
                            ..Entry::default()
                        },
                    )
                }
            }
        }
        if matches!(q.scope, "all" | "legacy") && core.profile.valid() {
            for (_, raw) in core.profile.records("measured-usage-v1")? {
                if let Ok(events) = serde_json::from_str::<Vec<Value>>(&raw) {
                    for event in events {
                        ledger.legacy(q, &event)
                    }
                } else {
                    ledger.omitted += 1
                }
            }
        }
        ledger.rows.sort_by_key(|r| r.at);
        ledger.limits.sort_by_key(|r| r.at);
        Ok(ledger)
    }
}
pub(crate) fn command(core: &Core, args: &[&str]) -> Result<String> {
    if let ["snapshot", id, no] = args {
        let index = no
            .parse::<usize>()
            .ok()
            .and_then(|n| n.checked_sub(1))
            .ok_or(INVALID)?;
        let run = core.runs.get(*id).ok_or(INVALID)?;
        let sample = if index >= 1_000_000 {
            run.cli_attempts().get(index - 1_000_000)
        } else {
            run.samples().get(index)
        }
        .ok_or(INVALID)?;
        let snapshot = sample
            .history
            .as_ref()
            .ok_or("이전 기록에는 실행 당시의 상태가 없습니다.")?;
        let result = if snapshot.cancelled {
            "취소"
        } else if sample.ok {
            "응답 수신"
        } else {
            "실패 또는 미확정"
        };
        let states = snapshot
            .states
            .iter()
            .enumerate()
            .map(|(i, s)| format!("{}. {s}", i + 1))
            .collect::<Vec<_>>()
            .join("\n");
        return Ok(format!(
            "{} · {} · {} · {}\n노드 {}   /   시도 {}\n{} · {}ms\n\n호출 종료 직전 노드 상태 (실행 순서)\n{states}\n\n원본 코드와 터미널은 복원하지 않습니다.{}",
            sample.provider,
            sample.model,
            sample.role,
            purpose(&sample.purpose),
            snapshot.node,
            snapshot.attempt,
            result,
            sample.duration,
            if sample.purpose == "terminal" {
                run.cli_history(&snapshot.node, &snapshot.attempt)
            } else {
                String::new()
            }
        ));
    }
    if args == ["participants"] {
        let cli = core
            .runs
            .values()
            .flat_map(|r| r.terminal_pids())
            .chain(core.consoles.pids())
            .take(256)
            .collect::<Vec<_>>();
        return Ok(serde_json::json!([std::process::id(), cli, core.active()]).to_string());
    }
    if let ["budget", fields @ ..] = args {
        return crate::budget::command(core, fields);
    }
    if let ["routes", folder, role] = args {
        return routes::summary(core, folder, role);
    }
    if let ["sync", provider] = args {
        return limits::start(core, provider);
    }
    let (&mode, params) = args.split_first().ok_or(INVALID)?;
    if !matches!(mode, "view" | "dashboard" | "desk") {
        return Err(INVALID.into());
    }
    let now = epoch();
    let (params, requested, hour) = if mode == "desk" && params.len() == 13 {
        let key = params[11];
        if !matches!(key, "*" | "retry" | "followup" | "unknown") && purpose(key) == "unknown" {
            return Err(INVALID.into());
        }
        (
            &params[..11],
            key,
            if params[12].is_empty() {
                None
            } else {
                Some(
                    params[12]
                        .parse::<u32>()
                        .ok()
                        .filter(|v| *v < 24)
                        .ok_or(INVALID)?,
                )
            },
        )
    } else {
        (params, "*", None)
    };
    let (params, page) = if mode == "desk" && params.len() == 11 {
        (
            &params[..10],
            params[10].parse::<usize>().map_err(|_| INVALID)?,
        )
    } else {
        (params, 0)
    };
    let mut q = Query::parse(params, now)?;
    q.purpose = requested;
    q.hour = hour;
    let mut ledger = Ledger::load(core, &q)?;
    ledger.page = page.min(
        ledger
            .rows
            .iter()
            .filter(|r| !r.aggregate)
            .count()
            .saturating_sub(1)
            / 250,
    );
    let (chart, report) = chart::render(&q, &ledger, now, mode == "desk");
    if mode == "dashboard" {
        return Ok(report);
    }
    let names = |items: &BTreeSet<String>| {
        items
            .iter()
            .take(400)
            .cloned()
            .collect::<Vec<_>>()
            .join("\t")
    };
    Ok(format!(
        "{chart}\n{}\n{}\n{}\n{report}",
        names(&ledger.providers),
        names(&ledger.models),
        names(&ledger.roles)
    ))
}
