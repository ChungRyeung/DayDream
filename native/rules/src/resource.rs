//! Hardware samples and admission decisions. No process creation, preemption,
//! policy persistence or polling here. A running lease is never withdrawn.
use crate::V;

fn pids(v: &V, name: &str) -> Option<Vec<u32>> {
    let list = v.get(name)?.list()?;
    if list.len() > 256 {
        return None;
    }
    list.iter().map(|p| u32::try_from(p.num()?).ok()).collect()
}
fn metric<T: Into<u64>>(val: Option<T>) -> V {
    val.and_then(|n| i64::try_from(n.into()).ok())
        .map_or(V::Null, V::Num)
}
fn sample(v: &V) -> Option<V> {
    let mut app = pids(v, "app")?;
    if !app.contains(&std::process::id()) {
        app.push(std::process::id())
    }
    let m = dd_platform_win::measure(&app, &pids(v, "cli")?, v.get("detail")?.flag()?);
    Some(V::object([
        ("cpu", metric(m.cpu)),
        ("appCpu", metric(m.app_cpu)),
        ("appMiB", metric(m.app_mib)),
        ("cliMiB", metric(m.cli_mib)),
        ("availableMiB", metric(m.available_mib)),
        ("gpu", metric(m.gpu)),
        ("vramMiB", metric(m.vram_mib)),
        ("vramFreeMiB", metric(m.vram_free_mib)),
    ]))
}
#[derive(Clone)]
struct Task<'a> {
    kind: &'a str,
    run: &'a str,
    provider: &'a str,
    local: bool,
}
fn task(v: &V) -> Option<Task<'_>> {
    let kind = v.get("kind")?.text()?;
    matches!(kind, "agent" | "session" | "check").then_some(Task {
        kind,
        run: v.get("run")?.text()?,
        provider: v.get("provider")?.text()?,
        local: v.get("local")?.flag()?,
    })
}
const LIMITS: [(&str, i64, i64); 11] = [
    ("runs", 1, 128),
    ("agents", 1, 128),
    ("provider", 1, 128),
    ("local", 1, 32),
    ("checks", 1, 32),
    ("sessions", 1, 8),
    ("cpu", 0, 100),
    ("memory", 0, 1048576),
    ("gpu", 0, 100),
    ("vram", 0, 1048576),
    ("private", 0, 1048576),
];
fn rule(p: &V, name: &str) -> i64 {
    p.get(name).and_then(V::num).unwrap_or_default()
}
fn valid(p: &V) -> bool {
    LIMITS.iter().all(|(k, lo, hi)| {
        p.get(k)
            .and_then(V::num)
            .is_some_and(|n| (*lo..=*hi).contains(&n))
    })
}
fn reason(p: &V, m: &V, active: &[Task<'_>], next: &Task<'_>) -> &'static str {
    let count = |kind: &str| active.iter().filter(|x| x.kind == kind).count() as i64;
    if next.kind == "session" {
        // The provider was already admitted for a participating CLI. Never
        // charge the session as a second call or block its human handoff on CPU.
        return if count("session") >= rule(p, "sessions") {
            "sessions"
        } else {
            "ready"
        };
    }
    if next.kind == "check" {
        // Existing calls may need a checker before they can return their slot.
        if count("check") >= rule(p, "checks") {
            return "checks";
        }
    } else {
        let agents = || active.iter().filter(|x| x.kind == "agent");
        let runs: std::collections::HashSet<_> = agents().map(|x| x.run).collect();
        if !runs.contains(next.run) && runs.len() as i64 >= rule(p, "runs") {
            return "runs";
        }
        if count("agent") >= rule(p, "agents") {
            return "agents";
        }
        if agents().filter(|x| x.provider == next.provider).count() as i64 >= rule(p, "provider") {
            return "provider";
        }
        if next.local && agents().filter(|x| x.local).count() as i64 >= rule(p, "local") {
            return "local";
        }
    }
    for (limit, key, min) in [
        ("cpu", "cpu", false),
        ("memory", "availableMiB", true),
        ("private", "appMiB", false),
        ("gpu", "gpu", false),
        ("vram", "vramFreeMiB", true),
    ] {
        if !next.local && matches!(limit, "gpu" | "vram") {
            continue;
        }
        let bound = rule(p, limit);
        // Unknown measurements remain unknown. Concurrency caps still apply.
        if bound > 0
            && m.get(key)
                .and_then(V::num)
                .is_some_and(|n| if min { n < bound } else { n >= bound })
        {
            return limit;
        }
    }
    "ready"
}
fn schedule(v: &V) -> Option<V> {
    let policy = v.get("limits")?;
    if !valid(policy) {
        return None;
    }
    let m = v.get("metrics")?;
    let mut active: Vec<_> = v
        .get("active")?
        .list()?
        .iter()
        .map(task)
        .collect::<Option<_>>()?;
    let queue = v.get("waiting")?.list()?;
    if queue.len() > 1024 || active.len() > 512 {
        return None;
    }
    let mut out = Vec::with_capacity(queue.len());
    for t in queue {
        let next = task(t)?;
        let why = reason(policy, m, &active, &next);
        if why == "ready" {
            active.push(next)
        }
        out.push(V::from(why))
    }
    Some(V::Arr(out))
}
pub(crate) fn evaluate(op: &str, v: &V) -> Option<V> {
    match op {
        "resource.sample" => sample(v),
        "resource.schedule" => schedule(v),
        _ => None,
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_threshold_is_inclusive_except_headroom() {
        let p = V::Obj(
            LIMITS
                .iter()
                .map(|(k, _, max)| (k.to_string(), V::Num(*max)))
                .collect(),
        );
        let a = Task {
            run: "a",
            provider: "test",
            local: true,
            kind: "agent",
        };
        assert!(valid(&p));
        assert_eq!(reason(&p, &V::Null, &[], &a), "ready");
        for (key, cap, expected) in [
            ("cpu", 100, "cpu"),
            ("gpu", 100, "gpu"),
            ("availableMiB", 20, "memory"),
            ("vramFreeMiB", 0, "vram"),
            ("appMiB", 1048576, "private"),
        ] {
            assert_eq!(
                reason(&p, &V::object([(key, V::Num(cap))]), &[], &a),
                expected
            )
        }
    }
}
