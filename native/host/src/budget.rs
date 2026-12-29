//! A project's direct API ledger is owned by the single PC dispatcher.
//! Workers never touch the journal. Costs use integer nano-USD.
use crate::{Core, Result, direct, epoch, flow::Node, read_json, run::Run, save};
use serde::{Deserialize, Serialize};
use std::{
    collections::BTreeMap,
    path::{Path, PathBuf},
};

#[cfg(test)]
mod tests;

const BAD: &str = "프로젝트 예산 기록을 확인할 수 없습니다.";
const STALE: &str = "예산 또는 사용액이 변경됐습니다. 새로고침 후 다시 확인하세요.";
const LIMIT: &str = "프로젝트의 남은 API 예산보다 예약 금액이 큽니다.";
const MISSING: &str = "프로젝트 예산에서 이 API 모델의 입출력 단가를 먼저 지정하세요.";
const INVALID: &str =
    "한도는 $0~100000, 단가는 100만 토큰당 $0.001~1000입니다. 금액 형식을 확인하세요.";
const HOLD: &str = "미확정 비용이 있습니다. 프로젝트 예산에서 실제 청구 내역을 확인해 정산하세요.";
const MAX: u64 = 100_000_000_000_000;

#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rate {
    provider: String,
    model: String,
    input: u64,
    output: u64,
}
impl Rate {
    fn matches(&self, n: &Node) -> bool {
        self.provider == n.field("provider") && self.model == n.field("model")
    }
    fn valid(&self) -> bool {
        direct::supported(&self.provider)
            && !self.model.is_empty()
            && self.model.len() <= 96
            && self
                .model
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
            && (1..=1_000_000).contains(&self.input)
            && (1..=1_000_000).contains(&self.output)
    }
    fn cost(&self, input: u64, output: u64) -> Result<u64> {
        input
            .checked_mul(self.input)
            .and_then(|i| i.checked_add(output.checked_mul(self.output)?))
            .filter(|v| *v > 0)
            .ok_or_else(|| BAD.into())
    }
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Hold {
    rate: Rate,
    amount: u64,
    at: u64,
}
#[derive(Default, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Book {
    revision: u64,
    limit: u64,
    spent: u64,
    rates: Vec<Rate>,
    holds: BTreeMap<String, Hold>,
}
fn amount(raw: &str, digits: u32, max: u64) -> Result<u64> {
    let (whole, frac) = raw.trim().split_once('.').unwrap_or((raw.trim(), ""));
    if whole.is_empty()
        || frac.len() > digits as usize
        || !whole
            .bytes()
            .chain(frac.bytes())
            .all(|c| c.is_ascii_digit())
    {
        return Err(INVALID.into());
    }
    let fraction = if frac.is_empty() {
        0
    } else {
        frac.parse::<u64>().map_err(|_| INVALID)?
    } * 10u64.pow(digits - frac.len() as u32);
    whole
        .parse::<u64>()
        .ok()
        .and_then(|v| v.checked_mul(10u64.pow(digits)))
        .and_then(|v| v.checked_add(fraction))
        .filter(|v| *v <= max)
        .ok_or_else(|| INVALID.into())
}
fn money(n: u64) -> String {
    format!("{}.{:09}", n / 1_000_000_000, n % 1_000_000_000)
}
fn rate(n: u64) -> String {
    format!("{}.{:03}", n / 1000, n % 1000)
}
fn path(r: &Run) -> Result<PathBuf> {
    let key = dd_owner::ntfs::digest(r.workspace().root_id().as_bytes()).map_err(|_| BAD)?;
    Ok(r.folder()
        .parent()
        .ok_or(BAD)?
        .join(format!("api-budget-{key}.json")))
}
impl Book {
    fn load(path: &Path) -> Result<Self> {
        match std::fs::symlink_metadata(path) {
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Ok(m) if m.is_file() && m.len() <= 1024 * 1024 => (),
            _ => return Err(BAD.into()),
        }
        let b: Self = read_json(path).map_err(|_| BAD)?;
        if b.limit > MAX
            || b.revision == 0
            || b.rates.is_empty()
            || b.rates.len() > 256
            || b.rates.iter().any(|r| !r.valid())
            || b.holds.len() > 16
            || b.holds.values().any(|h| h.amount == 0 || !h.rate.valid())
        {
            return Err(BAD.into());
        }
        Ok(b)
    }
    fn persist(&mut self, path: &Path) -> Result<()> {
        self.revision = self.revision.checked_add(1).ok_or(BAD)?;
        save(path, self)
    }
    fn held(&self) -> Result<u64> {
        self.holds.values().try_fold(0u64, |n, h| {
            n.checked_add(h.amount).ok_or_else(|| BAD.into())
        })
    }
    fn available(&self) -> Result<u64> {
        Ok(self
            .limit
            .saturating_sub(self.spent)
            .saturating_sub(self.held()?))
    }
    fn summary(&self) -> Result<String> {
        if self.revision == 0 {
            return Ok("프로젝트 예산 꺼짐 · 저장 이후의 직접 API 호출부터 집계합니다.".into());
        }
        Ok(format!(
            "한도 $ {} · 누적 추정 $ {}\n예약 $ {} · 남은 예산 $ {} · 변경 번호 {}",
            money(self.limit),
            money(self.spent),
            money(self.held()?),
            money(self.available()?),
            self.revision
        ))
    }
    fn close(&mut self, id: &str, actual: u64) -> Result<()> {
        let spent = self.spent.checked_add(actual).ok_or(BAD)?;
        self.holds.remove(id).ok_or(STALE)?;
        self.spent = spent;
        Ok(())
    }
}
pub(crate) struct Plan {
    path: PathBuf,
    revision: u64,
    rate: Rate,
    amount: u64,
}
pub(crate) struct Reservation {
    path: PathBuf,
    id: String,
}
impl Plan {
    pub fn reserve(self, id: &str) -> Result<Reservation> {
        let mut b = Book::load(&self.path)?;
        if self.revision != b.revision || !b.rates.contains(&self.rate) || b.holds.contains_key(id)
        {
            return Err(STALE.into());
        }
        if self.amount > b.available()? || b.holds.len() >= 16 {
            return Err(LIMIT.into());
        }
        b.holds.insert(
            id.into(),
            Hold {
                rate: self.rate,
                amount: self.amount,
                at: epoch(),
            },
        );
        b.persist(&self.path)?;
        Ok(Reservation {
            path: self.path,
            id: id.into(),
        })
    }
}
impl Reservation {
    pub fn settle(self, (input, output): (u64, u64)) -> Result<u64> {
        let mut b = Book::load(&self.path)?;
        let actual = b.holds.get(&self.id).ok_or(BAD)?.rate.cost(input, output)?;
        b.close(&self.id, actual)?;
        b.persist(&self.path)?;
        Ok(actual)
    }
}
pub(crate) fn quote(
    r: &Run,
    node: &Node,
    bytes: usize,
    cap: Option<u64>,
) -> Result<(String, Option<Plan>)> {
    price_capped(path(r)?, node, bytes, cap.unwrap_or(direct::MAX_OUTPUT))
}
#[cfg(test)]
fn price(path: PathBuf, node: &Node, bytes: usize) -> Result<(String, Option<Plan>)> {
    price_capped(path, node, bytes, direct::MAX_OUTPUT)
}
fn price_capped(
    path: PathBuf,
    node: &Node,
    bytes: usize,
    output: u64,
) -> Result<(String, Option<Plan>)> {
    let b = Book::load(&path)?;
    let summary = b.summary()?;
    if b.revision == 0 {
        return Ok((summary, None));
    }
    let rate = b
        .rates
        .iter()
        .find(|r| r.matches(node))
        .ok_or(MISSING)?
        .clone();
    // Use request bytes plus framing headroom and the provider output cap.
    // Actual billed tokens can differ, so settle using reported counts.
    let input = (bytes as u64).checked_add(1024).ok_or(BAD)?;
    let amount = rate.cost(input, output)?;
    if amount > b.available()? {
        return Err(LIMIT.into());
    }
    let notice = format!(
        "{summary}\n이번 예약 $ {} · 입력 추정 {input} · 출력 상한 {output} 토큰\n사용자 단가 기준 추정치입니다. 실제 청구액은 다를 수 있습니다.",
        money(amount)
    );
    Ok((
        notice,
        Some(Plan {
            path,
            revision: b.revision,
            rate,
            amount,
        }),
    ))
}
fn active(core: &Core, id: &str) -> bool {
    core.runs
        .values()
        .any(|run| run.reservations.values().any(|v| v.id == id))
}
pub(crate) fn allow(core: &Core, run: &Run) -> Result<()> {
    if Book::load(&path(run)?)?
        .holds
        .keys()
        .any(|k| !active(core, k))
    {
        return Err(HOLD.into());
    }
    Ok(())
}
pub(crate) fn command(core: &Core, args: &[&str]) -> Result<String> {
    let [op, run, node, more @ ..] = args else {
        return Err(INVALID.into());
    };
    let run = core.runs.get(*run).ok_or("RUN_NOT_FOUND")?;
    let node = &run.flow().nodes[run.flow().idx(node)?];
    if !direct::supported(node.field("provider")) || node.kind != "Agent" || !run.bot().is_empty() {
        return Err("PAID_BLOCKED".into());
    }
    let path = path(run)?;
    let mut b = Book::load(&path)?;
    let rev = b.revision.to_string();
    match (*op, more) {
        ("get", []) => {
            let (input, output) = b
                .rates
                .iter()
                .find(|r| r.matches(node))
                .map(|r| (rate(r.input), rate(r.output)))
                .unwrap_or_default();
            let cap = if b.revision == 0 {
                String::new()
            } else {
                money(b.limit)
            };
            let pending = b
                .holds
                .iter()
                .filter(|(id, _)| !active(core, id))
                .min_by_key(|(_, h)| h.at);
            let mut text = format!(
                "{rev}\t{cap}\t{input}\t{output}\t{}\n{}\n{}",
                pending.map(|(k, _)| k.as_str()).unwrap_or(""),
                run.workspace().root().display(),
                b.summary()?
            );
            if let Some((_, h)) = pending {
                let stamp = chrono::DateTime::from_timestamp(h.at as i64, 0)
                    .map(|v| {
                        v.with_timezone(&chrono::Local)
                            .format("%Y-%m-%d %H:%M:%S")
                            .to_string()
                    })
                    .ok_or(BAD)?;
                text.push_str(&format!("\n미확정 · {} / {} · 예약 $ {} · {stamp}\n사용 내역 확인 후 금액을 입력하세요. 미청구 확인 시 0을 입력하세요.",h.rate.provider,h.rate.model,money(h.amount)))
            }
            Ok(text)
        }
        ("set", [v, cap, input, output]) if *v == rev => {
            let new = Rate {
                provider: node.field("provider").into(),
                model: node.field("model").into(),
                input: amount(input, 3, 1_000_000)?,
                output: amount(output, 3, 1_000_000)?,
            };
            if !new.valid() {
                return Err(INVALID.into());
            }
            b.limit = amount(cap, 9, MAX)?;
            b.rates.retain(|r| !r.matches(node));
            if b.rates.len() >= 256 {
                return Err(INVALID.into());
            }
            b.rates.push(new);
            b.persist(&path)?;
            b.summary()
        }
        ("reconcile", [v, id, cost]) if *v == rev => {
            if active(core, id) {
                return Err("ACTIVE_JOBS".into());
            }
            b.close(id, amount(cost, 9, MAX)?)?;
            b.persist(&path)?;
            b.summary()
        }
        _ => Err(STALE.into()),
    }
}
