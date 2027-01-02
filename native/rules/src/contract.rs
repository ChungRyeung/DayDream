//! Compatibility projections for ranges, handoff sizes, role shapes and fixture JSON.
//! The caller keeps actual context, model names, paths and all authorization decisions.
use crate::V;
use std::cmp::Ordering;
use std::fmt::Write;

fn in_bounds(v: &V, min: i64, max: i64) -> bool {
    v.num().is_some_and(|n| (min..=max).contains(&n))
}

fn range(meta: &V) -> Option<bool> {
    let len = meta.get("length")?.num()?;
    let start = meta.get("start")?.num()?;
    let end = meta.get("end")?.num()?;
    Some(
        start >= 0
            && start < end
            && end <= len
            && !meta.get("startsLow")?.flag()?
            && !meta.get("endsHigh")?.flag()?
            && meta.get("nonBlank")?.flag()?,
    )
}
fn context(v: &V) -> Option<bool> {
    // Histogram of Unicode scalar UTF-8 widths in the serialized JSON string.
    let counts = v.list()?;
    if counts.len() != 4 {
        return None;
    }
    let mut bytes = 0u64;
    for (i, count) in counts.iter().enumerate() {
        let n = u64::try_from(count.num()?).ok()?;
        bytes = bytes.checked_add(n.checked_mul((i + 1) as u64)?)?;
    }
    Some(bytes <= 24 * 1024)
}
fn provider(v: &V, canvas: bool) -> bool {
    match v.text() {
        Some("codex" | "claude" | "gemini" | "ollama" | "lmstudio" | "isolated") => true,
        Some("openai-api" | "anthropic-api" | "gemini-api" | "xai-api") => canvas,
        _ => false,
    }
}
fn assignment(input: &V) -> Option<bool> {
    let canvas = input.get("canvas")?.flag()?;
    let V::Obj(fields) = input.get("fields")? else {
        return Some(false);
    };
    let mut seen = false;
    for (key, v) in fields {
        let valid = match key.as_str() {
            "provider" => {
                seen = true;
                provider(v, canvas)
            }
            "effort" => matches!(v.text(), Some("low" | "medium" | "high" | "xhigh" | "max")),
            "required" => v.flag().is_some(),
            "localSteps" => in_bounds(v, 2, 6),
            "outputTokens" => in_bounds(v, 256, 4096),
            "localDetail" | "localCheck" => v.flag() == Some(true),
            // Names travel only as Unicode code point counts. Zero means an
            // invalid type or forbidden character in the corresponding field.
            "model" => in_bounds(v, 1, 256),
            "skills" | "hooks" => v
                .list()
                .is_some_and(|l| l.len() <= 16 && l.iter().all(|x| in_bounds(x, 1, 2048))),
            _ => false,
        };
        if !valid {
            return Some(false);
        }
    }
    Some(seen)
}

fn quote(s: &str, out: &mut String) {
    out.push('"');
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            '\x08' => out.push_str("\\b"),
            '\x0c' => out.push_str("\\f"),
            '\0'..='\x1f' => {
                let _ = write!(out, "\\u{:04x}", c as u32);
            }
            c => out.push(c),
        }
    }
    out.push('"');
}
fn array_index(s: &str) -> u32 {
    // Ordinary JS objects expose integer-index keys first even when inserted
    // by Object.fromEntries in a different order. 2^32-1 is not an index.
    if s.len() > 1 && s.starts_with('0') || s.starts_with('+') {
        return u32::MAX;
    }
    s.parse::<u32>().unwrap_or(u32::MAX)
}
fn write_json(v: &V, canonical: bool, out: &mut String) -> Option<()> {
    if out.len() > 2 * 1024 * 1024 {
        return None;
    }
    match v {
        V::Null => out.push_str("null"),
        V::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
        V::Num(n) => write!(out, "{n}").ok()?,
        V::Str(s) => quote(s, out),
        V::Arr(items) => {
            out.push('[');
            for (i, item) in items.iter().enumerate() {
                if i != 0 {
                    out.push(',')
                }
                write_json(item, canonical, out)?;
            }
            out.push(']');
        }
        V::Obj(fields) => {
            let mut ordered: Vec<_> = fields.iter().collect();
            ordered.sort_by(|a, b| {
                let priority = array_index(&a.0).cmp(&array_index(&b.0));
                if canonical && priority == Ordering::Equal {
                    a.0.encode_utf16().cmp(b.0.encode_utf16())
                } else {
                    priority
                }
            });
            out.push('{');
            for (i, (k, item)) in ordered.iter().enumerate() {
                if i != 0 {
                    out.push(',')
                }
                quote(k, out);
                out.push(':');
                write_json(item, canonical, out)?;
            }
            out.push('}');
        }
    }
    (out.len() <= 2 * 1024 * 1024).then_some(())
}

/// The JSON projection is used only with synthetic parity fixtures. The existing
/// daemon still owns SHA-256 and both forms of the idempotency journal.
pub fn evaluate(op: &str, v: &V) -> Option<V> {
    match op {
        "contract.range" => Some(V::from(range(v)?)),
        "contract.context" => Some(V::from(context(v)?)),
        "contract.assignment" => Some(V::from(assignment(v)?)),
        "contract.json" => {
            let (mut raw, mut canonical) = (String::new(), String::new());
            write_json(v, false, &mut raw)?;
            write_json(v, true, &mut canonical)?;
            Some(V::object([
                ("raw", V::from(raw)),
                ("canonical", V::from(canonical)),
            ]))
        }
        _ => None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn utf16_offsets_and_serialized_utf8_budget() {
        let meta = |end, split| {
            V::object([
                ("start", V::Num(1)),
                ("end", V::Num(end)),
                ("length", V::Num(4)),
                ("startsLow", V::Bool(false)),
                ("endsHigh", V::Bool(split)),
                ("nonBlank", V::Bool(true)),
            ])
        };
        assert_eq!(range(&meta(3, false)), Some(true));
        assert_eq!(range(&meta(2, true)), Some(false));
        for size in [0, 24575, 24576, 24577, 100000] {
            let counts = V::Arr(vec![
                V::Num(size % 4),
                V::Num(0),
                V::Num(0),
                V::Num(size / 4),
            ]);
            assert_eq!(context(&counts), Some(size <= 24576));
        }
    }
    #[test]
    fn optional_literals_and_provider_scope() {
        let role = |provider: &str, canvas: bool, check: V| {
            V::object([
                ("canvas", V::Bool(canvas)),
                (
                    "fields",
                    V::object([("provider", V::from(provider)), ("localCheck", check)]),
                ),
            ])
        };
        for v in [V::Null, V::Bool(false), V::Num(1)] {
            assert_eq!(assignment(&role("ollama", false, v)), Some(false));
        }
        assert_eq!(
            assignment(&role("ollama", false, V::Bool(true))),
            Some(true)
        );
        assert_eq!(
            assignment(&role("openai-api", false, V::Bool(true))),
            Some(false)
        );
        assert_eq!(
            assignment(&role("openai-api", true, V::Bool(true))),
            Some(true)
        );
    }
    #[test]
    fn key_order_uses_utf16_and_numeric_index_precedence() {
        let v = V::object([
            ("\u{e000}", V::Null),
            ("11", V::Null),
            ("😀", V::Bool(true)),
            ("2", V::from("\n")),
        ]);
        let mut out = String::new();
        write_json(&v, true, &mut out).unwrap();
        assert_eq!(
            out,
            "{\"2\":\"\\n\",\"11\":null,\"😀\":true,\"\u{e000}\":null}"
        );
    }
}
