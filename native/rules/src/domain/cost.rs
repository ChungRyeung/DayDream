//! Integer costing in billionths of USD. Validate the entire plan before multiplying.
use super::{V, text};
use std::collections::HashMap;

fn exact(v: &V, keys: &[&str]) -> bool {
    matches!(v,V::Obj(pairs) if pairs.len()==keys.len() && keys.iter().all(|key|v.get(key).is_some()))
}
fn integer(v: &V, key: &str, min: i64, max: i64) -> Option<i64> {
    v.get(key)?.num().filter(|n| (min..=max).contains(n))
}
fn js_space(c: char) -> bool {
    (c.is_whitespace() && c != '\u{85}') || c == '\u{feff}'
}
fn quote(plan: &V, agents: &[V]) -> Option<(bool, Vec<V>)> {
    if !exact(plan, &["limit", "rates"]) {
        return None;
    }
    integer(plan, "limit", 1, 100_000_000_000_000)?;
    let rows = plan.get("rates")?.list()?;
    if !(1..=64).contains(&rows.len()) {
        return None;
    }
    let mut prices = HashMap::new();
    let mut estimates = Vec::with_capacity(rows.len());
    for r in rows {
        if !exact(
            r,
            &[
                "id",
                "provider",
                "model",
                "input",
                "output",
                "inputRate",
                "outputRate",
            ],
        ) {
            return None;
        }
        let id = text(r, "id")?;
        let provider = text(r, "provider")?;
        let model = text(r, "model")?;
        if !matches!(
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
        ) || !(1..=40).contains(&id.encode_utf16().count())
            || !(1..=256).contains(&model.encode_utf16().count())
            || model.trim_matches(js_space) != model
            || prices.insert(id, (provider, model)).is_some()
        {
            return None;
        }
        let input = integer(r, "input", 1, 2_000_000)?.checked_mul(integer(
            r,
            "inputRate",
            0,
            1_000_000,
        )?)?;
        let output = integer(r, "output", 1, 2_000_000)?.checked_mul(integer(
            r,
            "outputRate",
            0,
            1_000_000,
        )?)?;
        estimates.push(input.checked_add(output)?.into());
    }
    let matches = agents.len() == prices.len()
        && agents.iter().all(|a| {
            text(a, "id")
                .and_then(|id| prices.get(id))
                .is_some_and(|&(p, m)| {
                    text(a, "provider") == Some(p) && text(a, "model") == Some(m)
                })
        });
    Some((matches, estimates))
}
pub(super) fn decision(input: &V) -> Option<V> {
    let result = quote(input.get("plan")?, input.get("agents")?.list()?);
    let valid = result.is_some();
    let (matches, forecasts) = result.unwrap_or_default();
    Some(V::object([
        ("valid", valid.into()),
        ("matches", matches.into()),
        ("forecasts", V::Arr(forecasts)),
    ]))
}

/// JavaScript compares identifiers by UTF-16 code unit, not UTF-8 or locale.
pub(super) fn canonical(plan: &V) -> Option<V> {
    quote(plan, &[])?;
    let mut rates = plan.get("rates")?.list()?.to_vec();
    rates.sort_by(|a, b| {
        text(a, "id")
            .unwrap_or_default()
            .encode_utf16()
            .cmp(text(b, "id").unwrap_or_default().encode_utf16())
    });
    let mut fixed = Vec::with_capacity(rates.len());
    for row in rates {
        let mut fields = Vec::with_capacity(7);
        for k in [
            "id",
            "provider",
            "model",
            "input",
            "output",
            "inputRate",
            "outputRate",
        ] {
            fields.push((k.to_string(), row.get(k)?.clone()));
        }
        fixed.push(V::Obj(fields))
    }
    Some(V::object([
        ("limit", plan.get("limit")?.clone()),
        ("rates", V::Arr(fixed)),
    ]))
}

#[test]
fn checked_units() {
    let rate = V::object([
        ("id", "x".into()),
        ("provider", "codex".into()),
        ("model", "m".into()),
        ("input", 2_i64.into()),
        ("output", 4_i64.into()),
        ("inputRate", 3_i64.into()),
        ("outputRate", 5_i64.into()),
    ]);
    let plan = |rates| V::object([("limit", 26_i64.into()), ("rates", V::Arr(rates))]);
    assert_eq!(
        quote(&plan(vec![rate.clone()]), std::slice::from_ref(&rate)),
        Some((true, vec![26_i64.into()]))
    );
    assert!(quote(&plan(vec![rate.clone(), rate]), &[]).is_none());
}
