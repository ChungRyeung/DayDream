//! Recursively inline blocks before the final typed DAG validation. An inner
//! wire can only reference a sibling. Port maps are composed one level at a time.
use super::*;
use serde_json::json;

pub(super) fn flatten(doc: &mut Value, depth: usize) -> Result<()> {
    if depth > 3 {
        return Err("SUBFLOW_DEPTH".into());
    }
    let children = doc["nodes"].as_array_mut().ok_or(INLINE)?;
    if children.len() > MAX_NODES {
        return Err(LIMIT.into());
    }
    for n in &mut *children {
        if n["kind"] == "Subflow" {
            flatten(&mut n["config"], depth + 1)?
        }
    }
    if depth == 0
        || children
            .iter()
            .all(|n| n["kind"] != "Subflow" && n["kind"] != "FanOut")
    {
        return Ok(());
    }
    let mut spec: Inline = parse(doc)?;
    let mut edges = vec![];
    for e in &spec.edges {
        keys(e, &["from", "to"])?;
        edges.push(parse::<Edge>(e)?)
    }
    let mut exposed = edges.clone();
    for to in spec.inputs.values().flatten() {
        exposed.push(Edge {
            from: String::new(),
            to: to.clone(),
        })
    }
    for from in spec.outputs.values().flatten() {
        exposed.push(Edge {
            from: from.clone(),
            to: String::new(),
        })
    }
    let mut flat: Flow = parse(&json!({"schema":1,"name":"","nodes":[],"edges":[]}))?;
    let mut ports = BTreeMap::new();
    let mut seen = BTreeSet::new();
    for node in spec.nodes {
        node_keys(&node)?;
        let n: Node = parse(&node)?;
        if !valid_id(&n.id) || !seen.insert(n.id.clone()) {
            return Err(INLINE.into());
        }
        if matches!(n.kind.as_str(), "FanOut" | "Subflow") {
            ports.insert(n.id.clone(), block(&mut flat, &n, &exposed)?);
        } else {
            flat.nodes.push(n)
        }
    }
    for edge in edges {
        let outs = endpoints(&edge.from, &ports, false)?;
        let ins = endpoints(&edge.to, &ports, true)?;
        for from in outs {
            for to in &ins {
                append(&mut flat, from.clone(), to.clone())?
            }
        }
    }
    for (map, incoming) in [(&mut spec.inputs, true), (&mut spec.outputs, false)] {
        for refs in map.values_mut() {
            let mut expanded = vec![];
            for raw in &*refs {
                expanded.extend(endpoints(raw, &ports, incoming)?);
                if expanded.len() > 16 {
                    return Err(LIMIT.into());
                }
            }
            *refs = expanded
        }
    }
    *doc =
        json!({"nodes":flat.nodes,"edges":flat.edges,"inputs":spec.inputs,"outputs":spec.outputs});
    Ok(())
}
