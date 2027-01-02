//! Private project decisions. Cards describe work; they never dispatch jobs,
//! answer a pending model, edit a source file or grant provider permissions.
use super::*;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
const INVALID: &str = "BOARD_INVALID";
const BLOCK: &str = "BOARD_BLOCKED";
const STALE: &str = "BOARD_STALE";
const LINK: &str = "BOARD_LINK_INVALID";
const MAX: usize = 160;
#[cfg(test)]
pub(crate) fn exercise(core: &Core, project: &Path, run: &str) {
    let p = project.to_str().unwrap();
    let call =
        |args: &[&str]| -> Value { serde_json::from_str(&core.decisions(args).unwrap()).unwrap() };
    let rev = |v: &Value| v["revision"].as_str().unwrap().to_owned();
    let empty = call(&["view", p]);
    let mut card = json!({"kind":"topic","stage":"open","title":"Use Rust","owner":"Owner","body":"private notes","criteria":"Parity","question":"ready?"});
    let board = call(&["put", p, &rev(&empty), &card.to_string()]);
    assert_eq!(
        core.decisions(&["put", p, &rev(&empty), &card.to_string()])
            .unwrap_err(),
        STALE
    );
    let first = board["selected"].as_str().unwrap();
    let child = json!({"kind":"ticket","stage":"open","title":"Implement","links":[{"run":run}],"depends":[{"id":first,"gate":"decision"}]});
    let with_child = call(&["put", p, &rev(&board), &child.to_string()]);
    assert_eq!(with_child["cards"][0]["card"]["localOnly"], true);
    assert!(
        !with_child["cards"][0]["blocked"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    card["id"] = json!(first);
    card["stage"] = json!("done");
    card["decision"] = json!("Stay native");
    assert_eq!(
        core.decisions(&["put", p, &rev(&with_child), &card.to_string()])
            .unwrap_err(),
        BLOCK
    );
    card["answer"] = json!("yes");
    card["depends"] = json!([{"id":with_child["selected"],"gate":"decision"}]);
    assert_eq!(
        core.decisions(&["put", p, &rev(&with_child), &card.to_string()])
            .unwrap_err(),
        "BOARD_CYCLE"
    );
    card["depends"] = json!([]);
    let ready = call(&["put", p, &rev(&with_child), &card.to_string()]);
    assert_eq!(ready["cards"][0]["blocked"], json!([]));
    let file = core.decisions(&["export", p, &rev(&ready), first]).unwrap();
    let md = fs::read_to_string(file).unwrap();
    assert!(md.contains("Stay native") && !md.contains("private notes") && !md.contains("ready?"));
    let pinned = call(&["pin", p, &rev(&ready), first, "code", "24"]);
    let key = pinned["cards"][1]["pin"].as_str().unwrap();
    let pin = resources::memory::resolve(&core.dir, project, key).unwrap();
    assert!(pin.check_role("code").is_ok() && pin.check_role("review").is_err());
    assert!(resources::memory::resolve(&core.dir, project.parent().unwrap(), key).is_err());
    call(&["unpin", p, &rev(&pinned), first]);
    assert!(resources::memory::resolve(&core.dir, project, key).is_err());
}

#[derive(Clone, Deserialize, Serialize, Default)]
#[serde(default, deny_unknown_fields, rename_all = "camelCase")]
struct Card {
    id: String,
    kind: String,
    stage: String,
    title: String,
    owner: String,
    body: String,
    criteria: String,
    decision: String,
    reason: String,
    question: String,
    answer: String,
    local_only: bool,
    links: Vec<Link>,
    depends: Vec<Dependency>,
    references: Vec<String>,
}
#[derive(Clone, Deserialize, Serialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(default, deny_unknown_fields)]
#[derive(Default)]
struct Link {
    run: String,
    role: String,
    attempt: String,
}
#[derive(Clone, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
#[derive(Default)]
struct Dependency {
    id: String,
    gate: String,
    run: String,
    proof: String,
}
#[derive(Default, Deserialize, Serialize)]
struct Entry {
    card: Card,
    history: Vec<Value>,
    updated: u64,
    pin: String,
    roles: Vec<String>,
    expires: u64,
    proof: String,
}
#[derive(Default, Deserialize, Serialize)]
struct Board {
    rows: Vec<Entry>,
    revision: u64,
}
#[derive(Deserialize)]
struct Evidence {
    flow: Flow,
    state: String,
    #[serde(default)]
    checked: String,
    #[serde(default)]
    bot: String,
    steps: Vec<Step>,
}
#[derive(Deserialize)]
struct Step {
    state: String,
    attempt: String,
}
#[derive(Default)]
struct Access {
    runs: BTreeMap<String, Evidence>,
    denied: BTreeSet<String>,
}
fn digest(value: &[u8]) -> Result<String> {
    dd_owner::ntfs::digest(value).map_err(|_| INVALID.into())
}
fn valid_id(s: &str) -> bool {
    s.len() == 32 && s.bytes().all(|b| b.is_ascii_hexdigit())
}
fn safe(s: &str, limit: usize) -> bool {
    s.encode_utf16().count() <= limit
        && !dd_pty::looks_secret(s)
        && !s.chars().any(|c| {
            c.is_control() && !matches!(c, '\n' | '\t' | '\r')
                || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
}
fn store(base: &Path, project: &Path) -> Result<PathBuf> {
    if !project.is_absolute() || !project.is_dir() {
        return Err("NO_PROJECT".into());
    }
    let _guard =
        dd_owner::ntfs::pin_parent(project.join("daydream-board").to_str().ok_or(INVALID)?)
            .map_err(|_| INVALID)?;
    let key = digest(project.to_str().ok_or(INVALID)?.as_bytes())?;
    Ok(base.join(format!("board-{key}.json")))
}
fn load(path: &Path) -> Result<Board> {
    if !path.try_exists().map_err(|_| INVALID)? {
        return Ok(Board::default());
    }
    let b: Board = read_json(path)?;
    if b.rows.len() > MAX || b.rows.iter().any(|r| !valid_id(&r.card.id)) {
        return Err(INVALID.into());
    }
    Ok(b)
}
impl Access {
    fn memory_proof(&self, board: &Board, id: &str) -> Result<String> {
        let mut pending = vec![id.to_owned()];
        let mut seen = BTreeSet::new();
        let mut data = vec![];
        while let Some(key) = pending.pop() {
            if !seen.insert(key.clone()) {
                continue;
            }
            let card = &board.row(&key)?.card;
            pending.extend(card.depends.iter().map(|d| d.id.clone()));
            data.push(json!(card));
            for link in &card.links {
                let e = self.find(link)?;
                data.push(json!([
                    e.state,
                    e.checked,
                    e.steps
                        .iter()
                        .map(|s| (&s.state, &s.attempt))
                        .collect::<Vec<_>>()
                ]));
            }
        }
        digest(json!(data).to_string().as_bytes())
    }
    fn read(base: &Path, project: &Path, board: &Board, extra: &[Link]) -> Self {
        let mut a = Self::default();
        let mut seen = BTreeSet::new();
        for l in board
            .rows
            .iter()
            .flat_map(|r| r.card.links.iter())
            .chain(extra)
        {
            if !valid_id(&l.run) || !seen.insert(&l.run) {
                continue;
            }
            let path = base.join(&l.run).join("run.json");
            let guard = path
                .to_str()
                .and_then(|s| dd_owner::ntfs::pin_parent(s).ok());
            if guard.is_none() {
                continue;
            }
            if let Ok(e) = read_json::<Evidence>(&path)
                && e.flow.nodes.len() == e.steps.len()
                && e.flow.files().is_ok_and(|f| f.0 == project)
            {
                a.runs.insert(l.run.clone(), e);
            }
        }
        a
    }
    fn find(&self, l: &Link) -> Result<&Evidence> {
        let ev = self.runs.get(&l.run).ok_or(LINK)?;
        if self.denied.contains(&l.run) {
            return Err(LINK.into());
        }
        if l.role.is_empty() {
            if !l.attempt.is_empty() {
                return Err(LINK.into());
            }
        } else {
            let i = ev.flow.idx(&l.role).map_err(|_| LINK)?;
            if ev.flow.nodes[i].kind != "Agent" || ev.steps[i].attempt != l.attempt {
                return Err(LINK.into());
            }
        }
        Ok(ev)
    }
    fn revision(&self, board: &Board) -> Result<String> {
        let mut image = json!([board.revision]);
        for row in &board.rows {
            for l in &row.card.links {
                let data = self.find(l).ok().map(|e| {
                    json!([
                        l,
                        e.state,
                        e.checked,
                        e.steps
                            .iter()
                            .map(|s| (&s.state, &s.attempt))
                            .collect::<Vec<_>>()
                    ])
                });
                image.as_array_mut().ok_or(INVALID)?.push(json!(data));
            }
        }
        digest(image.to_string().as_bytes())
    }
    fn gate(&self, dep: &Dependency, c: &Card) -> bool {
        if dep.gate == "decision" {
            return c.stage == "done" && !c.decision.trim().is_empty();
        }
        let Some(e) = c
            .links
            .iter()
            .find(|l| l.run == dep.run)
            .and_then(|l| self.find(l).ok())
        else {
            return false;
        };
        if e.checked.is_empty()
            || !dep.proof.is_empty() && dep.proof != e.checked
            || matches!(
                e.state.as_str(),
                "cancelled" | "failed" | "undone" | "restored" | "recovery_required"
            )
        {
            return false;
        }
        match dep.gate.as_str() {
            "checked" => true,
            "reviewed" => {
                let required = e
                    .flow
                    .nodes
                    .iter()
                    .zip(&e.steps)
                    .filter(|(n, _)| n.role() == "review" && n.config["required"] != false)
                    .collect::<Vec<_>>();
                !required.is_empty()
                    && required.iter().all(|(_, s)| s.state == "done")
                    && matches!(e.state.as_str(), "review" | "applied" | "completed")
            }
            "applied" => e.state == "applied",
            _ => false,
        }
    }
    fn status(&self, board: &Board) -> Result<BTreeMap<String, Vec<String>>> {
        let mut map = BTreeMap::new();
        let mut left = board.rows.iter().collect::<Vec<_>>();
        while !left.is_empty() {
            let i = left
                .iter()
                .position(|r| r.card.depends.iter().all(|d| map.contains_key(&d.id)))
                .ok_or("BOARD_CYCLE")?;
            let c = &left.remove(i).card;
            let mut blocked = vec![];
            if c.stage == "dropped" {
                blocked.push("dropped".into())
            }
            if !c.question.is_empty() && c.answer.trim().is_empty() {
                blocked.push("question".into());
            }
            for l in &c.links {
                if self.find(l).is_err() {
                    blocked.push(format!("stale · {}", l.run));
                }
            }
            for dep in &c.depends {
                let p = &board.row(&dep.id)?.card;
                if !map.get(&dep.id).is_some_and(Vec::is_empty) || !self.gate(dep, p) {
                    blocked.push(format!("{} · {}", dep.gate, p.title));
                }
            }
            map.insert(c.id.clone(), blocked);
        }
        Ok(map)
    }
}
impl Board {
    fn row(&self, id: &str) -> Result<&Entry> {
        self.rows
            .iter()
            .find(|r| r.card.id == id)
            .ok_or("BOARD_REFERENCE".into())
    }
    fn validate(&self, c: &mut Card, access: &Access) -> Result<()> {
        if !matches!(c.kind.as_str(), "topic" | "ticket")
            || !matches!(
                c.stage.as_str(),
                "open" | "research" | "doing" | "confirm" | "done" | "dropped"
            )
            || c.title.trim().is_empty()
            || c.links.len() > 12
            || c.references.len() > 16
            || c.depends.len() > 16
            || ![
                (&c.title, 96),
                (&c.owner, 80),
                (&c.body, 1800),
                (&c.criteria, 1000),
                (&c.decision, 1200),
                (&c.reason, 900),
                (&c.question, 400),
                (&c.answer, 800),
            ]
            .iter()
            .all(|(v, n)| safe(v, *n))
        {
            return Err(INVALID.into());
        }
        if c.stage == "done" && c.decision.trim().is_empty() {
            return Err("BOARD_DECISION_REQUIRED".into());
        }
        let mut seen = BTreeSet::new();
        for r in &c.references {
            if r == &c.id || !seen.insert(r) {
                return Err("BOARD_REFERENCE".into());
            }
            c.local_only |= self.row(r)?.card.local_only;
        }
        for dep in &mut c.depends {
            if dep.id == c.id
                || !seen.insert(&dep.id)
                || !matches!(
                    dep.gate.as_str(),
                    "decision" | "checked" | "reviewed" | "applied"
                )
            {
                return Err("BOARD_CYCLE".into());
            }
            let parent = &self.row(&dep.id)?.card;
            c.local_only |= parent.local_only;
            if dep.gate != "decision" {
                let source = parent
                    .links
                    .iter()
                    .find(|l| l.run == dep.run)
                    .ok_or("BOARD_REFERENCE")?;
                let proof = &access.find(source)?.checked;
                if !dep.proof.is_empty() && &dep.proof != proof {
                    return Err("BOARD_EVIDENCE_CHANGED".into());
                }
                dep.proof = proof.clone();
            } else if !dep.run.is_empty() || !dep.proof.is_empty() {
                return Err(INVALID.into());
            }
        }
        let mut links = BTreeSet::new();
        for l in &c.links {
            if !links.insert(l) {
                return Err(LINK.into());
            }
            let e = access.find(l)?;
            c.local_only |= e.flow.local_only || e.flow.has_resources() || !e.bot.is_empty();
        }
        Ok(())
    }
    fn put(&mut self, mut card: Card, access: &Access) -> Result<String> {
        self.validate(&mut card, access)?;
        if card.id.is_empty() {
            if self.rows.len() >= MAX {
                return Err("BOARD_LIMIT".into());
            }
            card.id = nonce()?;
            self.rows.push(Entry::default());
        }
        let id = card.id.clone();
        let row = self
            .rows
            .iter_mut()
            .find(|r| r.card.id == id || r.card.id.is_empty())
            .ok_or("BOARD_REFERENCE")?;
        if !row.card.id.is_empty() {
            let old = &row.card;
            card.local_only |= old.local_only;
            row.history.push(json!({"at":row.updated,"title":old.title,"stage":old.stage,"decision":old.decision,"reason":old.reason,"answer":old.answer}));
            if row.history.len() > 12 {
                row.history.remove(0);
            }
        }
        row.updated = epoch();
        row.pin.clear();
        row.card = card;
        let status = access.status(self)?;
        if !status[&id].is_empty()
            && matches!(
                self.row(&id)?.card.stage.as_str(),
                "doing" | "confirm" | "done"
            )
        {
            return Err(BLOCK.into());
        }
        // A changed upstream decision revokes dependent memory snapshots.
        let mut changed = BTreeSet::from([id.clone()]);
        loop {
            let before = changed.len();
            for row in &mut self.rows {
                if row.card.depends.iter().any(|d| changed.contains(&d.id)) {
                    row.pin.clear();
                    changed.insert(row.card.id.clone());
                }
            }
            if changed.len() == before {
                break;
            }
        }
        Ok(id)
    }
}
fn markdown(c: &Card) -> String {
    let safe = |s: &str| {
        s.lines()
            .map(|s| format!("    {s}"))
            .collect::<Vec<_>>()
            .join("\n")
    };
    let mut text = format!(
        "# 결정 기록\n\n{}\n\n## 결론\n\n{}\n",
        safe(&c.title),
        safe(&c.decision)
    );
    if !c.criteria.is_empty() {
        text.push_str(&format!("\n## 완료 조건\n\n{}\n", safe(&c.criteria)));
    }
    text
}
impl Core {
    pub(super) fn decisions(&self, args: &[&str]) -> Result<String> {
        let [op, project, rest @ ..] = args else {
            return Err(INVALID.into());
        };
        let project = Path::new(project);
        let path = store(&self.dir, project)?;
        let mut board = load(&path)?;
        let input = if let ("put", [_, raw]) = (*op, rest) {
            if raw.len() > 32768 {
                return Err(INVALID.into());
            }
            Some(serde_json::from_str::<Card>(raw).map_err(|_| INVALID)?)
        } else {
            None
        };
        let mut access = Access::read(
            &self.dir,
            project,
            &board,
            input.as_ref().map_or(&[], |c| c.links.as_slice()),
        );
        for (id, e) in &access.runs {
            let valid = self.runs.get(id).is_some_and(|run| {
                run.checked() == e.checked
                    && (e.checked.is_empty()
                        || run.workspace().state() != "draft"
                        || run.workspace().preview().is_ok_and(|p| p.0 == e.checked))
            });
            if !valid {
                access.denied.insert(id.clone());
            }
        }
        let revision = access.revision(&board)?;
        if rest.first().is_some_and(|r| *r != revision) {
            return Err(STALE.into());
        }
        let status = access.status(&board)?;
        let mut selected = String::new();
        match (*op, rest) {
            ("view", []) => {}
            ("put", [_, _]) => selected = board.put(input.ok_or(INVALID)?, &access)?,
            ("pin", [_, id, role, hours]) => {
                if !matches!(*role, "code" | "test" | "plan" | "review") {
                    return Err(INVALID.into());
                }
                let hours = hours
                    .parse::<u64>()
                    .ok()
                    .filter(|h| (1..=8760).contains(h))
                    .ok_or(INVALID)?;
                if !status.get(*id).is_some_and(Vec::is_empty) {
                    return Err(BLOCK.into());
                }
                let proof = access.memory_proof(&board, id)?;
                let row = board
                    .rows
                    .iter_mut()
                    .find(|r| r.card.id == *id)
                    .ok_or(INVALID)?;
                if row.card.stage != "done" || row.card.local_only || row.card.decision.is_empty() {
                    return Err(BLOCK.into());
                }
                row.pin = nonce()?;
                row.proof = proof;
                row.roles = vec![role.to_string()];
                row.expires = epoch() + hours * 3600;
                selected = id.to_string();
            }
            ("unpin", [_, id]) => {
                let row = board
                    .rows
                    .iter_mut()
                    .find(|r| r.card.id == *id)
                    .ok_or(INVALID)?;
                row.pin.clear();
                selected = id.to_string();
            }
            ("export", [_, id]) => {
                let c = &board.row(id)?.card;
                if c.stage != "done" || !status.get(*id).is_some_and(Vec::is_empty) {
                    return Err(BLOCK.into());
                }
                let file = self.dir.join(format!("decision-{}.md", nonce()?));
                let mut f = fs::File::create_new(&file).map_err(|_| INVALID)?;
                f.write_all(markdown(c).as_bytes())
                    .and_then(|_| f.sync_all())
                    .map_err(|_| INVALID)?;
                return Ok(file.to_string_lossy().into_owned());
            }
            _ => return Err(INVALID.into()),
        }
        if *op != "view" {
            board.revision = board.revision.checked_add(1).ok_or(INVALID)?;
            save(&path, &board)?;
        }
        let mut runs = self
            .runs
            .iter()
            .filter(|(_, r)| r.flow().files().is_ok_and(|f| f.0 == project))
            .collect::<Vec<_>>();
        runs.sort_by_key(|(_, r)| std::cmp::Reverse(r.created()));
        let options=runs.into_iter().take(100).map(|(id,run)|{
            let roles=run.flow().nodes.iter().filter(|n|n.kind=="Agent").map(|n|json!({"id":n.id,"label":n.label(),"attempt":run.attempt(&n.id).ok()})).collect::<Vec<_>>();
            json!({"id":id,"name":run.flow().name,"bot":run.bot(),"state":run.state(),"roles":roles,"checked":run.checked(),"localOnly":run.flow().local_only || run.flow().has_resources() || !run.bot().is_empty()})
        }).collect::<Vec<_>>();
        let status = access.status(&board)?;
        let rows=board.rows.iter().rev().map(|row|json!({"card":row.card,"history":row.history,"blocked":status[&row.card.id],
            "pin":if row.pin.is_empty() || row.expires<=epoch(){String::new()}else{format!("decision:{}",row.pin)},"roles":row.roles,"expires":row.expires,"updated":row.updated})).collect::<Vec<_>>();
        Ok(json!({"revision":access.revision(&board)?,"selected":selected,"cards":rows,"runs":options}).to_string())
    }
}
pub(crate) fn pins(base: &Path, project: &Path) -> Result<Vec<resources::memory::ProjectPin>> {
    let b = load(&store(base, project)?)?;
    if !b.rows.iter().any(|r| !r.pin.is_empty()) {
        return Ok(vec![]);
    }
    let access = Access::read(base, project, &b, &[]);
    let status = access.status(&b)?;
    Ok(b.rows
        .iter()
        .filter(|r| {
            !r.pin.is_empty()
                && r.expires > epoch()
                && r.card.stage == "done"
                && !r.card.local_only
                && status.get(&r.card.id).is_some_and(Vec::is_empty)
                && access
                    .memory_proof(&b, &r.card.id)
                    .is_ok_and(|proof| proof == r.proof)
        })
        .map(|r| resources::memory::ProjectPin {
            id: format!("decision:{}", r.pin),
            run: "decision".into(),
            pin: r.pin.clone(),
            expires: r.expires,
            text: r.card.decision.clone(),
            roles: r.roles.clone(),
        })
        .collect())
}
