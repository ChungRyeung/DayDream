//! Stage ordering, typed ports, immutable fragment membership, and candidate checks.
use super::*;

struct Node<'a> {
    id: &'a str,
    kind: &'a str,
    role: &'a str,
    group: &'a str,
    config: &'a V,
}
impl<'a> Node<'a> {
    fn read(v: &'a V) -> Option<Self> {
        Some(Self {
            id: txt(v, "id")?,
            kind: txt(v, "kind")?,
            role: txt(v, "role").unwrap_or_default(),
            group: txt(v, "group").unwrap_or_default(),
            config: v,
        })
    }
    fn writer(&self) -> bool {
        self.kind == "Agent" && matches!(self.role, "code" | "test")
    }
    fn output(&self, port: &str) -> Option<&'static str> {
        Some(match (self.kind, port) {
            ("Input", "request") => "request",
            ("Workspace", "workspace") => "workspace",
            ("Agent", "plan") if self.role == "plan" => "plan",
            ("Agent", "patch") if self.writer() => "patch",
            ("Agent", "findings") if self.role == "review" => "findings",
            ("Check", "candidate") => "candidate",
            ("Check", "checks") => "checks",
            ("Check", "final") => "final",
            ("Check", "finalChecks") => "finalChecks",
            ("Approval", "approval") => "approval",
            ("Settings", "settings") => "settings",
            ("Condition", "yes" | "no") => "branch",
            ("Human", "answer") => "answer",
            ("Merge", "results") => "results",
            ("Retry", "policy") => "retry",
            _ => return None,
        })
    }
    fn input(&self, port: &str) -> Option<&'static [&'static str]> {
        Some(match (self.kind, port) {
            ("Merge", "items") => &["plan", "findings", "request", "answer"],
            ("Condition", "source") => &["request", "answer", "plan", "patch", "checks"],
            ("Retry", "analysis" | "replan") => &["plan"],
            ("Agent" | "Retry", "when") => &["branch"],
            ("Agent", "target") if self.role == "review" => &[
                "request",
                "plan",
                "patch",
                "candidate",
                "checks",
                "final",
                "finalChecks",
            ],
            ("Agent", "request") if self.role == "plan" || self.writer() => &["request"],
            ("Agent", "plan") if self.role == "plan" || self.writer() => &["plan"],
            ("Agent", "workspace") if matches!(self.role, "plan" | "review" | "test" | "code") => {
                &["workspace"]
            }
            ("Agent", "results") if self.role == "plan" || self.writer() => &["results"],
            ("Agent", "reference") if self.writer() => &["patch"],
            ("Agent", "settings") => &["settings"],
            ("Agent", "answer") => &["answer"],
            ("Check", "patches") => &["patch"],
            ("Check", "retry") => &["retry"],
            ("Approval" | "Apply", "final") => &["final"],
            ("Approval" | "Apply", "checks") => &["finalChecks"],
            ("Approval", "reviews") => &["findings"],
            ("Apply", "approval") => &["approval"],
            _ => return None,
        })
    }
    fn required(&self) -> &'static [&'static str] {
        match self.kind {
            "Agent" if self.writer() || self.role == "plan" => &["workspace"],
            "Agent" if self.role == "review" => &["target"],
            "Approval" => &["final", "checks"],
            "Apply" => &["final", "checks", "approval"],
            "Check" => &["patches"],
            "Condition" => &["source"],
            "Merge" => &["items"],
            _ => &[],
        }
    }
}
fn err(code: &str, node: &str, port: &str) -> String {
    format!("{code}:{node}:{port}")
}

