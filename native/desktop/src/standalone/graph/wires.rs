//! Typed ports. Each visible wire records the concrete endpoints selected by
//! the user, including negative routes and versioned subflow boundaries.
use super::*;
pub type Wire = (String, String);
type Port<'a> = (&'a str, &'a str, &'a str);
const WRITERS: &[&str] = &["code", "test"];
const ALL: &[&str] = &["plan", "code", "test", "review"];
const WORK: &[&str] = &["plan", "code", "test"];
type Route = (
    &'static [&'static str],
    &'static str,
    &'static [&'static str],
    &'static str,
);
const RULES: &[Route] = &[
    (&["input"], "request", WORK, "request"),
    (&["workspace"], "workspace", ALL, "workspace"),
    (&["plan"], "plan", WORK, "plan"),
    (WRITERS, "patch", WRITERS, "reference"),
    (WRITERS, "patch", &["check"], "patches"),
    (&["check"], "final", &["review"], "target"),
    (&["check"], "final", &["approval", "apply"], "final"),
    (&["check"], "finalChecks", &["approval", "apply"], "checks"),
    (&["review"], "findings", &["approval"], "reviews"),
    (&["plan"], "plan", &["approval"], "summary"),
    (&["approval"], "approval", &["apply"], "approval"),
    (&["input"], "request", &["condition"], "source"),
    (&["human"], "answer", &["condition"], "source"),
    (&["plan"], "plan", &["condition"], "source"),
    (WRITERS, "patch", &["condition"], "source"),
    (&["check"], "checks", &["condition"], "source"),
    (&["merge"], "results", &["condition"], "source"),
    (&["condition"], "yes", ALL, "when"),
    (&["condition"], "no", ALL, "when"),
    (&["condition"], "yes", &["retry"], "when"),
    (&["condition"], "no", &["retry"], "when"),
    (&["human"], "answer", ALL, "answer"),
    (&["human"], "answer", &["merge"], "items"),
    (&["input"], "request", &["merge"], "items"),
    (&["plan"], "plan", &["merge"], "items"),
    (&["review"], "findings", &["merge"], "items"),
    (&["merge"], "results", ALL, "results"),
    (&["settings"], "settings", ALL, "settings"),
    (&["plan"], "plan", &["retry"], "analysis"),
    (&["plan"], "plan", &["retry"], "replan"),
    (&["retry"], "policy", &["check"], "retry"),
    (&["input"], "request", &["review"], "target"),
    (&["plan"], "plan", &["review"], "target"),
    (WRITERS, "patch", &["review"], "target"),
    (&["check"], "candidate", &["review"], "target"),
    (&["check"], "checks", &["review"], "target"),
    (&["check"], "finalChecks", &["review"], "target"),
];
pub(super) fn id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_:".contains(&b))
}
impl Node {
    fn endpoints(&self, incoming: bool) -> Vec<Port<'_>> {
        if self.kind == "subflow" {
            let section = if incoming { "inputs" } else { "outputs" };
            let mut items: Vec<_> = self.detail[section]
                .as_object()
                .into_iter()
                .flatten()
                .filter_map(|(alias, val)| {
                    let (role, port) = val.as_str()?.split_once('.')?;
                    (id(alias) && id(role) && id(port)).then_some((alias.as_str(), role, port))
                })
                .collect();
            if incoming {
                items.push(("when", "code", "when"))
            }
            return items;
        }
        let role = if self.kind == "fanout" {
            self.detail["agents"][0]["config"]["role"]
                .as_str()
                .unwrap_or("")
        } else {
            &self.kind
        };
        let mut out = vec![];
        for &(from, output, to, input) in RULES {
            let (kinds, key) = if incoming {
                (to, input)
            } else {
                (from, output)
            };
            if kinds.contains(&role) && !out.iter().any(|&(name, _, _)| name == key) {
                out.push((key, role, key))
            }
        }
        out
    }
    pub fn ports(&self) -> (String, String) {
        let list = |input| {
            self.endpoints(input)
                .into_iter()
                .map(|(name, _, _)| name)
                .collect::<Vec<_>>()
                .join(" · ")
        };
        (list(true), list(false))
    }
}
impl Draft {
    pub fn compatible(&self, i: usize, j: usize) -> Result<Vec<Wire>> {
        if i == j {
            return Err("같은 노드로 연결할 수 없습니다. 반복은 노드 속성에서 설정하세요.");
        }
        let a = self.nodes.get(i).ok_or(BAD)?;
        let b = self.nodes.get(j).ok_or(BAD)?;
        let mut out = vec![];
        let targets = b.endpoints(true);
        for (left, from, src) in a.endpoints(false) {
            for &(right, to, dest) in &targets {
                if dest == "summary" && (a.kind != "plan" || a.detail["readOnly"] != true) {
                    continue;
                }
                if RULES.iter().any(|&(sources, key, targets, value)| {
                    sources.contains(&from) && key == src && targets.contains(&to) && dest == value
                }) {
                    out.push((left.to_owned(), right.to_owned()))
                }
            }
        }
        Ok(out)
    }
    #[cfg(test)]
    pub fn wire(&self, i: usize, j: usize) -> Result<Wire> {
        self.expanded_wire(i, j)?.into_iter().next().ok_or(BAD)
    }
    pub fn expanded_wire(&self, i: usize, j: usize) -> Result<Vec<Wire>> {
        if let Some(list) = self.wires.get(&(i, j)) {
            return Ok(list.clone());
        }
        let choices = self.compatible(i, j)?;
        if self.nodes[i].kind == "check"
            && matches!(self.nodes[j].kind.as_str(), "approval" | "apply")
        {
            return Ok(choices);
        }
        Ok(vec![
            choices
                .into_iter()
                .next()
                .ok_or("포트가 호환되지 않습니다.")?,
        ])
    }
    pub fn routes(&self) -> Vec<(usize, usize, Wire)> {
        self.edges
            .iter()
            .flat_map(|&(i, j)| {
                self.expanded_wire(i, j)
                    .unwrap_or_default()
                    .into_iter()
                    .map(move |wire| (i, j, wire))
            })
            .collect()
    }
    pub fn disconnect(&mut self, i: usize, j: usize, wire: &Wire) -> Result<()> {
        if !self.edges.contains(&(i, j)) {
            return Err(BAD);
        }
        let mut list = self.expanded_wire(i, j)?;
        let at = list
            .iter()
            .position(|w| w == wire)
            .ok_or("연결된 포트를 선택하세요.")?;
        list.remove(at);
        if list.is_empty() {
            self.toggle(i, j)?
        } else {
            self.wires.insert((i, j), list);
        }
        Ok(())
    }
    pub fn link(&mut self, i: usize, j: usize, wire: Wire) -> Result<()> {
        let choices = self.compatible(i, j)?;
        if !choices.contains(&wire) {
            return Err("호환되는 입출력 포트를 선택하세요.");
        }
        let exists = self.edges.contains(&(i, j));
        let block = self.nodes[i].kind == "subflow" || self.nodes[j].kind == "subflow";
        if !exists {
            if self.edges.len() >= 128 {
                return Err(BAD);
            }
            self.edges.push((i, j))
        }
        let mut list = if exists {
            self.expanded_wire(i, j)?
        } else {
            vec![]
        };
        if list.contains(&wire) {
            return Ok(());
        }
        // A condition may select only one side for a given when input.
        if wire.1 == "when" {
            list.retain(|w| w.1 != "when")
        }
        list.push(wire);
        if choices.len() > 1 || block {
            self.wires.insert((i, j), list);
        }
        Ok(())
    }
    pub(super) fn validate_wires(&self) -> Result<()> {
        if self.wires.keys().any(|pair| !self.edges.contains(pair)) {
            return Err(BAD);
        }
        let mut occupied = vec![];
        let mut count = 0;
        for (p, &(i, j)) in self.edges.iter().enumerate() {
            let options = self.compatible(i, j)?;
            let links = self.expanded_wire(i, j)?;
            count += links.len();
            if self.edges[..p].contains(&(i, j)) || links.is_empty() || count > 256 {
                return Err(BAD);
            }
            for (k, wire) in links.iter().enumerate() {
                if links[..k].contains(wire) || !options.contains(wire) {
                    return Err("연결 포트가 달라졌습니다. 연결을 해제한 뒤 설정하세요.");
                }
                if matches!(
                    wire.1.as_str(),
                    "when" | "source" | "analysis" | "replan" | "retry"
                ) {
                    let target = (j, wire.1.clone());
                    if occupied.contains(&target) {
                        return Err(
                            "이 포트는 입력을 하나만 받을 수 있습니다. 기존 연결을 먼저 해제하세요.",
                        );
                    }
                    occupied.push(target)
                }
            }
        }
        Ok(())
    }
    pub fn route_names(&self) -> Vec<(String, String)> {
        self.routes()
            .into_iter()
            .enumerate()
            .map(|(k, (i, j, (out, input)))| {
                (
                    format!(
                        "{} · {} → {} · {}",
                        self.nodes[i].name, out, self.nodes[j].name, input
                    ),
                    k.to_string(),
                )
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn visible_routes_match_export_and_prune_only_requested_pair() {
        let mut draft = Draft::default();
        let check = ("finalChecks".into(), "checks".into());
        let final_data = ("final".into(), "final".into());
        assert_eq!(
            draft.expanded_wire(5, 7).unwrap(),
            vec![final_data.clone(), check.clone()]
        );
        let assert_routes = |draft: &Draft| {
            let frame = draft.visual(5, &[], true);
            let values = frame.split('\t').collect::<Vec<_>>();
            let doc: Value = serde_json::from_str(&draft.json("").unwrap()).unwrap();
            let graph = doc["edges"].as_array().unwrap();
            assert_eq!(values[5], graph.len().to_string());
            let start = 6 + 7 * draft.nodes.len();
            let ports = start + 2 * graph.len();
            assert_eq!(values[ports], "ports");
            for (i, edge) in graph.iter().enumerate() {
                for (offset, k) in ["from", "to"].into_iter().enumerate() {
                    let cursor = 2 * i + offset;
                    assert_eq!(
                        edge[k],
                        format!("d{}.{}", values[start + cursor], values[ports + 1 + cursor])
                    );
                }
            }
        };
        assert_routes(&draft);
        draft.disconnect(5, 7, &check).unwrap();
        assert_eq!(draft.expanded_wire(5, 7).unwrap(), vec![final_data]);
        assert_routes(&draft);
        draft.link(5, 7, check).unwrap();
        assert_routes(&draft);
    }
}
