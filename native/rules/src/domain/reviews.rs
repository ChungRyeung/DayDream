//! Group normalized findings and independent verdicts by source positions.
//! A projection carries per-request symbol IDs. Text and patches stay in the daemon.
use super::V;
use std::collections::{HashMap, HashSet};

fn atom(v: &V, k: &str) -> Option<usize> {
    usize::try_from(v.get(k)?.num()?).ok()
}
fn groups(rows: Vec<Vec<usize>>) -> V {
    V::Arr(
        rows.into_iter()
            .map(|row| V::Arr(row.into_iter().map(V::from).collect()))
            .collect(),
    )
}

/// Hash maps index first occurrence. Never enumerate the maps when serializing:
/// JS Map and Set retain insertion order, which influences downstream digests.
pub(super) fn merge(v: &V) -> Option<V> {
    let mut unique = HashMap::new();
    let mut items: Vec<Vec<usize>> = vec![];
    let mut verdicts = HashMap::new();
    let mut votes: Vec<Vec<usize>> = vec![];
    let mut cast = HashSet::new();
    let mut locations = HashMap::new();
    let mut sites: Vec<(usize, usize, bool)> = vec![];
    let mut index = 0usize;
    for (i, review) in v.list()?.iter().enumerate() {
        let target = atom(review, "target")?;
        let verdict = atom(review, "verdict")?;
        if cast.insert((target, verdict)) {
            let pos = verdicts.entry(target).or_insert_with(|| {
                votes.push(vec![]);
                votes.len() - 1
            });
            votes[*pos].push(i);
        }
        for f in review.get("findings")?.list()? {
            let path = atom(f, "path")?;
            let line = atom(f, "line")?;
            let request = atom(f, "request")?;
            let evidence = atom(f, "evidence")?;
            let location = (target, path, line);
            let pos = unique
                .entry((location, request, evidence))
                .or_insert_with(|| {
                    items.push(vec![]);
                    items.len() - 1
                });
            items[*pos].push(index);
            if path != 0 && line != 0 {
                let site = locations.entry(location).or_insert_with(|| {
                    sites.push((index, request, false));
                    sites.len() - 1
                });
                let row = &mut sites[*site];
                row.2 |= row.1 != request;
            }
            index += 1;
        }
    }
    let different = sites
        .into_iter()
        .filter(|s| s.2)
        .map(|s| V::from(s.0))
        .collect();
    votes.retain(|row| row.len() > 1);
    Some(V::object([
        ("duplicates", (index - items.len()).into()),
        ("items", groups(items)),
        ("disputedVerdicts", groups(votes)),
        ("differentRequests", V::Arr(different)),
    ]))
}

#[test]
fn conflicting_votes_preserve_sources() {
    let f = |request: i64| {
        V::object([
            ("path", 1_i64.into()),
            ("line", 8_i64.into()),
            ("request", request.into()),
            ("evidence", 9_i64.into()),
        ])
    };
    let r = |vote: i64, rows| {
        V::object([
            ("target", 2_i64.into()),
            ("verdict", vote.into()),
            ("findings", V::Arr(rows)),
        ])
    };
    let value = merge(&V::Arr(vec![
        r(2, vec![f(4)]),
        r(3, vec![f(4), f(5)]),
        r(2, vec![f(4)]),
    ]))
    .unwrap();
    assert_eq!(value.get("duplicates"), Some(&V::Num(2)));
    assert_eq!(
        value.get("items"),
        Some(&groups(vec![vec![0, 1, 3], vec![2]]))
    );
    assert_eq!(
        value.get("disputedVerdicts"),
        Some(&groups(vec![vec![0, 1]]))
    );
    assert_eq!(
        value.get("differentRequests"),
        Some(&V::Arr(vec![V::Num(0)]))
    );
}
