//! The graph fixes every recipient. A model can suggest a single line of work
//! for each one. The PC operator may revise the sheet and must approve it.
use super::*;
use std::collections::BTreeMap;

const BAD: &str = "배정안에서 직접 연결된 노드마다 한 줄씩 확인하세요. 각 업무는 384자 이내입니다.";
fn task(text: &str) -> Result<&str> {
    if text.chars().count() > 384 || text.contains(['\n', '\t', '\u{2028}', '\u{2029}']) {
        return Err(BAD.into());
    }
    safe(text, SHORT).map(str::trim)
}
// A normal JSON map silently replaces duplicate keys, including escaped aliases.
#[derive(Default)]
struct Proposals(BTreeMap<String, String>);
impl<'de> Deserialize<'de> for Proposals {
    fn deserialize<D: serde::Deserializer<'de>>(de: D) -> std::result::Result<Self, D::Error> {
        struct Flat;
        impl<'de> serde::de::Visitor<'de> for Flat {
            type Value = Proposals;
            fn expecting(&self, fmt: &mut std::fmt::Formatter) -> std::fmt::Result {
                fmt.write_str("one assignment per child")
            }
            fn visit_map<A: serde::de::MapAccess<'de>>(
                self,
                mut items: A,
            ) -> std::result::Result<Proposals, A::Error> {
                let mut data = BTreeMap::new();
                while let Some((id, value)) = items.next_entry::<String, String>()? {
                    if data.insert(id, value).is_some() {
                        return Err(serde::de::Error::custom(BAD));
                    }
                }
                Ok(Proposals(data))
            }
        }
        de.deserialize_map(Flat)
    }
}
impl Record {
    fn visible_to(&self, i: usize, path: &str) -> bool {
        ["readPaths", "sendPaths"].iter().all(|key| {
            self.flow.nodes[i].config[*key]
                .as_array()
                .is_none_or(|list| list.is_empty() || list.iter().any(|v| v == path))
        })
    }
    pub(super) fn delegation_prompt(&self, i: usize, out: &mut String) {
        out.push_str("\nSuggest one concrete task and acceptance check for each direct child below. Use one line per task (384 characters maximum), no commands, no permission changes. The PC operator reviews every suggestion. Never call another model.\n");
        let mut shape = BTreeMap::new();
        let selected = self
            .flow
            .files()
            .map(|(_, paths)| paths)
            .unwrap_or_default();
        for child in self.children(i) {
            let n = &self.flow.nodes[child];
            out.push_str(&format!("{} ({})\n", n.id, n.role()));
            if n.role() != "plan"
                && n.config["readOnly"] != true
                && let Some(paths) = n.config["paths"].as_array()
            {
                let hints = paths
                    .iter()
                    .filter_map(|p| p.as_str())
                    .filter(|p| self.visible_to(i, p) && self.visible_to(child, p))
                    .filter(|p| selected.iter().any(|item| item == p))
                    .collect::<Vec<_>>();
                if !hints.is_empty() {
                    out.push_str(&format!(
                        "Visible path hints only (no permission grant): {}\n",
                        serde_json::json!(hints)
                    ))
                }
            }
            shape.insert(&n.id, "task and acceptance check");
        }
        if shape.len() <= 8 {
            out.push_str(&format!(
                "Return just this JSON object, only the listed IDs once, no Markdown:\n{}\n",
                serde_json::json!(shape)
            ))
        }
    }
    fn suggestions(&self, children: &[usize], raw: &str) -> Result<Proposals> {
        safe(raw, 16384)?;
        let mut data = serde_json::from_str::<Proposals>(raw).map_err(|_| BAD)?.0;
        if data.len() == 1
            && data.contains_key("summary")
            && !children.iter().any(|&j| self.flow.nodes[j].id == "summary")
        {
            data = serde_json::from_str::<Proposals>(&data["summary"])
                .map_err(|_| BAD)?
                .0;
        }
        if data.len() != children.len() {
            return Err(BAD.into());
        }
        for &j in children {
            task(data.get(&self.flow.nodes[j].id).ok_or(BAD)?)?;
        }
        Ok(Proposals(data))
    }
    fn fixed_children(&self, i: usize) -> Result<Vec<usize>> {
        let children = self.children(i);
        if !self.is_lead(i)
            || !matches!(
                self.steps[i].state.as_str(),
                "ready" | "running" | "waiting"
            )
            || !(1..=8).contains(&children.len())
            || children
                .iter()
                .any(|&j| self.steps[j].state != "queued" || self.isolated(i, j))
        {
            return Err(
                "직속 업무가 1~8개인 계획 리더에서 배정 대기 중일 때 사용할 수 있습니다.".into(),
            );
        }
        Ok(children)
    }
    pub(super) fn sheet(&self, i: usize, raw: Option<&str>) -> Result<String> {
        let children = self.fixed_children(i)?;
        // A suggestion can paraphrase the lead's files. If the lead can see
        // anything a recipient cannot, require manually authored instructions.
        let common = self.flow.files()?.1.iter().all(|path| {
            !self.visible_to(i, path) || children.iter().all(|&j| self.visible_to(j, path))
        });
        let proposed = if let Some(text) = raw {
            if !common {
                return Err("담당자마다 파일 권한이 달라 제안을 가져올 수 없습니다. 업무를 직접 입력하세요.".into());
            }
            Some(self.suggestions(&children, text)?)
        } else if common
            && self.steps[i].state == "waiting"
            && !self
                .team
                .briefs
                .iter()
                .any(|b| b.source == i && b.assignment)
        {
            self.suggestions(&children, &self.steps[i].log).ok()
        } else {
            None
        };
        let mut out = format!(
            "{}\t{}",
            self.team.revision,
            if proposed.is_some() {
                "suggested"
            } else if !common {
                "restricted"
            } else {
                "manual"
            }
        );
        for j in children {
            let id = &self.flow.nodes[j].id;
            let default = match &proposed {
                Some(draft) => draft.0[id].as_str(),
                None => self.brief(i, j).unwrap_or(""),
            };
            out.push_str(&format!(
                "\n{id}\t{}\t{}",
                self.steps[j].attempt,
                one(default)
            ))
        }
        Ok(out)
    }
}
impl Run {
    pub(super) fn distribute(&mut self, i: usize, packet: &str) -> Result<()> {
        let r = &mut self.record;
        let children = r.fixed_children(i)?;
        let mut rows = packet.split('\n');
        if rows.next().and_then(|s| s.parse::<u64>().ok()) != Some(r.team.revision) {
            return Err("TEAM_CHANGED".into());
        }
        let mut approved = vec![];
        for j in children {
            let mut row = rows.next().ok_or(BAD)?.splitn(3, '\t');
            if row.next() != Some(&r.flow.nodes[j].id) || row.next() != Some(&r.steps[j].attempt) {
                return Err("STALE_ATTEMPT".into());
            }
            approved.push(Brief {
                source: i,
                target: j,
                assignment: true,
                text: task(row.next().ok_or(BAD)?)?.to_owned(),
            });
        }
        if rows.next().is_some() {
            return Err(BAD.into());
        }
        let keep = |b: &Brief| b.source != i || !b.assignment;
        if r.team.briefs.iter().filter(|b| keep(b)).count() + approved.len() > 128 {
            return Err("TEAM_BRIEF_LIMIT".into());
        }
        r.team.briefs.retain(keep);
        for b in approved {
            self.quotes.remove(&b.target);
            r.team.log(
                "assign",
                &r.flow.nodes[i].id,
                &r.flow.nodes[b.target].id,
                &b.text,
                &r.steps[i].attempt,
            );
            r.team.briefs.push(b);
        }
        Ok(())
    }
}
