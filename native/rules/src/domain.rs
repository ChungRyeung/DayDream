//! Pure accounting and review decisions. No model execution, shell, file or database access.
use crate::V;
use std::collections::HashSet;
mod cost;
mod mobile;
mod reviews;
mod selection;

/// Evaluate a bounded projection. Unhandled input requests legacy fallback.
pub fn evaluate(op: &str, v: &V) -> Option<V> {
    match op {
        "domain.activity" => activity(v),
        "domain.cost" => cost::decision(v),
        "domain.canonical" => cost::canonical(v),
        "domain.reviews" => reviews::merge(v),
        "domain.candidate" => selection::lock(v),
        "domain.blocker" => selection::blocker(v),
        "domain.matches" => selection::matches(v),
        "domain.notices" => mobile::changes(v),
        _ => None,
    }
}

fn text<'a>(v: &'a V, k: &str) -> Option<&'a str> {
    v.get(k)?.text()
}
fn flag(v: &V, k: &str) -> bool {
    v.get(k).and_then(V::flag) == Some(true)
}

/// Retry calls and unique retry attempts are different axes. Follow-up calls
/// add one dispatch but do not create another role attempt.
fn activity(data: &V) -> Option<V> {
    const PURPOSES: [&str; 6] = ["plan", "code", "test", "review", "synthesis", "consult"];
    let mut counts = [0usize; 6];
    let mut attempts = HashSet::new();
    let mut retries = HashSet::new();
    let (mut retry_calls, mut followups, mut unknown) = (0usize, 0usize, 0usize);
    for row in data.list()? {
        if flag(row, "awaitingSend") || text(row, "state") == Some("unsent") {
            continue;
        }
        let purpose = if text(row, "kind") == Some("consult") {
            Some("consult")
        } else {
            text(row, "purpose")
        };
        let Some(index) = PURPOSES.iter().position(|p| Some(*p) == purpose) else {
            unknown += 1;
            continue;
        };
        counts[index] += 1;
        if purpose == Some("consult") {
            continue;
        }
        let retried = flag(row, "retried");
        retry_calls += usize::from(retried);
        followups += usize::from(flag(row, "continuation"));
        if let Some(a) = text(row, "attempt").filter(|a| !a.is_empty() && *a != "unknown") {
            let key = (text(row, "runId"), text(row, "role"), a);
            attempts.insert(key);
            if retried {
                retries.insert(key);
            }
        }
    }
    let purposes = V::object(std::array::from_fn::<_, 6, _>(|i| {
        (PURPOSES[i], counts[i].into())
    }));
    Some(V::object([
        ("purposes", purposes),
        ("attempts", attempts.len().into()),
        ("retries", retries.len().into()),
        ("retryCalls", retry_calls.into()),
        ("followups", followups.into()),
        ("unclassified", unknown.into()),
    ]))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn role_call_boundaries() {
        let role = V::object([
            ("role", "c".into()),
            ("attempt", "a".into()),
            ("retried", true.into()),
            ("purpose", "code".into()),
        ]);
        let mut again = role.clone();
        if let V::Obj(ref mut o) = again {
            o.push(("continuation".into(), true.into()));
        }
        let calls = V::Arr(vec![
            role,
            again,
            V::object([("kind", "consult".into())]),
            V::object([("state", "unsent".into())]),
        ]);
        let result = activity(&calls).unwrap();
        for (k, n) in [
            ("attempts", 1),
            ("retries", 1),
            ("retryCalls", 2),
            ("followups", 1),
            ("unclassified", 0),
        ] {
            assert_eq!(result.get(k).and_then(V::num), Some(n));
        }
        assert_eq!(
            result
                .get("purposes")
                .unwrap()
                .get("consult")
                .and_then(V::num),
            Some(1)
        );
    }
}
