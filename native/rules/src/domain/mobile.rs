//! Coarse categories only. A pure projection cannot grant permission, send
//! a notification, or trigger an external operation.
use super::{V, flag, text};
use std::collections::{HashMap, HashSet};

fn topic(r: &V) -> Option<&'static str> {
    let state = text(r, "state")?;
    match state {
        "recovery_required" => return Some("recovery"),
        "failed" | "review_blocked" | "unknown" => return Some("failed"),
        "applied" => match text(r, "postTest") {
            Some("running") => return None,
            Some(p) if !p.is_empty() && p != "passed" => return Some("failed"),
            _ => (),
        },
        _ => (),
    }
    if flag(r, "needsResponse") {
        return Some("waiting");
    }
    matches!(
        state,
        "applied" | "report_ready" | "proposal_ready" | "undone" | "recovered_with_changes"
    )
    .then_some("complete")
}

fn questions<'a>(v: &'a V, k: &str) -> impl Iterator<Item = &'a str> {
    v.get(k)
        .and_then(V::list)
        .into_iter()
        .flatten()
        .filter_map(V::text)
}
fn pending(v: &V) -> i64 {
    v.get("pending").and_then(V::num).unwrap_or(0)
}

pub(super) fn changes(v: &V) -> Option<V> {
    let Some(prev) = v.get("previous").filter(|p| **p != V::Null) else {
        return Some(V::Arr(vec![]));
    };
    let next = v.get("next")?;
    let mut categories = Vec::new();
    let mut add = |label: &'static str| {
        if !categories.contains(&label) {
            categories.push(label)
        }
    };
    let mut old = HashMap::new();
    for run in prev.get("runs")?.list()? {
        old.insert(text(run, "id")?, run);
    }
    for run in next.get("runs")?.list()? {
        let Some(category) = topic(run) else { continue };
        let prior = old.get(text(run, "id")?);
        if prior.is_none_or(|r| {
            topic(r) != Some(category)
                || text(r, "state") != text(run, "state")
                || r.get("generation") != run.get("generation")
                || questions(run, "pcQuestions")
                    .any(|q| !questions(r, "pcQuestions").any(|s| q == s))
        }) {
            add(category)
        }
    }
    let mut counts = HashMap::new();
    let mut known = HashSet::new();
    for bot in prev.get("bots").and_then(V::list).unwrap_or_default() {
        counts.insert(text(bot, "id")?, pending(bot));
        known.extend(questions(bot, "questions"))
    }
    let mut waiting = false;
    for bot in next.get("bots").and_then(V::list).unwrap_or_default() {
        if questions(bot, "questions").any(|q| !known.contains(q)) {
            add("question")
        }
        if bot.get("questions").and_then(V::list).is_none()
            && pending(bot) > *counts.get(text(bot, "id")?).unwrap_or(&0)
        {
            waiting = true
        }
    }
    if waiting {
        add("waiting")
    }
    Some(V::Arr(categories.into_iter().map(V::from).collect()))
}
#[test]
fn running_post_test_prevents_completion() {
    assert_eq!(
        topic(&V::object([
            ("state", "applied".into()),
            ("postTest", "running".into())
        ])),
        None
    );
    assert_eq!(
        topic(&V::object([
            ("state", "applied".into()),
            ("postTest", "failed".into())
        ])),
        Some("failed")
    );
}
