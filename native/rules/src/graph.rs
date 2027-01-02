//! Data-only graph decisions. No project reads, provider calls, effects or authority.
//! Node and port identifiers have the ASCII alphabet of the graph contract.
use crate::V;
use std::collections::{BTreeMap, BTreeSet};
mod plan;
mod reuse;
mod scope;

fn txt<'a>(v: &'a V, key: &str) -> Option<&'a str> {
    v.get(key)?.text()
}
fn rows<'a>(v: &'a V, key: &str) -> Option<&'a [V]> {
    v.get(key)?.list()
}
fn strings<'a>(v: &'a V, key: &str) -> Option<Vec<&'a str>> {
    rows(v, key)?.iter().map(V::text).collect()
}
fn names<'a>(ids: impl IntoIterator<Item = &'a str>) -> V {
    V::Arr(ids.into_iter().map(V::from).collect())
}
fn yes(v: &V, key: &str) -> bool {
    v.get(key).and_then(V::flag) == Some(true)
}
fn owner(endpoint: &str) -> &str {
    endpoint.split_once('.').map_or(endpoint, |pair| pair.0)
}
fn edges(v: &V) -> Option<Vec<(&str, &str)>> {
    rows(v, "edges")?
        .iter()
        .map(|edge| Some((txt(edge, "from")?, txt(edge, "to")?)))
        .collect()
}
fn expand<'a>(mut dirty: BTreeSet<&'a str>, all: &[(&'a str, &'a str)]) -> BTreeSet<&'a str> {
    loop {
        let prev = dirty.len();
        for &(from, to) in all {
            if dirty.contains(owner(from)) {
                dirty.insert(owner(to));
            }
        }
        if prev == dirty.len() {
            return dirty;
        }
    }
}

/// Evaluate a versioned PC projection. Unknown or malformed operations are declined.
pub fn evaluate(op: &str, v: &V) -> Option<V> {
    match op {
        "graph.rules" => recipients(v),
        "graph.audience" => audience(v),
        "graph.plan" => plan::plan(v),
        "graph.reuse" => reuse::replay(v),
        "graph.change" => reuse::changed(v),
        _ => None,
    }
}

// Active CLI recipients follow team insertion order. Synthesis incurs one
// extra call for the local-to-review recipe, but is not a separate addressee.
fn audience(v: &V) -> Option<V> {
    let mut ids = Vec::new();
    for role in rows(v, "roles")? {
        let id = txt(role, "id")?;
        if yes(role, "bound") && id != "synthesis" {
            ids.push(id);
        }
    }
    let calls = ids.len() + usize::from(yes(v, "synthesize"));
    let used = v.get("used")?.num()?;
    let limit = v.get("limit")?.num()?;
    let allowed = yes(v, "revisable") && used.checked_add(i64::try_from(calls).ok()?)? <= limit;
    if !allowed {
        ids.clear();
    }
    Some(V::object([
        ("ids", names(ids)),
        ("calls", calls.into()),
        ("allowed", allowed.into()),
    ]))
}

// Instruction payloads and authority hashes remain on the PC. Each version
// either names explicit recipients, or covers the original set of role IDs.
fn recipients(v: &V) -> Option<V> {
    let ids: BTreeSet<_> = strings(v, "ids")?.into_iter().collect();
    let mut deliveries = Vec::new();
    for scope in rows(v, "scopes")? {
        let members = if matches!(scope, V::Null) {
            ids.clone()
        } else {
            let raw = scope.list()?;
            let set: BTreeSet<_> = raw.iter().map(V::text).collect::<Option<_>>()?;
            if set.len() != raw.len() || !set.is_subset(&ids) {
                return None;
            }
            set
        };
        if members.is_empty() {
            return None;
        }
        deliveries.push(names(members));
    }
    let mut outdated = BTreeSet::new();
    let mut seen = BTreeSet::new();
    for role in rows(v, "roles")? {
        let id = txt(role, "id")?;
        if !ids.contains(id) || !seen.insert(id) {
            return None;
        }
        if yes(role, "completed") && role.get("receipt")? != role.get("expected")? {
            outdated.insert(id);
        }
    }
    let invalid = expand(outdated, &edges(v)?);
    Some(V::object([
        ("recipients", V::Arr(deliveries)),
        ("invalidate", names(invalid.intersection(&ids).copied())),
    ]))
}
