//! The compact team editor uses the same typed ports as the canvas. Edits
//! preview a complete draft; saving a roster never stores project data.
use super::{Draft, Node, Screen, State, catalog, graph, live::Reply, ui::Page};
use crate::prefs::english;
use serde_json::json;
use std::collections::BTreeSet;
mod roster;

const BAD: &str = "팀 구성이 바뀌었습니다. 역할을 다시 선택하세요.";
fn pair(kr: &'static str, en: &'static str) -> &'static str {
    if english() { en } else { kr }
}
#[derive(Default, PartialEq)]
enum Mode {
    #[default]
    Tree,
    Edit,
    Add,
    Preview,
    Roster,
}
#[derive(Default)]
pub(super) struct Swarm {
    mode: Mode,
    index: usize,
    preview: Option<(Draft, Draft, String)>,
    rosters: Vec<(String, String)>,
}
fn lead(n: &Node) -> bool {
    n.kind == "plan" && n.detail["research"] != true
}
fn member(n: &Node) -> bool {
    lead(n) || matches!(n.kind.as_str(), "code" | "test")
}
fn writer(n: &Node) -> bool {
    matches!(n.kind.as_str(), "code" | "test") && n.detail["readOnly"] != true
}
fn paths(n: &Node) -> Vec<String> {
    n.detail["paths"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|v| v.as_str().map(str::to_owned))
        .collect()
}
fn scope(d: &Draft, i: usize) -> BTreeSet<String> {
    let n = &d.nodes[i];
    if !writer(n) {
        return BTreeSet::new();
    }
    let explicit = paths(n);
    if !explicit.is_empty() {
        return explicit.into_iter().collect();
    }
    d.files
        .iter()
        .chain(&d.tests)
        .chain(&d.targets)
        .chain(&d.new_tests())
        .cloned()
        .collect()
}
fn parent(d: &Draft, i: usize) -> Option<usize> {
    d.routes()
        .into_iter()
        .find(|(_, j, (a, b))| *j == i && a == "plan" && b == "plan")
        .map(|e| e.0)
}
fn children(d: &Draft, i: usize) -> Vec<usize> {
    d.routes()
        .into_iter()
        .filter(|(j, _, (a, b))| *j == i && a == "plan" && b == "plan")
        .map(|e| e.1)
        .collect()
}
fn choices(d: &Draft, predicate: impl Fn(&Node) -> bool) -> Vec<(String, String)> {
    d.nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| predicate(n))
        .map(|(i, n)| {
            (
                format!("{} · {} · {}", n.name, n.provider, d.node_id(i)),
                i.to_string(),
            )
        })
        .collect()
}
fn clear_snapshot(n: &mut Node) {
    if let Some(obj) = n.detail.as_object_mut() {
        obj.remove("snapshot");
    }
}
fn set_parent(d: &mut Draft, i: usize, p: Option<usize>) -> Reply<()> {
    if !d.nodes.get(i).is_some_and(member) {
        return Err(BAD.into());
    }
    if let Some(p) = p
        && (i == p || !d.nodes.get(p).is_some_and(lead))
    {
        return Err(BAD.into());
    }
    if parent(d, i) == p {
        return Ok(());
    }
    let mut old = vec![];
    for (from, to, wire) in d.routes() {
        if to == i && matches!(wire.1.as_str(), "plan" | "request") {
            if !matches!(d.nodes[from].kind.as_str(), "plan" | "input") {
                return Err("하위 흐름 또는 병합 입력은 캔버스에서 직접 변경하세요.".into());
            }
            d.disconnect(from, to, &wire)?;
            old.push(from);
        }
    }
    if let Some(owner) = p {
        d.link(owner, i, ("plan".into(), "plan".into()))?;
    } else {
        let input = d.nodes.iter().position(|n| n.kind == "input").ok_or(BAD)?;
        d.link(input, i, ("request".into(), "request".into()))?;
    }
    for j in old {
        if d.nodes[j].detail["orchestrator"] == true && children(d, j).is_empty() {
            d.nodes[j]
                .detail
                .as_object_mut()
                .ok_or(BAD)?
                .remove("orchestrator");
            clear_snapshot(&mut d.nodes[j]);
        }
    }
    d.order()
        .map_err(|_| "하위 팀의 리드로 자기 자신이나 하위 역할을 선택할 수 없습니다.")?;
    Ok(())
}
fn add_child(d: &mut Draft, owner: usize, kind: &str, under: Option<usize>) -> Reply<usize> {
    if !d.nodes.get(owner).is_some_and(lead) || !matches!(kind, "plan" | "code" | "test") {
        return Err(BAD.into());
    }
    let parent = &d.nodes[owner];
    let x = parent.x.saturating_add(270);
    let y = d
        .nodes
        .iter()
        .filter(|n| n.x.abs_diff(x) < 235)
        .map(|n| n.y)
        .max()
        .unwrap_or(parent.y)
        .saturating_add(174);
    let mut n = Node::new(kind, x, y)?;
    n.name = format!(
        "{} {}",
        n.name,
        d.nodes.iter().filter(|n| n.kind == kind).count() + 1
    );
    let i = d.nodes.len();
    let ws = d
        .nodes
        .iter()
        .position(|n| n.kind == "workspace")
        .ok_or(BAD)?;
    d.nodes.push(n);
    d.link(owner, i, ("plan".into(), "plan".into()))?;
    d.link(ws, i, ("workspace".into(), "workspace".into()))?;
    if kind == "plan" {
        let j = under
            .filter(|j| *j != i && children(d, owner).contains(j))
            .ok_or("하위 리드가 맡을 기존 역할을 선택하세요.")?;
        set_parent(d, j, Some(i))?;
        d.nodes[i].detail["orchestrator"] = true.into();
    } else {
        let mut checks = d
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.kind == "check")
            .map(|(i, _)| i);
        let dest = checks.next().ok_or("검사 노드가 필요합니다.")?;
        if checks.next().is_some() {
            return Err("여러 검사 경로가 있습니다. 캔버스에서 직접 추가하세요.".into());
        }
        d.link(i, dest, ("patch".into(), "patches".into()))?;
    }
    Ok(i)
}
fn assign_files(d: &mut Draft, i: usize, raw: &str, move_files: bool) -> Reply<()> {
    let allowed = d
        .files
        .iter()
        .chain(&d.tests)
        .chain(&d.targets)
        .chain(&d.new_tests())
        .cloned()
        .collect::<BTreeSet<_>>();
    let selected = raw
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .collect::<BTreeSet<_>>();
    if !writer(&d.nodes[i]) && selected.is_empty() {
        return Ok(());
    }
    if !writer(&d.nodes[i]) || !selected.is_subset(&allowed) {
        return Err("편집 가능한 구현·테스트 역할과 선택된 파일을 확인하세요.".into());
    }
    if move_files && selected.is_empty() {
        return Err("이동할 파일을 지정하세요.".into());
    }
    for j in 0..d.nodes.len() {
        let mut remaining = if i == j {
            selected.clone()
        } else {
            if !move_files || !writer(&d.nodes[j]) {
                continue;
            }
            let previous = scope(d, j);
            if previous.is_disjoint(&selected) {
                continue;
            }
            let diff = previous
                .difference(&selected)
                .cloned()
                .collect::<BTreeSet<_>>();
            if diff.is_empty() {
                return Err(format!(
                    "{}의 편집 범위가 비게 됩니다. 먼저 다른 파일을 지정하거나 노드를 읽기 전용으로 변경하세요.",
                    d.nodes[j].name
                ));
            }
            diff
        };
        let n = &mut d.nodes[j];
        if remaining.is_empty() {
            if let Some(obj) = n.detail.as_object_mut() {
                obj.remove("paths");
            }
        } else {
            n.detail["paths"] = json!(std::mem::take(&mut remaining));
        }
        clear_snapshot(n);
    }
    Ok(())
}
fn render(d: &Draft, live: Option<&super::live::Snapshot>) -> String {
    let mut out = String::new();
    let mut seen = BTreeSet::new();
    let mut todo = d
        .nodes
        .iter()
        .enumerate()
        .rev()
        .filter(|(i, n)| n.agent() && parent(d, *i).is_none())
        .map(|(i, _)| (i, 0usize))
        .collect::<Vec<_>>();
    while let Some((i, depth)) = todo.pop() {
        if !seen.insert(i) {
            continue;
        }
        let n = &d.nodes[i];
        let status = live
            .and_then(|s| s.steps.iter().find(|st| st.id == d.node_id(i)))
            .map(|s| super::runner::phase(&s.state))
            .unwrap_or(pair("초안", "draft"));
        let badge = if n.detail["orchestrator"] == true {
            pair("리드 · 개별 배정", "Lead · delegate")
        } else {
            &n.kind
        };
        let files = scope(d, i);
        let range = if writer(n) {
            format!(
                "  [{}]",
                if paths(n).is_empty() {
                    pair("전체 편집 범위", "all writable paths").into()
                } else {
                    files.into_iter().collect::<Vec<_>>().join(", ")
                }
            )
        } else {
            String::new()
        };
        let arrow = if depth == 0 { "•" } else { "└─" };
        out.push_str(&format!(
            "{}{arrow} {}  · {badge} · {} {} · {status}{range}\n",
            "   ".repeat(depth),
            n.name,
            n.provider,
            n.model
        ));
        for c in children(d, i).into_iter().rev() {
            todo.push((c, depth + 1))
        }
    }
    let writers = d
        .nodes
        .iter()
        .enumerate()
        .filter(|(_, n)| writer(n))
        .map(|(i, _)| (i, scope(d, i)))
        .collect::<Vec<_>>();
    for (idx, (a, left)) in writers.iter().enumerate() {
        for (b, right) in writers.iter().skip(idx + 1) {
            let shared = left.intersection(right).cloned().collect::<Vec<_>>();
            if !shared.is_empty() {
                out.push_str(&format!(
                    "⚠ {} × {}  ·  {} {}  {}\n",
                    d.nodes[*a].name,
                    d.nodes[*b].name,
                    pair("편집 중복", "overlap"),
                    shared.len(),
                    shared
                        .iter()
                        .take(4)
                        .cloned()
                        .collect::<Vec<_>>()
                        .join(", ")
                ));
            }
        }
    }
    out
}
fn delta(old: &Draft, new: &Draft) -> String {
    let routes = |d: &Draft| {
        d.routes()
            .into_iter()
            .map(|(i, j, (a, b))| format!("{}.{a} → {}.{b}", d.node_id(i), d.node_id(j)))
            .collect::<BTreeSet<_>>()
    };
    let (a, b) = (routes(old), routes(new));
    let mut lines = a
        .difference(&b)
        .map(|s| format!("− {s}"))
        .chain(b.difference(&a).map(|s| format!("+ {s}")))
        .collect::<Vec<_>>();
    for (i, n) in new.nodes.iter().enumerate().filter(|(_, n)| n.agent()) {
        if old.nodes.get(i) != Some(n) {
            let describe = |n: &Node| {
                format!(
                    "{} · {} {} · {} · {}",
                    n.name,
                    n.provider,
                    n.model,
                    if n.detail["orchestrator"] == true {
                        "delegate"
                    } else {
                        &n.kind
                    },
                    if writer(n) && paths(n).is_empty() {
                        "*".into()
                    } else {
                        paths(n).join(", ")
                    }
                )
            };
            lines.push(format!(
                "{} → {}",
                old.nodes.get(i).map(describe).unwrap_or_else(|| "+".into()),
                describe(n)
            ));
            if old.nodes.get(i).is_none_or(|p| p.task != n.task) {
                lines.push(n.task.clone());
            }
        }
    }
    lines.join("\n")
}
impl State {
    pub(super) fn swarm_page(&self) -> Page {
        let d = &self.draft;
        let i = self.swarm.index;
        match self.swarm.mode {
            Mode::Preview => {
                if let Some((_, next, changes)) = &self.swarm.preview {
                    let mut q = Page::new(
                        pair("팀 변경 검토", "Review team changes"),
                        format!(
                            "{changes}\n\n{}{}\n{}",
                            pair("변경 후 · ", "After · "),
                            next.name,
                            render(next, None)
                        ),
                    );
                    q.confirm(pair("캔버스에 반영","Update canvas"),"sw.apply",pair("배선·역할·파일 배정을 초안에 적용할까요? 진행 중인 실행은 바뀌지 않습니다.","Apply the changes to the draft? Active runs remain unchanged."));
                    q.btn(pair("취소", "Cancel"), "n35");
                    return q;
                }
            }
            Mode::Roster => return self.roster_page(),
            Mode::Add | Mode::Edit if d.nodes.get(i).is_some_and(member) => {
                let add = self.swarm.mode == Mode::Add;
                let n = &d.nodes[i];
                let mut q = Page::new(
                    pair("하위 팀 배정", "Assign subteam"),
                    format!(
                        "{}\n\n{}\n{}",
                        render(d, None),
                        pair(
                            "작업 파일 · 빈 범위는 현재 역할의 기존 읽기·전송 권한을 따릅니다.",
                            "Project files · an empty scope retains read and send constraints."
                        ),
                        d.files
                            .iter()
                            .chain(&d.tests)
                            .chain(&d.targets)
                            .chain(&d.new_tests())
                            .cloned()
                            .collect::<Vec<_>>()
                            .join("\n")
                    ),
                );
                if add {
                    q.choice(
                        pair("추가할 역할", "New role"),
                        "code",
                        &[
                            (pair("구현", "Code").into(), "code".into()),
                            (pair("테스트", "Tests").into(), "test".into()),
                            (pair("하위 리드", "Sub-lead").into(), "plan".into()),
                        ],
                    );
                    let mut rows = vec![(
                        pair("리드를 추가할 때만 지정", "Select only for a new lead").into(),
                        "-".into(),
                    )];
                    rows.extend(
                        children(d, i)
                            .into_iter()
                            .map(|j| (d.nodes[j].name.clone(), j.to_string())),
                    );
                    q.choice(
                        pair("새 리드가 맡을 하위 역할", "Child for the new lead"),
                        "-",
                        &rows,
                    );
                } else {
                    let mut owners = vec![(
                        pair("작업 요청에서 직접 시작", "Start from request").into(),
                        "-".into(),
                    )];
                    owners.extend(
                        choices(d, lead)
                            .into_iter()
                            .filter(|(_, v)| v != &i.to_string()),
                    );
                    q.choice(
                        pair("상위 리드", "Parent lead"),
                        &parent(d, i)
                            .map(|p| p.to_string())
                            .unwrap_or_else(|| "-".into()),
                        &owners,
                    );
                    q.choice(
                        pair("계획 역할의 배정 방식", "Planner delegation"),
                        if n.detail["orchestrator"] == true {
                            "assign"
                        } else {
                            "share"
                        },
                        &[
                            (pair("계획 공유", "Share plan").into(), "share".into()),
                            (
                                pair("하위 역할별 배정", "Delegate individually").into(),
                                "assign".into(),
                            ),
                        ],
                    );
                }
                q.entry(
                    pair("역할 이름", "Role label"),
                    'e',
                    if add { "" } else { &n.name },
                );
                q.choice(
                    pair("하네스", "Provider"),
                    &n.provider,
                    &graph::PROVIDERS
                        .iter()
                        .chain(graph::PAID.iter())
                        .filter(|&&p| !d.local_only || matches!(p, "ollama" | "lmstudio"))
                        .map(|&p| (p.into(), p.into()))
                        .collect::<Vec<_>>(),
                );
                q.entry(pair("모델", "Model"), 'e', &n.model);
                q.entry(
                    pair("업무", "Instruction"),
                    'm',
                    if add { "" } else { &n.task },
                );
                let assigned = paths(n).join("\n");
                q.entry(
                    pair(
                        "편집 파일 · 한 줄에 하나, 비워 두면 전체",
                        "Write scope · one path per line, blank for all",
                    ),
                    'm',
                    if add { "" } else { &assigned },
                );
                q.choice(
                    pair("겹치는 범위", "Overlapping paths"),
                    "keep",
                    &[
                        (pair("경고만 표시", "Warn only").into(), "keep".into()),
                        (
                            pair("다른 편집 역할에서 빼고 이동", "Move from other writers").into(),
                            "move".into(),
                        ),
                    ],
                );
                q.btn(pair("변경 미리 보기", "Review changes"), "sw.preview");
                q.btn(pair("팀으로", "Team"), "n35");
                return q;
            }
            _ => {}
        }
        let live = self
            .linked_run()
            .filter(|id| *id == self.runner.snap.run)
            .map(|_| &self.runner.snap);
        let mut q = Page::new(
            pair("스웜 · 하위 팀", "Swarm · subteams"),
            format!(
                "{}\n{}\n{}",
                d.name,
                pair(
                    "계층은 계획 포트를 따릅니다. 편집 중복이 표시되면 담당 파일을 조정하세요.",
                    "The hierarchy follows plan ports. Resolve overlapping write scopes before running."
                ),
                render(d, live)
            ),
        );
        let rows = choices(d, member);
        if !rows.is_empty() {
            q.choice(pair("역할", "Role"), &i.to_string(), &rows);
            q.btn(pair("리드 · 담당 변경", "Change lead or scope"), "sw.edit");
            q.btn(pair("하위 역할 추가", "Add child role"), "sw.add");
            q.btn(pair("노드에서 열기", "Open node"), "sw.node");
        }
        q.btn(pair("모델 배정표", "Model rosters"), "sw.roster");
        q.btn(pair("실행 준비", "Review run"), "full");
        q.btn(pair("캔버스", "Canvas"), "home");
        q
    }
    pub(super) fn swarm_action(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        let field = |i: usize| args.get(i).map(|s| s.trim()).ok_or(BAD);
        match cmd {
            "n35" => {
                self.swarm = Swarm {
                    index: self.selection.first().copied().unwrap_or(0),
                    ..Swarm::default()
                };
                self.screen = Screen::Swarm;
            }
            "sw.edit" | "sw.add" | "sw.node" => {
                let i = field(0)?.parse::<usize>().map_err(|_| BAD)?;
                let n = self.draft.nodes.get(i).filter(|n| member(n)).ok_or(BAD)?;
                if cmd == "sw.add" && !lead(n) {
                    return Err("먼저 상위 계획 역할을 선택하세요.".into());
                }
                self.selection = vec![i];
                if cmd == "sw.node" {
                    self.screen = Screen::Edit;
                    return Ok(());
                }
                self.swarm.index = i;
                self.swarm.mode = if cmd == "sw.add" {
                    Mode::Add
                } else {
                    Mode::Edit
                };
            }
            "sw.preview" if matches!(self.swarm.mode, Mode::Add | Mode::Edit) => {
                let mut next = self.draft.clone();
                let owner = self.swarm.index;
                let add = self.swarm.mode == Mode::Add;
                let index = if add {
                    add_child(&mut next, owner, field(0)?, field(1)?.parse().ok())?
                } else {
                    set_parent(&mut next, owner, field(0)?.parse().ok())?;
                    if lead(&next.nodes[owner]) {
                        if field(1)? == "assign" {
                            if children(&next, owner).is_empty() {
                                return Err("개별 배정은 하위 역할이 있어야 합니다.".into());
                            }
                            next.nodes[owner].detail["orchestrator"] = true.into();
                        } else if let Some(c) = next.nodes[owner].detail.as_object_mut() {
                            c.remove("orchestrator");
                        }
                    }
                    owner
                };
                let n = &mut next.nodes[index];
                if !field(2)?.is_empty() {
                    n.name = field(2)?.into();
                }
                n.provider = field(3)?.into();
                n.model = field(4)?.into();
                n.task = field(5)?.into();
                clear_snapshot(n);
                assign_files(&mut next, index, field(6)?, field(7)? == "move")?;
                self.preview_team(next)?;
                self.swarm.index = index;
            }
            "sw.apply" => {
                let (source, next, _) = self.swarm.preview.as_ref().ok_or(BAD)?;
                if source != &self.draft {
                    return Err(BAD.into());
                }
                self.change(next.clone())?;
                self.selection = vec![self.swarm.index]
                    .into_iter()
                    .filter(|i| *i < self.draft.nodes.len())
                    .collect();
                self.swarm = Swarm {
                    index: self.swarm.index,
                    ..Swarm::default()
                };
                self.notice = pair(
                    "팀 변경을 반영했습니다. 캔버스에서 실행 취소할 수 있습니다.",
                    "Team updated. Undo on the canvas to restore the draft.",
                )
                .into();
            }
            "sw.roster" | "sw.save" | "sw.load" => self.roster_action(cmd, args)?,
            _ => return Err(BAD.into()),
        }
        Ok(())
    }
    fn preview_team(&mut self, next: Draft) -> Reply<()> {
        next.order()?;
        if next == self.draft {
            return Err("변경할 내용이 없습니다.".into());
        }
        let change = delta(&self.draft, &next);
        if !self.project.dir.is_empty() && super::native_core() {
            let raw = next.json(&self.project.dir)?;
            dd_client::call("preview", &[&raw])?;
        }
        self.swarm.preview = Some((self.draft.clone(), next, change));
        self.swarm.mode = Mode::Preview;
        Ok(())
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn swarm_sublead_rewires_only_plan_ports_and_previews_overlap() {
        let mut d = Draft {
            files: vec!["source.py".into(), "test.py".into()],
            ..Draft::default()
        };
        let before = d.clone();
        let i = add_child(&mut d, 2, "plan", Some(3)).unwrap();
        assert_eq!(parent(&d, 3), Some(i));
        assert_eq!(parent(&d, i), Some(2));
        assert!(d.edges.contains(&(3, 4)) && d.edges.contains(&(1, 3)));
        let summary = render(&d, None);
        assert!(summary.contains("      └─") && summary.contains('⚠'));
        assert!(delta(&before, &d).contains(".plan"));
        assign_files(&mut d, 3, "source.py", true).unwrap();
        assert_eq!(paths(&d.nodes[4]), ["test.py"]);
        assert!(!render(&d, None).contains('⚠'));
        assert!(assign_files(&mut d, 3, "private.txt", true).is_err());
        assert!(set_parent(&mut d, 2, Some(i)).is_err());
    }
    #[test]
    fn swarm_edits_require_preview_and_support_undo() {
        let mut state = State::default();
        let before = state.draft.clone();
        state.swarm_action("n35", &[]).unwrap();
        state.swarm_action("sw.add", &["2".into()]).unwrap();
        assert_eq!(state.swarm_page().fields.len(), 8);
        let args = [
            "code",
            "-",
            "Implementation",
            "ollama",
            "test",
            "write tests",
            "",
            "keep",
        ]
        .map(str::to_owned);
        state.swarm_action("sw.preview", &args).unwrap();
        assert!(state.draft == before && state.swarm.preview.is_some());
        state.swarm_action("sw.apply", &[]).unwrap();
        assert!(state.undo.last() == Some(&before));
        assert_eq!(state.draft.nodes.len(), before.nodes.len() + 1);
    }
}
