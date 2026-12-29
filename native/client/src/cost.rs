//! Shared canvas price format. All amounts are integer billionths of USD.
use serde_json::Value;
use std::collections::BTreeSet;

pub const INVALID: &str = "INVALID_COST";
pub const CHANGED: &str = "COST_PLAN_CHANGED";
pub const EXHAUSTED: &str = "COST_PLAN_EXHAUSTED";
pub type Check<T> = Result<T, &'static str>;

pub fn decimal(amount: u64, places: usize) -> String {
    let unit = 10_u64.pow(places as u32);
    let value = format!("{}.{:0places$}", amount / unit, amount % unit);
    value.trim_end_matches('0').trim_end_matches('.').into()
}

/// Parse the original price controls exactly, including sub-cent budgets.
pub fn scaled(raw: &str, places: u32) -> Check<u64> {
    let raw = raw.trim();
    let (whole, fraction) = match raw.split_once('.') {
        Some((_, "")) => return Err(INVALID),
        Some(parts) => parts,
        None => (raw, ""),
    };
    if whole.is_empty()
        || fraction.len() > places as usize
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return Err(INVALID);
    }
    format!(
        "{whole}{fraction}{}",
        "0".repeat(places as usize - fraction.len())
    )
    .parse()
    .map_err(|_| INVALID)
}

pub fn rows(plan: &Value) -> Check<&[Value]> {
    if plan.as_object().is_none_or(|p| p.len() != 2)
        || !matches!(plan["limit"].as_u64(), Some(1..=100_000_000_000_000))
    {
        return Err(INVALID);
    }
    let rates = plan["rates"].as_array().ok_or(INVALID)?;
    if !(1..=64).contains(&rates.len()) {
        return Err(INVALID);
    }
    let mut ids = BTreeSet::new();
    for r in rates {
        let id = r["id"].as_str().ok_or(INVALID)?;
        let model = r["model"].as_str().ok_or(INVALID)?;
        let provider = r["provider"].as_str().ok_or(INVALID)?;
        if r.as_object().is_none_or(|k| k.len() != 7)
            || !matches!(
                provider,
                "codex"
                    | "claude"
                    | "gemini"
                    | "ollama"
                    | "lmstudio"
                    | "openai-api"
                    | "anthropic-api"
                    | "gemini-api"
                    | "xai-api"
            )
            || !ids.insert(id)
            || !(1..=40).contains(&id.encode_utf16().count())
            || !(1..=256).contains(&model.encode_utf16().count())
            || model.trim_matches(|c: char| (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}')
                != model
            || ["input", "output"]
                .iter()
                .any(|k| !matches!(r[*k].as_u64(), Some(1..=2_000_000)))
            || ["inputRate", "outputRate"]
                .iter()
                .any(|k| !matches!(r[*k].as_u64(), Some(0..=1_000_000)))
        {
            return Err(INVALID);
        }
        if provider.ends_with("-api")
            && (r["inputRate"] == 0
                || r["outputRate"] == 0
                || !matches!(r["output"].as_u64(), Some(256..=4096)))
        {
            return Err("DIRECT_PRICE_REQUIRED");
        }
    }
    Ok(rates)
}

pub fn cost(row: &Value, input: u64, output: u64) -> Check<u64> {
    let first = row["inputRate"]
        .as_u64()
        .and_then(|rate| rate.checked_mul(input))
        .ok_or(INVALID)?;
    row["outputRate"]
        .as_u64()
        .and_then(|rate| rate.checked_mul(output))
        .and_then(|second| first.checked_add(second))
        .ok_or(INVALID)
}
pub fn forecast(row: &Value) -> Check<u64> {
    cost(
        row,
        row["input"].as_u64().ok_or(INVALID)?,
        row["output"].as_u64().ok_or(INVALID)?,
    )
}
pub fn summary(plan: &Value) -> Check<String> {
    let total = rows(plan)?.iter().map(forecast).sum::<Check<u64>>()?;
    let limit = plan["limit"].as_u64().ok_or(INVALID)?;
    Ok(format!(
        "실행 한도 ${} · 역할당 1회 추정 ${}{}",
        decimal(limit, 9),
        decimal(total, 9),
        if total > limit {
            " · 한도 초과 예상"
        } else {
            ""
        }
    ))
}

#[test]
fn prices_are_exact() {
    for n in [0, 1, 1200, 1_234_567_890, 100_000_000_000_000] {
        assert_eq!(scaled(&decimal(n, 9), 9), Ok(n))
    }
    for bad in ["0.0001", "4.", "-5", "1e3", "NaN", "+23", ""] {
        assert_eq!(scaled(bad, 3), Err(INVALID))
    }
}
