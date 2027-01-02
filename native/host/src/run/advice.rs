//! One PC-only text consultation per reviewed, attempt-bound disclosure.
//! The result is inert and ephemeral. Only an explicit Answer advances a
//! Human node. Never copy files, terminal text, memory or other replies.
use super::*;
use crate::{budget, direct, flow::Node};
use serde_json::json;
mod native;
const DENIED: &str = "ADVISOR_PC_REQUIRED";
const STALE: &str = "STALE_ADVICE";
const LIMIT: &str = "ADVISOR_LIMIT";
const INPUT: &str = "ADVISOR_TEXT_ONLY";
const PAID: [&str; 4] = ["openai-api", "anthropic-api", "gemini-api", "xai-api"];

#[derive(Default)]
pub(super) struct State {
    pending: Option<Ticket>,
    work: Option<Work>,
    answer: Option<(usize, String, String)>,
}
struct Ticket {
    token: String,
    issued: Instant,
    index: usize,
    attempt: String,
    revision: u64,
    choice: String,
    input: String,
    plan: Plan,
}
struct Work {
    index: usize,
    rate: usize,
    target: Node,
    attempt: String,
    worker: Job,
    start: Instant,
    cancelled: bool,
}
struct Plan {
    target: Node,
    rate: usize,
    budget: Option<budget::Plan>,
    disclosure: String,
    source: Source,
}
enum Source {
    Paid(direct::Advice),
    Native(native::Profile),
}
impl Source {
    fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Paid(a), Self::Paid(b)) => a.same(b),
            (Self::Native(a), Self::Native(b)) => a == b,
            _ => false,
        }
    }
}
impl State {
    pub(super) fn busy(&self) -> bool {
        self.work.is_some()
    }
    pub(super) fn stop(&mut self) {
        self.pending = None;
        if let Some(w) = &mut self.work {
            w.cancelled = true;
            w.worker.stop();
        }
    }
}
fn valid(s: &str) -> bool {
    let t = s.to_lowercase();
    !s.trim().is_empty()
        && s.len() <= 4096
        && !dd_pty::looks_secret(s)
        && !s
            .chars()
            .any(|c| c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}'))
        && !s.contains(['@', '\\'])
        && !s.contains(":/")
        && ![
            "/home/",
            "/root/",
            "/users/",
            "secret",
            "access_token",
            "api-key",
            "api_key",
            "apikey",
            "password",
            "authorization",
            "cookie",
            "token=",
            "token:",
        ]
        .iter()
        .any(|p| t.contains(p))
}
impl Run {
    fn advice_waiting(&self, i: usize) -> Result<&str> {
        let r = &self.record;
        let n = &r.flow.nodes[i];
        let s = &r.steps[i];
        if !self.can_control_team()
            || self.team_paused()
            || r.flow.local_only
            || r.flow.pc_output_or_tools()
            || n.kind != "Human"
            || n.config["duringRun"] != true
            || s.state != "question"
            || !s.answer.is_empty()
            || s.asked_at == 0
            || epoch() >= s.asked_at.saturating_add(900)
        {
            return Err(DENIED.into());
        }
        match n.field("advisor") {
            a @ ("panel" | "gemini" | "antigravity") => Ok(a),
            _ => Err("ADVISOR_OFF".into()),
        }
    }
    fn options(&self, i: usize) -> Result<Vec<String>> {
        let mut result = vec![];
        match self.advice_waiting(i)? {
            "panel" => {
                for provider in PAID {
                    if let Ok(models) = direct::models(provider) {
                        for model in models {
                            result.push(format!("{provider}/{model}"))
                        }
                    }
                }
                if result.is_empty() {
                    return Err("DIRECT_API_DISABLED · AC_DIRECT_API, DAYDREAM_CANVAS_API, dedicated API key + model required".into());
                }
            }
            provider => {
                let profile = native::Profile::resolve(provider)?;
                result.push(format!("{provider}/{}", profile.model()));
            }
        }
        Ok(result)
    }
    pub(super) fn advice_options(&self, i: usize) -> Result<String> {
        let opts = self.options(i)?;
        Ok(format!(
            "{}\n{}",
            opts.join("\t"),
            self.record.steps[i].question
        ))
    }
    fn advice_plan(&self, i: usize, choice: &str, text: &str) -> Result<Plan> {
        let rec = &self.record;
        if !self.options(i)?.iter().any(|v| v == choice) || !valid(text) {
            return Err(INPUT.into());
        }
        self.guard_external_text(text)?;
        let pending = rec
            .flow
            .nodes
            .iter()
            .zip(&rec.steps)
            .filter(|(n, s)| {
                n.kind == "Agent"
                    && n.config["required"] != false
                    && matches!(s.state.as_str(), "ready" | "queued" | "failed" | "question")
            })
            .count();
        if rec.advice_calls >= 4
            || rec.calls.saturating_add(pending) >= rec.flow.max_calls
            || self.count() >= rec.flow.max_parallel
            || self
                .active
                .values()
                .any(|a| !matches!(a.kind, Activity::Pty(_)))
        {
            return Err(LIMIT.into());
        }
        let (provider, model) = choice.split_once('/').ok_or(INPUT)?;
        let rate = if rec.flow.cost_plan.is_null() {
            i
        } else {
            rec.flow
                .nodes
                .iter()
                .position(|n| {
                    n.kind == "Agent"
                        && n.field("provider") == provider
                        && n.field("model") == model
                })
                .ok_or("DIRECT_PRICE_REQUIRED")?
        };
        let (run_notice, cap) = rec.cost_quote(rate)?;
        let mut target = rec.flow.nodes[i].clone();
        target.kind = "Agent".into();
        target.config = json!({"role":"consult","provider":provider,"model":model});
        let prefix = format!(
            "{choice} · {}/4 · PC only · one text request · 90 s\n{run_notice}",
            rec.advice_calls + 1
        );
        if direct::supported(provider) {
            let api = direct::Advice::prepare(provider, model, text, cap)?;
            let exact = api.preview();
            let (notice, budget) = budget::quote(self, &target, exact.len(), cap)?;
            Ok(Plan {
                target,
                rate,
                budget,
                disclosure: format!(
                    "{prefix}API 별도 과금 · 출력 상한 {} tokens · 가격 미설정 시 청구액 미확정\n{notice}\n\n{exact}",
                    cap.unwrap_or(direct::MAX_OUTPUT)
                ),
                source: Source::Paid(api),
            })
        } else {
            // These clients cannot enforce a token cap. Do not bypass a
            // strict run cost plan or guess token counts.
            if cap.is_some() {
                return Err("ADVISOR_TOKEN_LIMIT_UNSUPPORTED".into());
            }
            let profile = native::Profile::resolve(provider)?;
            let disclosure = format!(
                "{prefix}{} · 공식 CLI 계정 한도 차감 또는 추가 요금 발생 가능\n{}\n\n{text}",
                profile.notice(),
                native::SYSTEM
            );
            Ok(Plan {
                target,
                rate,
                budget: None,
                disclosure,
                source: Source::Native(profile),
            })
        }
    }
    pub(super) fn advice_preview(&mut self, i: usize, choice: &str, text: &str) -> Result<String> {
        self.advisor.pending = None;
        let plan = self.advice_plan(i, choice, text)?;
        let token = nonce()?;
        let preview = format!("{token}\n{}", plan.disclosure);
        self.advisor.pending = Some(Ticket {
            token,
            issued: Instant::now(),
            index: i,
            attempt: self.record.steps[i].attempt.clone(),
            revision: self.record.team.revision,
            choice: choice.into(),
            input: text.into(),
            plan,
        });
        Ok(preview)
    }
    pub(super) fn advice_send(&mut self, i: usize, token: &str) -> Result<String> {
        let t = self.advisor.pending.take().ok_or(STALE)?;
        if token != t.token
            || i != t.index
            || t.attempt != self.record.steps[i].attempt
            || t.revision != self.record.team.revision
            || t.issued.elapsed().as_secs() >= 90
        {
            return Err(STALE.into());
        }
        let plan = self.advice_plan(i, &t.choice, &t.input)?;
        if plan.disclosure != t.plan.disclosure || !plan.source.same(&t.plan.source) {
            return Err(STALE.into());
        }
        let id = nonce()?;
        let hold = plan.budget.map(|b| b.reserve(&id)).transpose()?;
        let r = &mut self.record;
        r.charge_call(plan.rate, &id, true)?;
        r.advice_calls += 1;
        r.team.log(
            "advice",
            "PC",
            &plan.target.id,
            &format!("{} · 요청 기록 · 결과 미확인", t.choice),
            &t.attempt,
        );
        self.save()?;
        if let Some(value) = hold {
            self.reservations.insert(i, value);
        }
        self.advisor.answer = None;
        let worker = Job::spawn(move |stop| match plan.source {
            Source::Paid(api) => api.send(stop),
            Source::Native(profile) => profile.execute(&t.input, stop),
        });
        self.advisor.work = Some(Work {
            index: i,
            rate: plan.rate,
            target: plan.target,
            attempt: t.attempt,
            worker,
            start: Instant::now(),
            cancelled: false,
        });
        Ok("ADVICE_PENDING".into())
    }
    pub(super) fn poll_advice(&mut self) -> Result<()> {
        let Some(w) = self.advisor.work.as_ref() else {
            return Ok(());
        };
        if self.advice_waiting(w.index).is_err()
            || self.record.steps[w.index].attempt != w.attempt
            || w.start.elapsed().as_secs() >= self.record.flow.timeout_sec.min(120)
            || self.policy_guard().is_err()
        {
            self.advisor.stop();
        }
        let Some(result) = self.advisor.work.as_ref().and_then(|w| w.worker.poll()) else {
            return Ok(());
        };
        let w = self.advisor.work.take().ok_or(STALE)?;
        let counts = result
            .as_ref()
            .ok()
            .and_then(|(_, a, b)| (*a != 0 || *b != 0).then_some((*a, *b)));
        let r = &mut self.record;
        let mut sample =
            crate::usage::Sample::new(&w.target, counts, w.start.elapsed().as_millis() as u64);
        sample.estimate_nano = r.settle_cost(
            w.rate,
            true,
            counts,
            result.as_ref().err().map(String::as_str),
        )?;
        if let (Some(res), Some(counters)) = (self.reservations.remove(&w.index), counts) {
            sample.estimate_nano = res.settle(counters).ok().or(sample.estimate_nano)
        }
        sample.purpose = "consult".into();
        sample.remember(
            &w.target.id,
            &w.attempt,
            r.steps.iter().map(|s| s.state.as_str()),
            w.cancelled,
        );
        r.usage.push(sample);
        let answer = match result {
            _ if w.cancelled => "ADVICE_CANCELLED".into(),
            Ok((s, _, _)) => {
                let text = s.replace(['\t', '\n', '\r'], " ");
                if valid(&text) {
                    format!(
                        "{} · 참고 의견 · 자동 적용 안 함\n{text}",
                        w.target.field("provider")
                    )
                } else {
                    "ADVICE_RESULT_BLOCKED".into()
                }
            }
            Err(reason) => format!("ADVICE_FAILED · {reason}"),
        };
        r.team.log(
            "advice-result",
            w.target.field("provider"),
            &w.target.id,
            answer.lines().next().unwrap_or(STALE),
            &w.attempt,
        );
        self.advisor.answer = Some((w.index, w.attempt, answer));
        self.save()
    }
    pub(super) fn advice_result(&self, args: &[&str]) -> Result<String> {
        let [node, attempt] = args else {
            return Err(STALE.into());
        };
        let i = self.record.flow.idx(node)?;
        if *attempt != self.record.steps[i].attempt {
            return Err(STALE.into());
        }
        if self.advisor.work.as_ref().is_some_and(|w| w.index == i) {
            return Ok("ADVICE_PENDING".into());
        }
        self.advisor
            .answer
            .as_ref()
            .filter(|(j, a, _)| *j == i && a == attempt)
            .map(|(_, _, s)| s.clone())
            .ok_or("NO_ADVICE_RESULT".into())
    }
}
#[test]
fn excludes_secrets_user_paths_and_controls() {
    assert!(valid("Compare two ways to implement this function."));
    for item in [
        "C:\\personal",
        "/Users/person/file",
        "person@example.com",
        "password: xyz",
        "yes\nno",
    ] {
        assert!(!valid(item));
    }
}
