use super::*;
use serde_json::Value;
use std::{
    path::Path,
    time::{SystemTime, UNIX_EPOCH},
};

const BAD_ROSTER: &str =
    "배정표를 확인하세요. 역할 종류·순서·상위 리드가 같은 팀에서만 사용 가능합니다.";
fn key_valid(s: &str) -> bool {
    s.len() == 20 && s.bytes().all(|b| b.is_ascii_digit())
}
fn clean(s: &str) -> bool {
    !s.chars().any(char::is_control)
        && !s.contains(['\\', '@'])
        && !["sk-", "ghp_", "Bearer ", "AIza", "github_pat_", "token="]
            .iter()
            .any(|p| s.contains(p))
}
fn shape(d: &Draft) -> Vec<Value> {
    let members = d
        .nodes
        .iter()
        .enumerate()
        .filter_map(|(i, n)| n.agent().then_some(i))
        .collect::<Vec<_>>();
    members
        .iter()
        .map(|&i| {
            let owner = parent(d, i).and_then(|p| members.iter().position(|&j| p == j));
            json!([d.nodes[i].kind, owner])
        })
        .collect()
}
fn serialize(d: &Draft, name: &str) -> Reply<String> {
    if name.trim().is_empty() || !graph::valid(name, 64) || !clean(name) || name.contains('/') {
        return Err("배정표 이름을 1~64자로 지정하세요.".into());
    }
    let mut entries = vec![];
    for n in d.nodes.iter().filter(|n| n.agent()) {
        if !clean(&n.model) {
            return Err(BAD_ROSTER.into());
        }
        entries.push(json!([n.provider, n.model]));
    }
    if entries.is_empty() {
        return Err(BAD_ROSTER.into());
    }
    Ok(json!({"version":1,"name":name,"shape":shape(d),"models":entries}).to_string())
}
fn apply(d: &Draft, record: &Value) -> Reply<Draft> {
    let models = record["models"].as_array().ok_or(BAD_ROSTER)?;
    let roles = shape(d);
    if record["version"] != 1 || record["shape"] != json!(roles) || models.len() != roles.len() {
        return Err(BAD_ROSTER.into());
    }
    let mut next = d.clone();
    for (n, entry) in next.nodes.iter_mut().filter(|n| n.agent()).zip(models) {
        let p = entry[0].as_str().ok_or(BAD_ROSTER)?;
        let m = entry[1].as_str().filter(|s| clean(s)).ok_or(BAD_ROSTER)?;
        if n.provider == p && n.model == m {
            continue;
        }
        if n.detail["modelMode"] == "inherit" || n.detail["modelMode"] == "empty" {
            return Err(format!("{} · 상속된 모델은 설정에서 변경하세요.", n.name));
        }
        n.provider = p.into();
        n.model = m.into();
        clear_snapshot(n);
    }
    next.validate()?;
    Ok(next)
}
fn load(dir: &Path, key: &str) -> Reply<Value> {
    if !key_valid(key) {
        return Err(BAD_ROSTER.into());
    }
    let value: Value = serde_json::from_str(&catalog::get(dir, &format!("{key}.ddteam"), 65536)?)
        .map_err(|_| BAD_ROSTER)?;
    if value["version"] != 1
        || !value["name"]
            .as_str()
            .is_some_and(|n| graph::valid(n, 64) && clean(n))
    {
        return Err(BAD_ROSTER.into());
    }
    Ok(value)
}
fn list(dir: &Path) -> Reply<Vec<(String, String)>> {
    catalog::ensure(dir)?;
    let mut entries = std::fs::read_dir(dir)
        .map_err(|_| BAD_ROSTER)?
        .flatten()
        .filter_map(|item| {
            let path = item.path();
            if path.extension()? != "ddteam" {
                return None;
            }
            let key = path.file_stem()?.to_str()?.to_string();
            key_valid(&key).then_some(key)
        })
        .collect::<Vec<_>>();
    entries.sort_by(|a, b| b.cmp(a));
    Ok(entries
        .into_iter()
        .take(100)
        .filter_map(|id| {
            let value = load(dir, &id).ok()?;
            Some((
                format!(
                    "{} · {} · {}",
                    value["name"].as_str()?,
                    value["models"].as_array()?.len(),
                    &id[14..]
                ),
                id,
            ))
        })
        .collect())
}
impl State {
    pub(super) fn roster_page(&self) -> Page {
        let mut q = Page::new(
            pair("팀 구성 · 모델 배정표", "Team model roster"),
            pair(
                "역할 순서, 상위 리드 관계, 제공사와 모델만 이 PC에 저장합니다. 동일한 팀 구조의 다른 초안에서 사용할 수 있습니다. 작업·폴더·자료·권한·과금 동의는 복사하지 않습니다.",
                "Save the role order, lead hierarchy and model assignments on this PC. Reuse them with the same team structure. Tasks, folders, materials, permissions and billing consent stay separate.",
            ),
        );
        q.body
            .push_str(&format!("\n\n{}", render(&self.draft, None)));
        q.entry(pair("새 배정표 이름", "New roster name"), 'e', "");
        q.btn(pair("현재 배정표 저장", "Save roster"), "sw.save");
        if !self.swarm.rosters.is_empty() {
            q.choice(
                pair("저장한 배정표", "Saved rosters"),
                "",
                &self.swarm.rosters,
            );
            q.btn(pair("적용 전 비교", "Compare before applying"), "sw.load");
        }
        q.btn(pair("팀으로", "Team"), "n35");
        q
    }
    pub(super) fn roster_action(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        let dir = catalog::folder()?;
        match cmd {
            "sw.roster" => {}
            "sw.save" if self.swarm.mode == Mode::Roster => {
                let text = serialize(&self.draft, args.first().ok_or(BAD_ROSTER)?.trim())?;
                let key = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map_err(|_| BAD_ROSTER)?
                    .as_nanos();
                catalog::put(&dir, &format!("{key:020}.ddteam"), &text)?;
            }
            "sw.load" if self.swarm.mode == Mode::Roster => {
                let key = args
                    .get(1)
                    .filter(|id| self.swarm.rosters.iter().any(|r| r.1 == **id))
                    .ok_or(BAD_ROSTER)?;
                let next = apply(&self.draft, &load(&dir, key)?)?;
                return self.preview_team(next);
            }
            _ => return Err(BAD_ROSTER.into()),
        }
        self.swarm.rosters = list(&dir)?;
        self.swarm.mode = Mode::Roster;
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn swarm_roster_restores_only_matching_model_assignments() {
        let mut d = Draft::default();
        d.nodes[3].task = "never captured task".into();
        d.files.push("never-captured.py".into());
        let text = serialize(&d, "Example").unwrap();
        assert!(!text.contains("never"));
        let stored = serde_json::from_str(&text).unwrap();
        let mut target = Draft::default();
        target.nodes[3].provider = "ollama".into();
        target.nodes[3].task = "preserve this task".into();
        let applied = apply(&target, &stored).unwrap();
        assert_eq!(applied.nodes[3].provider, d.nodes[3].provider);
        assert_eq!(applied.nodes[3].task, "preserve this task");
        set_parent(&mut target, 3, None).unwrap();
        assert!(apply(&target, &stored).is_err());
    }
}
