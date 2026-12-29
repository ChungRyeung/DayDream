//! Predict replay only. Identity verification, signature construction, sealing
//! and final version/attempt checks remain in the sole PC execution host.
use super::*;

pub(super) fn replay(v: &V) -> Option<V> {
    let all = edges(v)?;
    let mut dirty: BTreeSet<_> = strings(v, "dirty")?.into_iter().collect();
    let stable = yes(v, "stable");
    let mut reused = vec![];
    let mut rerun = vec![];
    for row in rows(v, "order")? {
        let id = txt(row, "id")?;
        if yes(row, "human")
            || all
                .iter()
                .any(|(src, dst)| owner(dst) == id && dirty.contains(owner(src)))
        {
            dirty.insert(id);
        }
        let Some(role) = row.get("role") else {
            continue;
        };
        let specialist = all.iter().any(|(src, dst)| {
            owner(src) == id && (dst.ends_with(".analysis") || dst.ends_with(".replan"))
        });
        let reusable = !dirty.contains(id)
            && !specialist
            && !yes(role, "paid")
            && !yes(role, "wave")
            && !yes(role, "blocked")
            && !yes(role, "hooks")
            && role.get("old").is_some_and(|old| {
                txt(old, "state") == Some("completed")
                    && !yes(old, "question")
                    && role.get("signature") == old.get("signature")
                    && role.get("identity") == old.get("identity")
                    && (!yes(old, "review")
                        || yes(old, "approved") && (stable || !yes(old, "finalTarget")))
            });
        if reusable {
            reused.push(id)
        } else {
            dirty.insert(id);
            rerun.push(id)
        }
    }
    let mut candidates = vec![];
    let compete = yes(v, "compete");
    if let Some(check) = txt(v, "check")
        && yes(v, "unchanged")
        && !yes(v, "forced")
        && !all.iter().any(|(src, dst)| {
            owner(dst) == check && dst.ends_with(".retry") && dirty.contains(owner(src))
        })
    {
        for c in rows(v, "candidates")? {
            if !yes(c, "passed") {
                continue;
            }
            let id = txt(c, "id")?;
            if compete {
                let group = strings(c, "group")?;
                if group.is_empty()
                    || group != strings(c, "prior")?
                    || !group.iter().all(|m| reused.contains(m))
                {
                    continue;
                }
            } else if id != "combined" || dirty.contains(check) {
                continue;
            }
            candidates.push(id)
        }
    }
    let count = if compete { v.get("groups")?.num()? } else { 1 };
    let checks = !candidates.is_empty() && candidates.len() as i64 == count;
    Some(V::object([
        ("reuse", names(reused)),
        ("rerun", names(rerun)),
        ("reuseChecks", checks.into()),
        ("reusedCandidateIds", names(candidates)),
    ]))
}

// Preserve JS array order through opaque hashes. A plan delegate additionally
// consumes its direct children's declared paths and roles.
#[derive(PartialEq)]
struct Signature<'a> {
    policy: &'a V,
    local: &'a V,
    incoming: Vec<(&'a str, &'a str)>,
    delegated: Vec<(&'a str, Option<&'a V>)>,
}
fn signatures(v: &V) -> Option<BTreeMap<&str, Signature<'_>>> {
    let mut data = BTreeMap::new();
    let nodes = rows(v, "nodes")?;
    let mut links = edges(v)?;
    links.sort();
    for node in nodes {
        let id = txt(node, "id")?;
        let incoming = links
            .iter()
            .copied()
            .filter(|(_, dst)| owner(dst) == id)
            .collect();
        let delegated = links
            .iter()
            .filter(|(src, _)| yes(node, "leader") && owner(src) == id && src.ends_with(".plan"))
            .map(|(_, dst)| {
                (
                    *dst,
                    nodes
                        .iter()
                        .find(|child| txt(child, "id") == Some(owner(dst)))
                        .and_then(|child| child.get("delegation")),
                )
            })
            .collect();
        data.insert(
            id,
            Signature {
                policy: v.get("policy")?,
                local: node.get("local")?,
                incoming,
                delegated,
            },
        );
    }
    Some(data)
}
pub(super) fn changed(v: &V) -> Option<V> {
    let before = v.get("before")?;
    let after = v.get("after")?;
    let a = signatures(before)?;
    let b = signatures(after)?;
    let changed = a
        .keys()
        .chain(b.keys())
        .copied()
        .filter(|id| a.get(id) != b.get(id))
        .collect();
    let mut links = edges(before)?;
    links.extend(edges(after)?);
    Some(names(expand(changed, &links)))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn removed_wires_and_cycles_propagate_but_do_not_loop() {
        let links = [
            ("a.plan", "b.plan"),
            ("b.plan", "c.plan"),
            ("c.plan", "a.plan"),
            ("d.request", "c.request"),
        ];
        assert_eq!(
            expand(BTreeSet::from(["a"]), &links),
            BTreeSet::from(["a", "b", "c"])
        );
    }
    #[test]
    fn invalid_recipient_never_grants_access() {
        let ask = V::object([
            ("ids", names(["plan"])),
            ("scopes", V::Arr(vec![names(["other"])])),
            ("edges", V::Arr(vec![])),
            ("roles", V::Arr(vec![])),
        ]);
        assert!(recipients(&ask).is_none());
    }
}
