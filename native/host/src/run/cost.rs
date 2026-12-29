//! Per-run canvas ledger. The optional project API ceiling is independent.
//! A reservation is part of the same durable record as the call counter.
use super::*;
use dd_client::cost::{CHANGED, EXHAUSTED, cost, decimal, forecast, rows};
use serde_json::Value;
use sha2::{Digest, Sha256};

const UNKNOWN: &str = "COST_USAGE_UNKNOWN";
const MISMATCH: &str = "COST_MODEL_MISMATCH";

#[derive(Serialize, Deserialize, Default)]
pub(super) struct Ledger {
    policy: String,
    entries: Vec<Entry>,
}
#[derive(Serialize, Deserialize)]
struct Entry {
    id: String,
    #[serde(default)]
    at: u64,
    consult: bool,
    attempt: String,
    reserved: u64,
    usage: Usage,
}
#[derive(Serialize, Deserialize, PartialEq)]
enum Usage {
    Reserved,
    Unknown,
    Mismatch,
    Reported(u64, u64),
    /// Confirmed on the PC after a missing or mismatched provider response.
    Manual {
        nano: u64,
        at: u64,
        mismatch: bool,
    },
}
struct Totals {
    cap: u64,
    reserved: u64,
    spent: u64,
    hold: Option<&'static str>,
}
impl Totals {
    fn notice(&self) -> String {
        format!(
            "실행 한도 ${} · 정산 ${} · 예약 ${}{}",
            decimal(self.cap, 9),
            decimal(self.spent, 9),
            decimal(self.reserved, 9),
            match self.hold {
                Some(EXHAUSTED) => " · 한도 도달",
                Some(MISMATCH) => " · 모델 불일치로 중지",
                Some(_) => " · 사용량 미확정으로 중지",
                None => "",
            }
        )
    }
}
fn policy(plan: &Value) -> String {
    let mut p = plan.clone();
    if let Some(rates) = p["rates"].as_array_mut() {
        rates.sort_by(|a, b| a["id"].as_str().cmp(&b["id"].as_str()));
    }
    format!("{:x}", Sha256::digest(p.to_string()))
}
fn known(input: u64, output: u64) -> bool {
    input <= 10_000_000 && output <= 10_000_000
}
impl Record {
    fn totals(&self) -> Result<Totals> {
        let plan = &self.flow.cost_plan;
        let rates = rows(plan)?;
        let mut totals = Totals {
            cap: plan["limit"].as_u64().ok_or(CHANGED)?,
            reserved: 0,
            spent: 0,
            hold: None,
        };
        let Some(ledger) = self.ledger.as_ref() else {
            if self.calls != 0 {
                return Err(CHANGED.into());
            }
            return Ok(totals);
        };
        if ledger.entries.len() != self.calls
            || self.calls > self.flow.max_calls
            || ledger.policy != policy(plan)
        {
            return Err(CHANGED.into());
        }
        for e in &ledger.entries {
            let r = rates.iter().find(|r| r["id"] == e.id).ok_or(CHANGED)?;
            if e.reserved != forecast(r)? || e.attempt.is_empty() {
                return Err(CHANGED.into());
            }
            if let Usage::Reported(input, output) = e.usage {
                if !known(input, output) {
                    return Err(CHANGED.into());
                }
                totals.spent = totals
                    .spent
                    .checked_add(cost(r, input, output)?)
                    .ok_or(CHANGED)?;
            } else if let Usage::Manual { nano, .. } = e.usage {
                if nano > 100_000_000_000_000 {
                    return Err(CHANGED.into());
                }
                totals.spent = totals.spent.checked_add(nano).ok_or(CHANGED)?;
            } else {
                totals.reserved = totals.reserved.checked_add(e.reserved).ok_or(CHANGED)?;
                match e.usage {
                    Usage::Unknown => totals.hold = Some(UNKNOWN),
                    Usage::Mismatch => totals.hold = Some(MISMATCH),
                    _ => {}
                }
            }
        }
        if totals.spent >= totals.cap && totals.hold.is_none() {
            totals.hold = Some(EXHAUSTED)
        }
        Ok(totals)
    }
    pub(super) fn recover_cost(&mut self) -> Result<bool> {
        if self.flow.cost_plan.is_null() {
            if self.ledger.is_some() {
                return Err(CHANGED.into());
            }
            return Ok(false);
        }
        self.totals()?;
        let mut dirty = false;
        if let Some(book) = &mut self.ledger {
            for e in &mut book.entries {
                if e.usage == Usage::Reserved {
                    e.usage = Usage::Unknown;
                    dirty = true
                }
            }
        }
        Ok(dirty)
    }
    pub(super) fn cost_status(&self) -> String {
        if self.flow.cost_plan.is_null() {
            return String::new();
        }
        self.totals()
            .map(|t| t.notice())
            .unwrap_or_else(|_| CHANGED.into())
    }
    pub(super) fn cost_history(&self) -> Result<String> {
        let totals = self.totals()?;
        let available = totals.cap.saturating_sub(totals.spent + totals.reserved);
        let mut lines = vec![
            totals.notice(),
            format!(
                "추가 예약 가능 ${} · 호출 {} / {}\n사용자가 정한 단가로 계산한 추정치입니다. 실제 청구액은 다를 수 있습니다.",
                decimal(available, 9),
                self.calls,
                self.flow.max_calls
            ),
        ];
        lines.push("\n역할별 예상액 · 100만 토큰당 단가".into());
        for r in rows(&self.flow.cost_plan)? {
            lines.push(format!(
                "{} · {} / {} · 1회 ${} · 입력 ${} / 출력 ${}",
                one(r["id"].as_str().unwrap_or_default()),
                r["provider"].as_str().unwrap_or_default(),
                one(r["model"].as_str().unwrap_or_default()),
                decimal(forecast(r)?, 9),
                decimal(r["inputRate"].as_u64().ok_or(CHANGED)?, 3),
                decimal(r["outputRate"].as_u64().ok_or(CHANGED)?, 3)
            ));
        }
        let Some(ledger) = &self.ledger else {
            lines.push("\n아직 예약한 호출이 없습니다.".into());
            return Ok(lines.join("\n"));
        };
        lines.push("\n호출 내역 · 최근 순".into());
        for (k, e) in ledger.entries.iter().enumerate().rev() {
            let time = chrono::DateTime::from_timestamp(e.at as i64, 0)
                .map(|dt| {
                    dt.with_timezone(&chrono::Local)
                        .format("%m/%d %H:%M:%S")
                        .to_string()
                })
                .unwrap_or_default();
            let label = match e.usage {
                Usage::Reserved => "예약 중".into(),
                Usage::Unknown => "사용량 미확정 · 예약 유지".into(),
                Usage::Mismatch => "모델 불일치 · 예약 유지".into(),
                Usage::Manual { nano, at, mismatch } => {
                    let why = if mismatch {
                        "모델 불일치"
                    } else {
                        "사용량 미확정"
                    };
                    let stamp = chrono::DateTime::from_timestamp(at as i64, 0)
                        .map(|dt| {
                            dt.with_timezone(&chrono::Local)
                                .format("%m/%d %H:%M:%S")
                                .to_string()
                        })
                        .unwrap_or_default();
                    format!("{why} → PC 직접 정산 ${} · {stamp}", decimal(nano, 9))
                }
                Usage::Reported(input, output) => {
                    let r = self.price(self.flow.idx(&e.id)?)?;
                    format!(
                        "입력 {input} / 출력 {output} · 정산 ${}",
                        decimal(cost(r, input, output)?, 9)
                    )
                }
            };
            lines.push(format!(
                "{} · {time} · {}{} · 예약 ${} · {label}",
                k + 1,
                e.id,
                if e.consult { " · 팀 질의" } else { "" },
                decimal(e.reserved, 9)
            ));
        }
        Ok(lines.join("\n"))
    }
    /// The returned cap applies to a direct API request. Local model output
    /// is a forecast only, as in the original canvas contract.
    pub(super) fn cost_quote(&self, i: usize) -> Result<(String, Option<u64>)> {
        if self.flow.cost_plan.is_null() {
            return Ok((String::new(), None));
        }
        let t = self.totals()?;
        if let Some(reason) = t.hold {
            return Err(reason.into());
        }
        let r = self.price(i)?;
        let amount = forecast(r)?;
        if t.spent + t.reserved + amount > t.cap {
            return Err(EXHAUSTED.into());
        }
        Ok((
            format!("{} · 이번 예약 ${}\n", t.notice(), decimal(amount, 9)),
            r["output"].as_u64(),
        ))
    }
    fn price(&self, i: usize) -> Result<&Value> {
        let n = &self.flow.nodes[i];
        rows(&self.flow.cost_plan)?
            .iter()
            .find(|r| {
                r["id"] == n.id
                    && r["provider"] == n.field("provider")
                    && r["model"] == n.field("model")
            })
            .ok_or(CHANGED.into())
    }
    pub(super) fn charge_call(&mut self, i: usize, attempt: &str, consult: bool) -> Result<()> {
        if self.calls >= self.flow.max_calls {
            return Err("MAX_CALLS".into());
        }
        if !self.flow.cost_plan.is_null() {
            self.cost_quote(i)?;
            let entry = Entry {
                at: epoch(),
                id: self.flow.nodes[i].id.clone(),
                consult,
                attempt: attempt.into(),
                reserved: forecast(self.price(i)?)?,
                usage: Usage::Reserved,
            };
            self.ledger
                .get_or_insert_with(|| Ledger {
                    policy: policy(&self.flow.cost_plan),
                    entries: vec![],
                })
                .entries
                .push(entry);
        }
        self.calls += 1;
        Ok(())
    }
    pub(super) fn settle_cost(
        &mut self,
        i: usize,
        consult: bool,
        counts: Option<(u64, u64)>,
        error: Option<&str>,
    ) -> Result<Option<u64>> {
        if self.flow.cost_plan.is_null() {
            return Ok(None);
        }
        let r = self.price(i)?;
        let mut actual = None;
        let usage = match counts {
            Some((input, output)) if known(input, output) => {
                actual = Some(cost(r, input, output)?);
                Usage::Reported(input, output)
            }
            _ if matches!(error, Some("LOCAL_MODEL_CHANGED" | "DIRECT_MODEL_MISMATCH")) => {
                Usage::Mismatch
            }
            _ => Usage::Unknown,
        };
        let entry = self
            .ledger
            .as_mut()
            .ok_or(CHANGED)?
            .entries
            .iter_mut()
            .find(|e| {
                e.id == self.flow.nodes[i].id && e.consult == consult && e.usage == Usage::Reserved
            })
            .ok_or(CHANGED)?;
        entry.usage = usage;
        Ok(actual)
    }
}