type Links<'a> = BTreeMap<&'a str, Vec<&'a str>>;
fn sort_layers(mut parents: Links<'_>, order: &[&str], errors: &mut Vec<String>) -> Option<V> {
    let mut layers = Vec::new();
    while !parents.is_empty() {
        let ready: BTreeSet<_> = parents
            .iter()
            .filter_map(|(&id, deps)| deps.is_empty().then_some(id))
            .collect();
        if ready.is_empty() {
            // Preserve first-input order when identifying a cycle. The smallest
            // node in a blocked component can be downstream of the actual loop.
            let mut id = *order.iter().find(|&&id| parents.contains_key(id))?;
            let mut seen = BTreeSet::new();
            while seen.insert(id) {
                id = parents.get(id)?.first()?
            }
            errors.push(err("CYCLE", id, ""));
            break;
        }
        parents.retain(|id, deps| {
            deps.retain(|s| !ready.contains(s));
            !ready.contains(id)
        });
        layers.push(names(ready));
    }
    Some(V::Arr(layers))
}
fn topology(v: &V, nodes: &[Node<'_>], applied: bool, errors: &mut Vec<String>) -> Option<V> {
    let mut by_id = BTreeMap::new();
    let mut order = Vec::new();
    for n in nodes {
        if by_id.insert(n.id, n).is_some() {
            errors.push(err("DUPLICATE_NODE", n.id, ""))
        } else {
            order.push(n.id)
        }
    }
    let mut parents: Links = order.iter().map(|&id| (id, vec![])).collect();
    let mut incoming: Links = BTreeMap::new();
    let mut outgoing: Links = BTreeMap::new();
    let compete = nodes
        .iter()
        .any(|n| n.kind == "Check" && yes(n.config, "compete"));
    for (from, to) in edges(v)? {
        let (source, out) = from.split_once('.')?;
        let (dest, input) = to.split_once('.')?;
        let producer = by_id.get(source).and_then(|n| n.output(out));
        let consumer = by_id.get(dest).and_then(|n| n.input(input));
        if producer.is_none() {
            errors.push(err("UNKNOWN_OUTPUT", source, out))
        }
        if consumer.is_none() {
            errors.push(err("UNKNOWN_INPUT", dest, input))
        }
        let (Some(ty), Some(types)) = (producer, consumer) else {
            continue;
        };
        if !types.contains(&ty) {
            errors.push(err("PORT_TYPE_MISMATCH", dest, input));
            continue;
        }
        if !applied && v.get("stopAt").is_none() && matches!(out, "final" | "finalChecks") {
            errors.push(err("FINAL_REQUIRES_APPLY", source, out));
        }
        let node = by_id[dest];
        if compete
            && ty == "patch"
            && input != "patches"
            && !(input == "reference"
                && !node.group.is_empty()
                && node.group == by_id[source].group)
        {
            errors.push(err("CROSS_GROUP_PATCH", dest, input));
        }
        let senders = incoming.entry(to).or_default();
        if senders.contains(&from) {
            errors.push(err("DUPLICATE_EDGE", dest, input));
            continue;
        }
        if !senders.is_empty()
            && !matches!(
                input,
                "reference" | "settings" | "items" | "patches" | "reviews"
            )
        {
            errors.push(err("DUPLICATE_INPUT", dest, input))
        }
        senders.push(from);
        outgoing.entry(from).or_default().push(to);
        // A bounded retry consumes its condition after the check and is not a DAG back edge.
        if node.kind != "Retry" || input != "when" {
            parents.get_mut(dest)?.push(source);
        }
    }
    for (&id, node) in &by_id {
        let wired = |p: &str| incoming.contains_key(format!("{id}.{p}").as_str());
        let connects = |p: &str, target: &str| {
            outgoing
                .get(format!("{id}.{p}").as_str())
                .is_some_and(|items| items.iter().any(|x| x.ends_with(target)))
        };
        for p in node.required() {
            if !wired(p) {
                errors.push(err("MISSING_INPUT", id, p))
            }
        }
        if node.kind == "Merge"
            && incoming
                .get(format!("{id}.items").as_str())
                .map_or(0, Vec::len)
                < 2
        {
            errors.push(err("MERGE_WIRING", id, "items"));
        }
        if node.kind != "Agent" {
            continue;
        }
        if node.role == "review" {
            if applied && !connects("findings", ".reviews") {
                errors.push(err("UNBOUND_REVIEW", id, "findings"))
            }
        } else {
            match (wired("request"), wired("plan")) {
                (true, true) => errors.push(err("MULTIPLE_SOURCES", id, "plan")),
                (false, false) => errors.push(err("MISSING_INPUT", id, "request")),
                _ => {}
            }
        }
        if node.writer()
            && (v.get("stopAt").is_none() || nodes.iter().any(|n| n.kind == "Check"))
            && !connects("patch", ".patches")
        {
            errors.push(err("UNBOUND_PATCH", id, "patch"));
        }
        if yes(node.config, "orchestrator") {
            let targets = outgoing.get(format!("{id}.plan").as_str());
            if node.role != "plan"
                || yes(node.config, "research")
                || !targets.is_some_and(|links| {
                    (1..=8).contains(&links.len())
                        && links.iter().all(|to| {
                            to.ends_with(".plan")
                                && matches!(by_id[owner(to)].role, "plan" | "code" | "test")
                        })
                })
            {
                errors.push(err("SWARM_INVALID_TARGETS", id, "plan"))
            }
        }
    }
    sort_layers(parents, &order, errors)
}
fn fragments(v: &V, nodes: &[Node<'_>], issues: &mut Vec<String>) -> Option<()> {
    let mut ids = BTreeSet::new();
    let mut used = BTreeSet::new();
    for pin in rows(v, "fragments")? {
        if !ids.insert(txt(pin, "id")?) {
            issues.push(err("DUPLICATE_SUBFLOW", "", ""))
        }
        for member in strings(pin, "members")? {
            if !nodes.iter().find(|n| n.id == member).is_some_and(|n| {
                matches!(
                    n.kind,
                    "Agent" | "Condition" | "Human" | "Settings" | "Retry" | "Merge"
                )
            }) {
                issues.push(err("SUBFLOW_MEMBER_CHANGED", member, ""))
            }
            if !used.insert(member) {
                issues.push(err("DUPLICATE_TASK", member, ""))
            }
        }
    }
    Some(())
}

pub(super) fn plan(v: &V) -> Option<V> {
    let nodes = rows(v, "nodes")?
        .iter()
        .map(Node::read)
        .collect::<Option<Vec<_>>>()?;
    if nodes.len() > 64 || rows(v, "edges")?.len() > 256 {
        return None;
    }
    let read = txt(v, "scope")? == "read_only";
    let applied = txt(v, "scope")? == "applicable";
    let stop = txt(v, "stopAt");
    let endpoint = nodes.iter().find(|n| Some(n.id) == stop);
    let check = nodes.iter().find(|n| n.kind == "Check");
    let unchecked = stop.is_some() && check.is_none();
    let mut errors = Vec::new();
    for (kind, needed) in [
        ("Input", true),
        ("Workspace", true),
        ("Check", !read && !unchecked),
        (
            "Approval",
            applied || endpoint.is_some_and(|n| n.kind == "Approval"),
        ),
        ("Apply", applied),
    ] {
        let mut it = nodes.iter().filter(|n| n.kind == kind);
        match (it.next(), it.next(), needed) {
            (Some(n), _, false) => errors.push(err("SCOPE_MISMATCH", n.id, "")),
            (None, _, true) => {
                errors.push(err(&format!("MISSING_{}", kind.to_uppercase()), "", ""))
            }
            (_, Some(n), true) => {
                errors.push(err(&format!("MULTIPLE_{}", kind.to_uppercase()), n.id, ""))
            }
            _ => {}
        }
    }
    fragments(v, &nodes, &mut errors)?;
    let layers = topology(v, &nodes, applied, &mut errors)?;
    let calls = nodes.iter().filter(|n| n.kind == "Agent").count();
    let authors: Vec<_> = nodes.iter().filter(|n| n.writer()).collect();
    let mut groups = BTreeMap::new();
    for n in &authors {
        let key = if n.group.is_empty() {
            ("role", n.id)
        } else {
            ("group", n.group)
        };
        let entry = groups.entry(key).or_insert((false, false));
        entry.0 |= n.role == "code";
        entry.1 |= n.role == "test";
    }
    let mut checks = 0;
    if calls == 0 {
        errors.push(err("AGENT_REQUIRED", "", ""))
    }
    if calls as i64 > v.get("maxCalls")?.num()? {
        errors.push(err("BUDGET_EXHAUSTED", "", ""))
    }
    if let Some(author) = authors.first()
        && read
    {
        errors.push(err("READ_ONLY", author.id, "role"))
    }
    if !read && !unchecked && !authors.iter().any(|n| n.role == "code") {
        errors.push(err("CODE_REQUIRED", check.map_or("", |n| n.id), "patches"))
    }
    if let Some(n) = check {
        let competing = yes(n.config, "compete");
        if !authors.is_empty() {
            checks = if competing { groups.len() } else { 1 }
        }
        let min = n.config.get("minSuccess").and_then(V::num);
        let required = yes(n.config, "requireTest");
        if competing && (groups.len() < 2 || groups.values().any(|&(c, t)| !c || required && !t)) {
            errors.push(err("COMPETITION_AUTHORS", n.id, "patches"))
        }
        if !competing && required && !authors.iter().any(|a| a.role == "test") {
            errors.push(err("TEST_AUTHOR_REQUIRED", n.id, "patches"))
        }
        let invalid_min = if competing {
            min.is_some_and(|m| m > groups.len() as i64)
        } else {
            min != Some(1)
        };
        if invalid_min {
            errors.push(err("INVALID_MINIMUM", n.id, "minSuccess"))
        }
    }
    let scope = super::scope::inspect(v, !read && !unchecked, &mut errors)?;
    if read && v.get("workspace").is_some_and(|w| yes(w, "operations")) {
        errors.push(err("READ_ONLY", txt(v.get("workspace")?, "id")?, "create"));
    }
    errors.sort();
    let mut ids: Vec<_> = nodes.iter().map(|n| n.id).collect();
    ids.sort();
    let mut wires = edges(v)?;
    wires.sort();
    Some(V::object([
        ("ids", names(ids)),
        (
            "wires",
            V::Arr(
                wires
                    .into_iter()
                    .map(|(from, to)| V::object([("from", from.into()), ("to", to.into())]))
                    .collect(),
            ),
        ),
        ("layers", layers),
        ("calls", calls.into()),
        ("workspaces", authors.len().into()),
        ("checks", checks.into()),
        ("issues", V::Arr(errors.into_iter().map(V::from).collect())),
        ("scope", scope),
    ]))
}
