//! PC-only ordered original operations. Underlying code and file receipts
//! commit separately. The durable claim is created before the first write;
//! opening history only observes receipts and can never resume execution.
use super::*;
use serde_json::json;
const BLOCKED: &str = "GROUP_RECOVERY_REQUIRED";
const CHANGED: &str = "GROUP_CHANGED_REVIEW_AGAIN";
#[derive(Serialize, Deserialize)]
struct FileOp {
    kind: String,
    from: String,
    to: String,
    ticket: String,
    summary: String,
}
#[derive(Serialize, Deserialize)]
struct Group {
    id: String,
    folder: String,
    created: u64,
    state: String,
    run: String,
    code: String,
    checked: String,
    items: Vec<FileOp>,
    rev: u64,
    log: Vec<String>,
}
impl Group {
    fn active(&self) -> bool {
        matches!(self.state.as_str(), "applying" | "undoing")
    }
    fn path(&self, base: &Path) -> PathBuf {
        base.join(format!("batch-{}.json", self.id))
    }
    fn persist(&mut self, base: &Path, text: &str) -> Result<()> {
        self.rev = self.rev.checked_add(1).ok_or(LIMIT)?;
        if self.log.len() >= 80 {
            self.log.remove(0);
        }
        self.log.push(format!("{}  {text}", epoch()));
        save(&self.path(base), self)
    }
    fn load(base: &Path, id: &str) -> Result<Self> {
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(NO.into());
        }
        let g: Self = read_json(&base.join(format!("batch-{id}.json")))?;
        if g.id != id
            || !(1..=8).contains(&g.items.len())
            || g.items
                .iter()
                .any(|x| x.ticket.len() != 96 || !x.ticket.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return Err(BLOCKED.into());
        }
        Ok(g)
    }
}
fn key(p: &Path) -> PathBuf {
    PathBuf::from(
        p.to_string_lossy()
            .trim_start_matches(r"\\?\")
            .to_lowercase(),
    )
}
fn overlaps(left: &Path, right: &Path) -> bool {
    let a = key(left);
    let b = key(right);
    a.starts_with(&b) || b.starts_with(&a)
}
fn groups(base: &Path) -> Result<Vec<Group>> {
    let mut all = vec![];
    for f in std::fs::read_dir(base).map_err(|_| BLOCKED)? {
        let name = f.map_err(|_| BLOCKED)?.file_name();
        if let Some(id) = name
            .to_str()
            .and_then(|s| s.strip_prefix("batch-"))
            .and_then(|s| s.strip_suffix(".json"))
        {
            all.push(Group::load(base, id)?);
        }
    }
    all.sort_by_key(|g| std::cmp::Reverse((g.active(), g.created)));
    Ok(all)
}
pub(crate) fn guard(base: &Path, folder: &Path) -> Result<()> {
    if groups(base)?
        .iter()
        .any(|g| g.active() && overlaps(folder, Path::new(&g.folder)))
    {
        return Err(BLOCKED.into());
    }
    Ok(())
}
fn disjoint(paths: &mut Vec<PathBuf>, input: &str) -> Result<()> {
    if input.is_empty() {
        return Ok(());
    }
    let p = PathBuf::from(input.replace('\\', "/"));
    if paths.iter().any(|q| overlaps(q, &p)) {
        return Err("GROUP_PATH_OVERLAP".into());
    }
    paths.push(p);
    Ok(())
}
fn ready(status: &str, undo: bool) -> bool {
    if undo {
        status.starts_with("done")
    } else {
        status == "waiting"
    }
}
struct Plan {
    rows: Vec<String>,
    summary: String,
    stamp: String,
    conflict: bool,
}
impl Core {
    fn build_group(&mut self, folder: &str, id: &str, raw: &str) -> Result<Group> {
        guard(&self.dir, Path::new(folder))?;
        let mut group = Group {
            id: nonce()?,
            folder: folder.into(),
            created: epoch(),
            state: "preview".into(),
            run: id.into(),
            code: String::new(),
            checked: String::new(),
            items: vec![],
            rev: 0,
            log: vec![],
        };
        let mut paths = vec![];
        if !id.is_empty() {
            let r = self.runs.get(id).ok_or(NO)?;
            if key(r.workspace().root()) != key(Path::new(folder))
                || r.state() != "review"
                || r.flow().scope != "applicable"
            {
                return Err(STALE.into());
            }
            group.code = r.key().into();
            group.checked = r.checked().into();
            for p in r.flow().files()?.1 {
                paths.push(PathBuf::from(p.replace('\\', "/")));
            }
        }
        for row in raw.lines().filter(|s| !s.is_empty()) {
            if group.items.len() >= 8 {
                return Err(LIMIT.into());
            }
            let cols = row.split('\t').collect::<Vec<_>>();
            let [kind @ ("move" | "binary" | "remove"), from, to] = cols[..] else {
                return Err(NO.into());
            };
            disjoint(&mut paths, from)?;
            disjoint(&mut paths, to)?;
            let answer = self.review_scoped(&["fileset", folder, "plan", kind, from, to], true)?;
            let (ticket, summary) = answer.split_once('\n').ok_or(NO)?;
            group.items.push(FileOp {
                kind: kind.into(),
                from: from.into(),
                to: to.into(),
                ticket: ticket.into(),
                summary: summary.into(),
            });
        }
        if group.items.is_empty() {
            return Err(NO.into());
        }
        group.persist(&self.dir, "검토 대기")?;
        Ok(group)
    }
    fn inspect_group(&mut self, g: &Group, action: &str) -> Result<Plan> {
        let mut rows = vec![];
        let mut text = vec![format!("{}  ·  {}\n{}", g.id, g.state, g.folder)];
        let mut conflict = false;
        if !g.run.is_empty() {
            let mut body = String::new();
            let state = match self.runs.get(&g.run) {
                Some(r) if key(r.workspace().root()) == key(Path::new(&g.folder)) => {
                    let ws = r.workspace();
                    let diff = ws.preview();
                    if let Ok((_, raw)) = &diff {
                        body = raw.clone();
                    }
                    match r.state() {
                        "applied" if ws.current_receipt().is_ok() && r.checked() == g.checked => {
                            "done"
                        }
                        "review"
                            if r.key() == g.code
                                && r.checked() == g.checked
                                && diff.is_ok_and(|(h, _)| h == g.checked) =>
                        {
                            "waiting"
                        }
                        "undone" => "undone",
                        "recovery_required" => "recovery",
                        _ => "conflict",
                    }
                }
                _ => "conflict",
            };
            if state == "recovery" && action == "keep" {
                return Err(BLOCKED.into());
            }
            conflict |= matches!(state, "conflict" | "recovery");
            rows.push(state.to_string());
            text.push(format!("코드 {} · {state} · {}\n{body}", g.run, g.checked));
        }
        for (i, f) in g.items.iter().enumerate() {
            let observed = self.review_scoped(
                &[
                    "fileset", &g.folder, "observe", &f.kind, &f.from, &f.to, &f.ticket,
                ],
                true,
            );
            let state = match observed {
                Ok(s) => s,
                Err(e) => {
                    if action == "keep" && (e.contains("RECOVERY") || e.contains("DAMAGED")) {
                        return Err(BLOCKED.into());
                    }
                    conflict = true;
                    format!("conflict\t{e}")
                }
            };
            let label = match state.split('\t').next().unwrap_or("") {
                "done" => "완료",
                "waiting" => "대기",
                "undone" => "복원 완료",
                _ => "충돌 · 직접 변경 확인 필요",
            };
            text.push(format!(
                "{}. {label}  ·  {}  ·  {}\n{}",
                i + 1,
                &f.ticket[..32],
                state.split_once('\t').map_or("", |s| s.1),
                f.summary
            ));
            rows.push(state);
        }
        let stamp = digest(&serde_json::to_vec(&(g, &rows, action)).map_err(|_| NO)?)?;
        text.push(if action == "keep" {
            "현재 상태를 유지하고 남은 작업을 종료합니다. 원본은 변경되지 않습니다.".into()
        } else if action == "undo" {
            "완료된 단계만 역순으로 복원합니다.".into()
        } else {
            "대기 중인 단계만 순서대로 적용합니다. 완료된 코드는 재실행하지 않습니다.".into()
        });
        if conflict {
            text.push("충돌을 먼저 해결하거나 현재 상태 유지로 종료하세요.".into())
        }
        text.extend(g.log.iter().rev().take(12).cloned());
        Ok(Plan {
            rows,
            summary: text.join("\n\n"),
            stamp,
            conflict,
        })
    }
    fn commit_group(&mut self, g: &mut Group, action: &str, plan: &Plan) -> Result<()> {
        if action == "keep" {
            g.state = "kept".into();
            return g.persist(&self.dir, "현재 상태 유지 · 종료");
        }
        if plan.conflict {
            return Err(CHANGED.into());
        }
        if !g.active() {
            guard(&self.dir, Path::new(&g.folder))?;
        }
        if self.runs.iter().any(|(id, r)| {
            overlaps(r.workspace().root(), Path::new(&g.folder))
                && (r.count() != 0 || self.ops.busy(id))
        }) {
            return Err("PROJECT_BUSY".into());
        }
        let undo = action == "undo";
        g.state = if undo { "undoing" } else { "applying" }.into();
        g.persist(&self.dir, &format!("승인 {action} · {}", plan.stamp))?;
        let mut order = (0..plan.rows.len()).collect::<Vec<_>>();
        if undo {
            order.reverse();
        }
        for index in order {
            let state = &plan.rows[index];
            if !ready(state, undo) {
                continue;
            }
            let offset = usize::from(!g.run.is_empty());
            let result = if index < offset {
                if undo {
                    let seal = self.runs.get(&g.run).ok_or(NO)?.key().to_owned();
                    self.scoped_action(&g.run, "undo", &[&seal])
                } else {
                    self.scoped_action(&g.run, "apply", &[&g.code])
                }
            } else {
                let f = &g.items[index - offset];
                if undo {
                    let (_, seal) = state.split_once('\t').ok_or(STALE)?;
                    self.review_scoped(&["fileset", &g.folder, "undo", &f.ticket[..32], seal], true)
                } else {
                    self.review_scoped(
                        &[
                            "fileset", &g.folder, "apply", &f.kind, &f.from, &f.to, &f.ticket,
                        ],
                        true,
                    )
                }
            };
            if let Err(e) = result {
                g.persist(&self.dir, &format!("{}단계 중단 · {e}", index + 1))?;
                return Err(e);
            }
            g.persist(&self.dir, &format!("{}단계 완료", index + 1))?;
        }
        let final_state = self.inspect_group(g, action)?;
        if final_state.conflict || final_state.rows.iter().any(|s| ready(s, undo)) {
            return Err(CHANGED.into());
        }
        g.state = if undo { "undone" } else { "applied" }.into();
        g.persist(&self.dir, "완료")
    }
    pub(super) fn batch_command(&mut self, folder: &str, args: &[&str]) -> Result<String> {
        if args == ["list"] {
            let group = groups(&self.dir)?
                .into_iter()
                .filter(|g| key(Path::new(&g.folder)) == key(Path::new(folder)))
                .take(200)
                .map(|g| {
                    format!(
                        "{}\t{} {} · {}건 · {}",
                        g.id,
                        if g.active() { "잠금 중" } else { "" },
                        g.state,
                        g.items.len(),
                        g.run
                    )
                })
                .collect::<Vec<_>>();
            return Ok(group.join("\n"));
        }
        let (mut g, action, confirm) = match args {
            ["prepare", run, raw] => (self.build_group(folder, run, raw)?, "resume", None),
            ["preview", id, a] => (Group::load(&self.dir, id)?, *a, None),
            ["commit", id, a, stamp, proof] => {
                (Group::load(&self.dir, id)?, *a, Some((*stamp, *proof)))
            }
            _ => return Err(NO.into()),
        };
        if key(Path::new(&g.folder)) != key(Path::new(folder)) {
            return Err(STALE.into());
        }
        let allowed = matches!(
            (action, g.state.as_str()),
            ("resume", "preview" | "applying")
                | ("undo", "applied" | "undoing" | "applying")
                | ("keep", "applying" | "undoing" | "preview")
        );
        let p = self.inspect_group(&g, action)?;
        if let Some((stamp, proof)) = confirm {
            if !allowed || stamp != p.stamp || proof != &p.stamp[..8] {
                return Err(CHANGED.into());
            }
            self.commit_group(&mut g, action, &p)?;
            return Ok(g.state);
        }
        Ok(json!({"id":g.id,"state":g.state,"action":action,"stamp":p.stamp,"summary":p.summary,"allowed":allowed && (!p.conflict||action=="keep")}).to_string())
    }
}
#[test]
fn recovery_order_and_overlap_are_conservative() {
    let mut p = vec![];
    disjoint(&mut p, "src/pkg").unwrap();
    assert!(disjoint(&mut p, "SRC/pkg/file.ts").is_err());
    assert!(disjoint(&mut p, "src").is_err());
    assert!(ready("done\tseal", true));
    assert!(!ready("undone", true));
    assert!(!ready("done\tseal", false));
    assert!(ready("waiting", false));
    assert!(!ready("conflict", false));
}