impl Run {
    /// Select by a digest of the displayed ledger rather than a mutable row number.
    /// This command is available only through the authenticated desktop RPC.
    fn holds(&self) -> Result<Vec<(usize, String, String)>> {
        self.record.totals()?;
        let Some(book) = self.record.ledger.as_ref() else {
            return Ok(vec![]);
        };
        let mut hash = Sha256::new();
        hash.update(self.dir.as_os_str().as_encoded_bytes());
        hash.update(serde_json::to_vec(book).map_err(|_| CHANGED)?);
        let mut pending = Vec::new();
        for (i, e) in book.entries.iter().enumerate() {
            let reason = match e.usage {
                Usage::Unknown => "사용량 미확정",
                Usage::Mismatch => "모델 불일치",
                _ => continue,
            };
            let mut key = hash.clone();
            key.update((i as u64).to_le_bytes());
            let model = self.record.price(self.record.flow.idx(&e.id)?)?;
            let caption = format!(
                "{} · {} · {}{} · ${} · {reason}",
                i + 1,
                one(&e.id),
                one(model["model"].as_str().ok_or(CHANGED)?),
                if e.consult { " · 팀 질의" } else { "" },
                decimal(e.reserved, 9)
            );
            pending.push((i, format!("{:x}", key.finalize()), caption));
        }
        Ok(pending)
    }
    pub(super) fn pending_costs(&self) -> Result<String> {
        Ok(self
            .holds()?
            .into_iter()
            .map(|(_, key, caption)| format!("{key}\t{caption}"))
            .collect::<Vec<_>>()
            .join("\n"))
    }
    pub(super) fn reconcile_cost(&mut self, key: &str, amount: &str) -> Result<String> {
        if self.count() != 0 || self.auto_step.is_some() || !self.reservations.is_empty() {
            return Err("JOB_PENDING".into());
        }
        let nano = dd_client::cost::scaled(amount, 9)?;
        if nano > 100_000_000_000_000 {
            return Err("INVALID_COST".into());
        }
        let (i, _, _) = self
            .holds()?
            .into_iter()
            .find(|(_, k, _)| k == key)
            .ok_or("STALE_COST_REVIEW")?;
        let book = self.record.ledger.as_mut().ok_or(CHANGED)?;
        let mismatch = book.entries[i].usage == Usage::Mismatch;
        let old = std::mem::replace(
            &mut book.entries[i].usage,
            Usage::Manual {
                nano,
                at: epoch(),
                mismatch,
            },
        );
        if let Err(e) = self.record.totals().and_then(|_| self.save()) {
            if let Some(ledger) = &mut self.record.ledger {
                ledger.entries[i].usage = old;
            }
            return Err(e);
        }
        self.quotes.clear();
        Ok(self.record.cost_status())
    }
}
