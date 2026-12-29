//! Collapse an already wired selection into an immutable local subflow version.
//! Only the fragment and its public ports are saved. No project or run data.
use super::*;
use std::collections::{BTreeMap, BTreeSet};

type Links = Vec<((usize, usize), graph::Wire)>;

pub(super) struct Capture {
    pub body: Value,
    links: Links,
}
fn endpoint(role: &str, node: &Value, port: &str) -> String {
    let k = match role {
        "Agent" => node["config"]["role"].as_str().unwrap_or_default(),
        "FanOut" => node["config"]["agents"][0]["config"]["role"]
            .as_str()
            .unwrap_or_default(),
        _ => role,
    };
    format!("{}.{}", k.to_ascii_lowercase(), port)
}
fn boundary(body: &Value, section: &str, draft: Option<&Draft>) -> Result<Value> {
    let mut index = json!({});
    for (alias, list) in body[section].as_object().ok_or(BAD)? {
        let refs = list.as_array().filter(|v| !v.is_empty()).ok_or(BAD)?;
        for raw in refs {
            let (id, port) = raw.as_str().and_then(|s| s.split_once('.')).ok_or(BAD)?;
            let n = body["nodes"]
                .as_array()
                .ok_or(BAD)?
                .iter()
                .find(|n| n["id"] == id)
                .ok_or(BAD)?;
            let field = if n["kind"] == "Subflow" {
                // During collapse the draft already has the typed interface
                // of the pinned child. Keep that cache out of stored JSON.
                let d = draft.ok_or(BAD)?;
                let child = (0..d.nodes.len())
                    .find(|&i| d.node_id(i) == id)
                    .ok_or(BAD)?;
                let detail = &d.nodes[child].detail;
                if detail.get("embedded").unwrap_or(&detail["pin"]) != &n["config"] {
                    return Err(BAD);
                }
                detail[section][port].as_str().ok_or(BAD)?.to_owned()
            } else {
                endpoint(n["kind"].as_str().ok_or(BAD)?, n, port)
            };
            if index.get(alias).is_none() {
                index[alias] = field.into()
            }
        }
    }
    Ok(index)
}
pub(super) fn block(pin: &Value, body: &Value, pos: (i32, i32)) -> Result<Node> {
    make_block(pin, body, pos, None)
}
// Only the exposed roles are needed for the launch screen. Do not duplicate
// prompts or resource contents into the editor's presentation cache.
fn members(body: &Value, draft: Option<&Draft>) -> Result<Vec<Value>> {
    let mut list = vec![];
    for n in body["nodes"].as_array().ok_or(BAD)? {
        let mut add = |a: &Value| {
            let c = &a["config"];
            list.push(json!({"id":a["id"],"label":a["label"],"config":{
                "provider":c["provider"],"model":c["model"],"role":c["role"]
            }}));
        };
        match n["kind"].as_str() {
            Some("Agent") => add(n),
            Some("FanOut") => n["config"]["agents"]
                .as_array()
                .ok_or(BAD)?
                .iter()
                .for_each(add),
            Some("Subflow") => {
                let d = draft.ok_or(BAD)?;
                let i = (0..d.nodes.len())
                    .find(|&i| n["id"] == d.node_id(i))
                    .ok_or(BAD)?;
                if let Some(children) = d.nodes[i].detail["members"].as_array() {
                    list.extend(children.iter().cloned());
                }
            }
            _ => {}
        }
        if list.len() > 48 {
            return Err(BAD);
        }
    }
    Ok(list)
}
// Preserve the original inline specification, including the inner versions.
// Only its exported sockets are resolved for canvas rendering.
pub(super) fn embedded(spec: &Value, flat: &Value) -> Result<Value> {
    Ok(
        json!({"embedded":spec,"members":members(flat,None)?,"inputs":boundary(flat,"inputs",None)?,"outputs":boundary(flat,"outputs",None)?}),
    )
}
fn make_block(pin: &Value, body: &Value, pos: (i32, i32), draft: Option<&Draft>) -> Result<Node> {
    let mut node = Node::new("subflow", pos.0, pos.1)?;
    node.name = pin["name"].as_str().ok_or(BAD)?.into();
    node.detail = json!({"pin":pin,"members":members(body,draft)?,"inputs":boundary(body,"inputs",draft)?,"outputs":boundary(body,"outputs",draft)?});
    Ok(node)
}
fn expose(section: &mut Value, key: &str, value: &str) -> String {
    for i in 0..=256 {
        let name = if i == 0 {
            key.to_string()
        } else {
            format!("{key}{i}")
        };
        if section.get(&name).is_none() {
            section[&name] = json!([value]);
            return name;
        }
        if section[&name] == json!([value]) {
            return name;
        }
    }
    unreachable!("the validated graph has <=256 edges")
}
impl Draft {
    pub(super) fn capture(&self, selection: &[usize]) -> Result<Capture> {
        let selected = selection.iter().copied().collect::<BTreeSet<_>>();
        if selected.is_empty() || selected.len() > 16 {
            return Err("캔버스에서 1~16개 노드를 선택하세요.");
        }
        let spec: Value = serde_json::from_str(&self.json("")?).map_err(|_| BAD)?;
        let mut nodes = vec![];
        let mut x = i32::MAX;
        let mut y = i32::MAX;
        for &i in &selected {
            let n = self.nodes.get(i).ok_or(BAD)?;
            if !(n.agent()
                || matches!(
                    n.kind.as_str(),
                    "condition" | "human" | "merge" | "settings" | "fanout" | "subflow"
                ))
                || n.detail.get("answer").is_some()
            {
                return Err(
                    "에이전트, 분기, 실행 중 질문, 병렬 팀, 병합, 공통 설정, 하위 흐름만 함께 저장하세요.",
                );
            }
            x = x.min(n.x);
            y = y.min(n.y);
            nodes.push(spec["nodes"][i].clone())
        }
        for n in &mut nodes {
            n["x"] = (n["x"].as_i64().ok_or(BAD)? - i64::from(x)).into();
            n["y"] = (n["y"].as_i64().ok_or(BAD)? - i64::from(y)).into();
        }
        let (mut inputs, mut outputs) = (json!({}), json!({}));
        let mut edges = vec![];
        let mut links = Links::new();
        for (a, b, (from, to)) in self.routes() {
            let source = format!("{}.{from}", self.node_id(a));
            let dest = format!("{}.{to}", self.node_id(b));
            let (pair, wire) = match (selected.contains(&a), selected.contains(&b)) {
                (true, true) => {
                    edges.push(json!({"from":source,"to":dest}));
                    continue;
                }
                (false, true) => {
                    if to == "when" {
                        return Err("분기 조건 노드도 함께 선택하거나 when 연결을 해제하세요.");
                    }
                    ((a, usize::MAX), (from, expose(&mut inputs, &to, &dest)))
                }
                (true, false) => ((usize::MAX, b), (expose(&mut outputs, &from, &source), to)),
                _ => continue,
            };
            links.push((pair, wire));
        }
        if outputs == json!({}) {
            return Err("선택 영역에서 밖으로 나가는 연결을 먼저 만드세요.");
        }
        Ok(Capture {
            body: json!({"nodes":nodes,"edges":edges,"inputs":inputs,"outputs":outputs}),
            links,
        })
    }
    pub(super) fn collapse(
        &self,
        selection: &[usize],
        bundle: &Capture,
        pin: &Value,
    ) -> Result<Self> {
        let mut next = self.clone();
        let idxs = selection.iter().copied().collect::<BTreeSet<_>>();
        let mut remap = BTreeMap::new();
        let mut anchor = (i32::MAX, i32::MAX);
        for (i, node) in self.nodes.iter().enumerate() {
            if idxs.contains(&i) {
                anchor.0 = anchor.0.min(node.x);
                anchor.1 = anchor.1.min(node.y);
            } else {
                remap.insert(i, remap.len());
            }
        }
        for i in idxs.into_iter().rev() {
            next.remove(i)?
        }
        let j = next.nodes.len();
        remap.insert(usize::MAX, j);
        next.nodes
            .push(make_block(pin, &bundle.body, anchor, Some(self))?);
        for ((a, b), wire) in &bundle.links {
            next.link(remap[a], remap[b], wire.clone())?
        }
        next.validate()?;
        next.order()?;
        Ok(next)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recapture_preserves_pinned_child_and_typed_wires() {
        let mut draft = Draft::default();
        draft.files.push("app.mjs".into());
        let pin = json!({"name":"내부","version":2,"digest":"a".repeat(64)});
        let parent = json!({"name":"외부","version":1,"digest":"b".repeat(64)});
        let selected = [2, 3, 4];
        let inner = draft.capture(&selected).unwrap();
        let folded = draft.collapse(&selected, &inner, &pin).unwrap();
        let child = folded.nodes.len() - 1;
        let outer = folded.capture(&[child]).unwrap();
        assert_eq!(outer.body["nodes"][0]["config"], pin);
        let combined = folded.collapse(&[child], &outer, &parent).unwrap();
        assert_eq!(combined.nodes[child].detail["pin"], parent);
        for key in ["inputs", "outputs"] {
            assert_eq!(
                combined.nodes[child].detail[key],
                folded.nodes[child].detail[key]
            );
        }
        assert_eq!(
            combined.expanded_wire(1, child).unwrap(),
            folded.expanded_wire(1, child).unwrap()
        );
        assert_eq!(
            combined.expanded_wire(child, 2).unwrap(),
            folded.expanded_wire(child, 2).unwrap()
        );
        let out: Value = serde_json::from_str(&combined.json("").unwrap()).unwrap();
        assert_eq!(out["nodes"][child]["config"], parent);
        let mut broken = folded;
        broken.nodes[child].detail["inputs"] = json!({});
        assert!(broken.collapse(&[child], &outer, &parent).is_err());
    }
    #[test]
    fn versioned_block_retains_external_ports_and_validates_after_resolution() {
        let mut draft = Draft::default();
        draft.files.push("app.mjs".into());
        let pin = json!({"name":"리뷰 준비","version":2,"digest":"1".repeat(64)});
        for selected in [vec![2], vec![2, 3, 4]] {
            let capture = draft.capture(&selected).unwrap();
            let folded = draft.collapse(&selected, &capture, &pin).unwrap();
            let block_idx = folded.nodes.len() - 1;
            if selected.len() == 3 {
                let routes = folded.expanded_wire(1, block_idx).unwrap();
                assert_eq!(routes.len(), 3);
                assert_eq!(folded.expanded_wire(block_idx, 2).unwrap().len(), 2);
                let (_, copy) = Draft::from_document(&folded.json("").unwrap(), |_| {
                    Ok(folded.nodes[block_idx].detail.clone())
                })
                .unwrap();
                assert_eq!(copy.expanded_wire(1, block_idx).unwrap(), routes);
                let mut partial = copy.clone();
                partial.disconnect(1, block_idx, &routes[1]).unwrap();
                assert_eq!(
                    partial.expanded_wire(1, block_idx).unwrap(),
                    [routes[0].clone(), routes[2].clone()]
                );
            }
            let mut out: Value = serde_json::from_str(&folded.json("").unwrap()).unwrap();
            let config = &mut out["nodes"][folded.nodes.len() - 1]["config"];
            assert_eq!(*config, pin);
            *config = capture.body;
            dd_host::validate_canvas(&out.to_string()).unwrap();
        }
        assert!(draft.capture(&[1, 2]).is_err());
    }
}
