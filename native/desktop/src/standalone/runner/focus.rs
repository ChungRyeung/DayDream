//! The live workspace is one snapshot, regardless of the panel in front.
use super::*;
use crate::standalone::ui::Page;
use serde_json::Value;
#[derive(Default)]
pub(super) struct Focus {
    run: String,
    request: String,
    folder: String,
    files: Vec<String>,
    flow: bool,
    project: bool,
}
impl Focus {
    fn read(run: &str) -> Reply<Self> {
        let raw = call("graph", &[run])?;
        let graph: Value = serde_json::from_str(&raw).map_err(|_| INVALID)?;
        let nodes = graph["nodes"].as_array().ok_or(INVALID)?;
        let config = |kind: &str| {
            nodes
                .iter()
                .find(|n| n["kind"] == kind)
                .map(|n| &n["config"])
                .ok_or(INVALID)
        };
        let file = config("Workspace")?;
        Ok(Self {
            run: run.into(),
            request: config("Input")?["goal"].as_str().unwrap_or_default().into(),
            folder: file["dir"].as_str().unwrap_or_default().into(),
            files: ["files", "tests", "moveTargets"]
                .iter()
                .flat_map(|k| {
                    file[*k]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(move |s| format!("{k}   {s}"))
                })
                .collect(),
            ..Default::default()
        })
    }
}
impl Runner {
    pub(super) fn focus_page(&self, s: &Step) -> Page {
        let snapshot = &self.snap;
        let f = &self.focus;
        let mut roles = vec![];
        let mut list = vec![];
        let mut questions = 0;
        let mut pending = 0;
        for (i, n) in snapshot.steps.iter().enumerate() {
            let selected = if self.current == i { "▶" } else { " " };
            let parents = if f.flow && !n.parents.is_empty() {
                format!("  ← {}", n.parents.join(", "))
            } else {
                String::new()
            };
            let id = if n.label.is_empty() {
                n.id.as_str()
            } else {
                n.label.as_str()
            };
            let label = format!("{}  {}  {}  {}", id, n.provider, n.model, phase(&n.state));
            if n.state == "question" {
                questions += 1;
            }
            if n.state == "review" || (n.kind == "review" && n.available()) {
                pending += 1;
            }
            if f.flow
                || n.available()
                || !n.provider.is_empty()
                || n.kind == "check"
                || n.kind == "approval"
            {
                roles.push(format!("{selected} {label}{parents}"));
            }
            list.push((label, n.id.clone()));
        }
        let mut body = format!(
            "{}   ·   {}  ·  질문 {questions}  검토 {pending}\n{}\n{}\n\n{}\n\n{}  ·  {}  ·  {}\n{}",
            snapshot.run,
            phase(&snapshot.state),
            f.request,
            snapshot.message,
            roles.join("\n"),
            s.id,
            s.attempt,
            s.route,
            snapshot.cost_summary
        );
        if f.project {
            body.insert_str(0, &format!("{}\n{}\n\n", f.folder, f.files.join("\n")));
        }
        let mut q = Page::new(
            if f.project {
                "프로젝트 패널"
            } else if f.flow {
                "실행 흐름"
            } else {
                "집중 화면"
            },
            body,
        );
        q.choice("실행 역할", &s.id, &list);
        q.btn("역할 선택", "rt.focus.pick");
        q.btn(
            if f.flow {
                "집중 화면"
            } else {
                "실행 흐름"
            },
            "rt.focus.flow",
        );
        q.btn("분할 · 직접 개입", "rt.focus.control");
        q.btn(
            if f.project {
                "패널 닫기"
            } else {
                "프로젝트 패널"
            },
            "rt.focus.project",
        );
        if questions > 0 {
            q.btn("미답변 질문", "rt.focus.question");
        }
        if f.project {
            q.btn("Git 비교", "rt.desk_git");
            q.btn("작업 파일", "rt.files");
            q.btn("프로젝트 결정·업무", "n38");
        } else {
            q.btn("팀 협업", "rt.team");
            q.btn("기록 · 검사", "rt.focus.check");
            q.btn("실행 이력", "rt.desk_events");
        }
        q.btn("변경 검토", "rt.diff");
        q.btn("새로고침", "rt.focus");
        q.btn("실행 목록", "rt.list");
        q
    }
    pub(super) fn focus_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        if self.snap.run.is_empty() {
            self.runs()?;
            return Ok("실행을 선택하면 현재 역할과 참여 CLI를 함께 볼 수 있습니다.".into());
        }
        self.refresh()?;
        if self.focus.run != self.snap.run {
            self.focus = Focus::read(&self.snap.run)?;
        }
        match cmd {
            "rt.focus" => {}
            "rt.focus.flow" => {
                self.focus.flow = !self.focus.flow;
                self.focus.project = false;
            }
            "rt.focus.project" => self.focus.project = !self.focus.project,
            "rt.focus.files" => self.focus.project = true,
            "rt.focus.pick" | "rt.focus.control" => {
                let id = args.first().ok_or(INVALID)?;
                self.current = self
                    .snap
                    .steps
                    .iter()
                    .position(|n| &n.id == id)
                    .ok_or(INVALID)?;
                if cmd.ends_with(".control") {
                    self.view(if self.step()?.cli() {
                        Tab::Input
                    } else {
                        Tab::Node
                    });
                    return Ok(String::new());
                }
            }
            "rt.focus.question" => {
                self.current = self
                    .snap
                    .steps
                    .iter()
                    .position(|n| n.state == "question")
                    .ok_or("미답변 질문이 없습니다.")?;
                self.view(Tab::Prompt);
                return Ok(String::new());
            }
            "rt.focus.check" => {
                self.current = self
                    .snap
                    .steps
                    .iter()
                    .position(|n| n.kind == "check" && n.available())
                    .or_else(|| self.snap.steps.iter().position(|n| n.kind == "check"))
                    .ok_or("이 실행에 검사 노드가 없습니다.")?;
                if self.step()?.launchable() {
                    self.view(Tab::Check)
                } else {
                    return self.act("rt.desk_jobs", &[]);
                }
                return Ok(String::new());
            }
            _ => return Err(INVALID.into()),
        }
        self.view(Tab::Focus);
        Ok(String::new())
    }
}
impl State {
    pub(in crate::standalone) fn view_command(&mut self, cmd: &str) -> Reply<()> {
        if cmd == "n27" {
            let i = self
                .selection
                .first()
                .copied()
                .filter(|i| self.draft.nodes.get(*i).is_some_and(|n| n.agent()))
                .or_else(|| self.draft.nodes.iter().position(|n| n.agent()));
            if let Some(i) = i {
                self.selection = vec![i];
                return self.plan_action("plan.open", &[]);
            }
            return self.native_action("rt.usage", &[]);
        }
        if !matches!(self.screen, Screen::Run)
            && let Some(id) = self.linked_run().map(str::to_owned)
        {
            let selected = self
                .selection
                .first()
                .filter(|&&i| i < self.draft.nodes.len())
                .map(|&i| self.draft.node_id(i));
            if self.runner.snap.run != id {
                self.runner.open(&id)?;
            }
            if let Some(i) = self
                .runner
                .snap
                .steps
                .iter()
                .position(|s| Some(&s.id) == selected.as_ref())
            {
                self.runner.current = i;
            }
        }
        if self.runner.independent() && !self.runner.restore_previous()? {
            return self.native_action("rt.list", &[]);
        }
        if self.runner.snap.run.is_empty() {
            return self.native_action("rt.list", &[]);
        }
        let route = match cmd {
            "n25" => "rt.node",
            "n26" => "rt.focus",
            "n28" => "rt.focus.files",
            "n29" => "rt.focus.check",
            "n30" => "rt.diff",
            "n31" => "rt.team",
            "n32" => "rt.focus.question",
            "n33" => "rt.desk_events",
            "n34" => "rt.desk_git",
            _ => return Err(INVALID.into()),
        };
        self.native_action(route, &[])
    }
}
