//! File-level review and reversible staging in the current workflow inspector.
mod batch;
mod files;
mod lines;
mod retention;
use super::*;
use crate::standalone::ui::Page;
use crate::standalone::{Project, catalog};

impl State {
    pub(in crate::standalone::runner) fn project_action(
        &mut self,
        cmd: &str,
        args: &[String],
    ) -> Reply<()> {
        if cmd.starts_with("rt.rv_project_files") {
            return self.file_operation(cmd, args);
        }
        if cmd.starts_with("rt.rv_project_batch") {
            return self.batch_action(cmd, args);
        }
        let folder = &self.project.dir;
        let key = || self.runner.field(args);
        let response = match cmd {
            "rt.rv_projects" => call("review", &["projects"])?,
            "rt.rv_project_add" if !folder.is_empty() => {
                call("review", &["projects", "folder", folder])?
            }
            "rt.rv_project_pin" if !self.dirty && !self.saved.is_empty() => {
                let (p, d) = catalog::load(&catalog::folder()?, &self.saved)?;
                if p.dir != *folder || d != self.draft {
                    return Err(INVALID.into());
                }
                call("review", &["projects", "folder", folder, &self.saved])?
            }
            "rt.rv_project_here" => call(
                "review",
                &[
                    "projects",
                    "pin",
                    &self.runner.snap.run,
                    &self.runner.step()?.id,
                ],
            )?,
            "rt.rv_project_remove" => call("review", &["projects", "forget", key()?])?,
            "rt.rv_project_open" | "rt.rv_project_team" | "rt.rv_project_resume" => {
                let text = call("review", &["projects", "get", key()?])?;
                let fields = text.split('\t').collect::<Vec<_>>();
                let [dir, version, run, node] = fields.as_slice() else {
                    return Err(INVALID.into());
                };
                if cmd == "rt.rv_project_resume" {
                    if *run == "-" {
                        return Err("이 폴더에 기억한 실행이 없습니다.".into());
                    }
                    self.runner.open(run)?;
                    self.runner.current = self
                        .runner
                        .snap
                        .steps
                        .iter()
                        .position(|s| s.id == *node)
                        .ok_or(INVALID)?;
                    self.screen = Screen::Run;
                    return Ok(());
                }
                if self.dirty {
                    return Err("먼저 작업 중인 캔버스를 저장하세요.".into());
                }
                let (project, draft, saved) = if cmd == "rt.rv_project_team" {
                    if version.is_empty() {
                        return Err("저장한 캔버스를 기본 팀으로 지정하세요.".into());
                    }
                    let (p, d) = catalog::load(&catalog::folder()?, version)?;
                    if !p.dir.replace('/', r"\").eq_ignore_ascii_case(dir) {
                        return Err("기본 팀의 폴더가 달라졌습니다.".into());
                    }
                    (p, d, version.to_string())
                } else {
                    (Project::open(dir)?, Default::default(), String::new())
                };
                *self = Self {
                    project,
                    draft,
                    saved,
                    selection: vec![0],
                    screen: Screen::Home,
                    ..Self::default()
                };
                return Ok(());
            }
            _ => return Err(INVALID.into()),
        };
        self.runner.view(Tab::Projects);
        self.runner.choices = response
            .lines()
            .filter_map(|line| {
                line.split_once('\t').map(|(k, label)| {
                    (
                        label.trim_end_matches('\t').replace('\t', " · "),
                        k.to_string(),
                    )
                })
            })
            .collect();
        if !folder.is_empty() {
            self.runner.path = folder.clone();
            if !self.dirty {
                self.runner.ticket = self.saved.clone()
            }
        } else {
            self.runner.path.clear()
        }
        self.screen = Screen::Run;
        Ok(())
    }
}
impl Runner {
    pub(super) fn projects_page(&self) -> Page {
        let here = self.step().map_or_else(
            |_| String::new(),
            |s| format!("{} · {}", self.snap.run, s.id),
        );
        let mut q = Page::new(
            "작업 폴더",
            format!(
                "현재 캔버스  {}\n저장 버전  {}\n현재 실행  {}\n\n기억한 폴더  {} / 24\n기본 팀은 저장한 캔버스 버전을 엽니다. 실행 이어보기는 선택한 노드로 돌아가며 종료한 CLI를 다시 실행하지 않습니다.",
                if self.path.is_empty() {
                    "—"
                } else {
                    &self.path
                },
                if self.ticket.is_empty() {
                    "—"
                } else {
                    &self.ticket
                },
                if here.is_empty() { "—" } else { &here },
                self.choices.len()
            ),
        );
        if !self.choices.is_empty() {
            q.choice("기억한 폴더", "", &self.choices);
            q.btn("새 캔버스", "rt.rv_project_open");
            q.btn("기본 팀 열기", "rt.rv_project_team");
            q.btn("실행 이어보기", "rt.rv_project_resume");
            q.confirm(
                "목록에서 빼기",
                "rt.rv_project_remove",
                "선택한 폴더의 바로 가기만 지울까요? 파일과 실행 기록은 유지됩니다.",
            )
        }
        if !self.path.is_empty() {
            q.btn("원본 파일 작업", "rt.rv_project_files");
            q.btn("현재 폴더 기억", "rt.rv_project_add");
            if !self.ticket.is_empty() {
                q.btn("현재 버전 고정", "rt.rv_project_pin")
            }
        }
        if !here.is_empty() {
            q.btn("현재 실행과 역할 기억", "rt.rv_project_here")
        }
        q.btn("폴더 열기", "project");
        q.btn("저장한 초안", "library");
        q.btn("실행 목록", "rt.list");
        q.btn("캔버스", "home");
        q
    }
}

#[derive(Default)]
pub(super) struct Review {
    batch: batch::Batch,
    side: &'static str,
    retention: serde_json::Value,
    page: &'static str,
    stamp: String,
    current: String,
    selected: Vec<String>,
    rows: Vec<(String, String)>,
}
fn rows(text: &str) -> Vec<(String, String)> {
    text.lines()
        .filter_map(|s| {
            s.split_once('\t').map(|(key, label)| {
                (
                    format!("{} · {}", key, label.replace('\t', " · ")),
                    key.to_owned(),
                )
            })
        })
        .take(256)
        .collect()
}
fn packet(value: &str) -> Reply<(String, Vec<(String, String)>)> {
    let (key, rest) = value.split_once('\n').unwrap_or((value, ""));
    if key.len() != 64 || !key.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(INVALID.into());
    }
    Ok((key.into(), rows(rest)))
}
impl Runner {
    fn review_open(&mut self, page: &'static str, body: String) -> Reply<()> {
        let body = displayable(body)?;
        self.view(Tab::Review);
        self.review = Review {
            page,
            ..Default::default()
        };
        self.data = body;
        Ok(())
    }
    fn selected_diff(&self) -> Reply<String> {
        if self.review.selected.is_empty() {
            return Err("파일을 먼저 선택하세요.".into());
        }
        let mut body = String::new();
        for path in &self.review.selected {
            body.push_str(&call(
                "review",
                &["diff", &self.snap.run, &self.review.stamp, path],
            )?);
            if body.len() > 800000 {
                return Err("변경이 큽니다. 파일을 나눠 확인하세요.".into());
            }
        }
        Ok(body)
    }
    pub(super) fn review_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        if cmd.starts_with("rt.rv_line") {
            return self.line_action(cmd, args);
        }
        if cmd.starts_with("rt.rv_ret") {
            return self.retention_action(cmd, args);
        }
        let field = |i: usize| args.get(i).map(String::as_str).ok_or(INVALID);
        let run = self.snap.run.clone();
        let id = run.as_str();
        let page = self.review.page;
        let step = self.step()?.clone();
        match cmd {
            "rt.rv_files" | "rt.rv_changes" => {
                let stage = cmd == "rt.rv_files";
                let response = if stage {
                    call("review", &["files", id, &step.id])?
                } else {
                    call("review", &["changes", id])?
                };
                let (stamp, choices) = packet(&response)?;
                self.review_open(if stage { "stage" } else { "changes" }, String::new())?;
                self.review.stamp = stamp;
                self.review.rows = choices;
                if page == "stage" && stage {
                    self.review.current = self.path.clone()
                }
            }
            "rt.rv_view" | "rt.rv_mark" | "rt.rv_unmark" | "rt.rv_all"
                if matches!(page, "changes" | "series") =>
            {
                let key = field(0)?;
                if !self.review.rows.iter().any(|(_, s)| s == key) {
                    return Err(INVALID.into());
                }
                self.review.current = key.into();
                match cmd {
                    "rt.rv_mark" | "rt.rv_unmark" if page == "changes" => {
                        let linked = call("review", &["linked", id, &self.review.stamp, key])?;
                        for path in linked.lines() {
                            if !self.review.rows.iter().any(|(_, s)| s == path) {
                                return Err(INVALID.into());
                            }
                            self.review.selected.retain(|s| s != path);
                            if cmd == "rt.rv_mark" {
                                self.review.selected.push(path.to_owned())
                            }
                        }
                        if linked.lines().count() > 1 {
                            return Ok(
                                "이동한 파일의 출발·도착 경로를 함께 선택하거나 해제했습니다."
                                    .into(),
                            );
                        }
                    }
                    "rt.rv_view" => {
                        self.data =
                            displayable(call("review", &["diff", id, &self.review.stamp, key])?)?
                    }
                    "rt.rv_mark" if !self.review.selected.iter().any(|x| x == key) => {
                        if page == "series" && self.review.selected.len() >= 32 {
                            return Err("최대 32개 실행까지 선택하세요.".into());
                        }
                        self.review.selected.push(key.to_owned())
                    }
                    "rt.rv_unmark" => self.review.selected.retain(|s| s != key),
                    "rt.rv_all" => {
                        self.review.selected = self
                            .review
                            .rows
                            .iter()
                            .take(if page == "series" { 32 } else { 48 })
                            .map(|r| r.1.clone())
                            .collect()
                    }
                    _ => {}
                }
            }
            "rt.rv_plan" if page == "changes" => {
                let mut reason = String::new();
                if self.snap.state == "review" && !self.review.selected.is_empty() {
                    let reply = call(
                        "review",
                        &[
                            "required",
                            id,
                            &self.review.stamp,
                            &self.review.selected.join("\n"),
                        ],
                    )?;
                    let (files, notes) = super::desk::requirements(&reply)?;
                    reason = notes;
                    self.review.selected = files;
                }
                let changes = self.selected_diff()?;
                let undo = self.snap.state == "applied";
                if !undo && self.review.selected.len() == self.review.rows.len() {
                    return Err("전체 변경은 변경 검토에서 승인하세요.".into());
                }
                let message = if undo {
                    "표시된 변경을 되돌립니다. 원본과 적용 기록이 다르면 중지합니다."
                } else {
                    "선택한 변경만 작업 사본에 남기고 검사를 다시 진행합니다. 선택 전 파일은 체크포인트로 보존합니다."
                };
                self.data = displayable(format!("{message}\n{reason}\n\n{changes}"))?;
                self.review.page = if undo { "undo" } else { "select" };
            }
            "rt.rv_confirm" if matches!(page, "undo" | "select") => {
                let reply = call(
                    "review",
                    &[
                        page,
                        id,
                        &self.review.stamp,
                        &self.review.selected.join("\n"),
                    ],
                )?;
                self.open(id)?;
                return Ok(if page == "undo" {
                    "선택한 변경을 복원했습니다.".into()
                } else {
                    format!("선택한 사본을 다시 검사하세요. 이전 지점  {reply}")
                });
            }
            "rt.rv_revise" if page == "changes" => {
                self.review.page = "revise";
                self.data = call("review", &["backup", id])?;
            }
            "rt.rv_send" if page == "revise" => {
                let owner = field(0)?;
                call(
                    "review",
                    &["revise", id, &self.review.stamp, owner, field(1)?],
                )?;
                self.open(id)?;
                if let Some(i) = self.snap.steps.iter().position(|s| s.id == owner) {
                    self.current = i
                }
                return Ok(
                    "담당자와 후속 노드를 다시 준비했습니다. 모델 호출 전 작업 내용을 확인하세요."
                        .into(),
                );
            }
            "rt.rv_tree" if page == "stage" => {
                let (from, to) = (field(2)?.trim(), field(3)?.trim());
                let body = call(
                    "review",
                    &[
                        "move-plan",
                        id,
                        &step.id,
                        &step.attempt,
                        &self.review.stamp,
                        from,
                        to,
                    ],
                )?;
                self.review.selected = vec![from.into(), to.into()];
                self.review.page = "tree";
                self.data = displayable(body)?;
            }
            "rt.rv_tree_save" if page == "tree" => {
                let [from, to] = self.review.selected.as_slice() else {
                    return Err(INVALID.into());
                };
                call(
                    "review",
                    &[
                        "stage",
                        id,
                        &step.id,
                        &step.attempt,
                        &self.review.stamp,
                        "move-tree",
                        from,
                        to,
                    ],
                )?;
                self.review_action("rt.rv_files", &[])?;
                return Ok("선택한 파일을 작업 사본 안에서 함께 옮겼습니다.".into());
            }
            "rt.rv_move" | "rt.rv_remove" | "rt.rv_restore" if page == "stage" => {
                let name = field(0)?;
                let action = cmd.trim_start_matches("rt.rv_");
                let mut values = vec![
                    "stage",
                    id,
                    &step.id,
                    &step.attempt,
                    &self.review.stamp,
                    action,
                    name,
                ];
                if action == "move" {
                    values.push(field(1)?)
                }
                call("review", &values)?;
                self.path = name.into();
                self.review_action("rt.rv_files", &[])?;
                return Ok("작업 사본을 변경했습니다. 원본은 검토와 승인 후에 바뀝니다.".into());
            }
            "rt.rv_backup" => self.review_open("backup", call("review", &["backup", id])?)?,
            "rt.rv_export" if page == "backup" => {
                let data = displayable(call("review", &["export", id, field(0)?])?)?;
                self.data = format!("백업 내보내기 완료\n{data}\n\n{}", self.data)
            }
            "rt.rv_series" => {
                let list = rows(&call("review", &["list", id])?);
                self.review_open("series", String::new())?;
                self.review.rows = list;
                self.review.current = id.into();
                self.review.selected.push(id.into());
            }
            "rt.rv_report" if matches!(page, "series" | "report") => {
                if self.review.selected.is_empty() {
                    return Err("비교할 실행을 선택하세요.".into());
                }
                let raw = call("review", &["series", id, &self.review.selected.join(",")])?;
                let (stamp, body) = raw.split_once('\n').ok_or(INVALID)?;
                self.review.stamp = stamp.into();
                self.review.page = "report";
                self.data = displayable(body.into())?;
            }
            "rt.rv_note" if page == "report" => {
                call(
                    "review",
                    &[
                        "note",
                        id,
                        &self.review.selected.join(","),
                        &self.review.stamp,
                        field(0)?,
                        field(1)?,
                    ],
                )?;
                return self.review_action("rt.rv_report", &[]);
            }
            "rt.rv_jump" if page == "series" => {
                if !self
                    .review
                    .rows
                    .iter()
                    .any(|(_, key)| Some(key) == args.first())
                {
                    return Err(INVALID.into());
                }
                self.open(field(0)?)?;
            }
            _ => return Err(INVALID.into()),
        }
        Ok(String::new())
    }
    pub(super) fn review_page(&self) -> Page {
        if self.review.page.starts_with("batch") {
            return self.batch_page();
        }
        if self.review.page == "lines" {
            return self.line_page();
        }
        let r = &self.review;
        if r.is_retention() {
            return self.retention_page();
        }
        if r.is_file_operation() {
            return self.file_operation_page();
        }
        let title = match r.page {
            "series" | "report" => "프로젝트 누적 리뷰",
            "backup" => "원본 백업 · 검사 기록",
            "stage" => "작업 사본 · 파일 작업",
            "tree" => "폴더 이동 · 대상 검토",
            "undo" => "선택 변경 복원",
            "select" => "선택한 변경 다시 검사",
            "revise" => "수정 요청 · 담당자 지정",
            _ => "파일별 변경 검토",
        };
        let summary = match r.page {
            "changes" | "series" => format!(
                "{}개 중 {}개 선택\n{}\n\n{}",
                r.rows.len(),
                r.selected.len(),
                r.selected.join("\n"),
                self.data
            ),
            "stage" => format!(
                "{}\n선택한 텍스트 파일만 작업 사본에서 옮기거나 삭제합니다. 이동 대상은 기존에 지정한 빈 경로여야 합니다. 원본을 되돌리는 작업은 변경 검토의 Undo에서 진행하세요.",
                self.snap.run
            ),
            _ => self.data.clone(),
        };
        let mut q = Page::new(title, summary);
        match r.page {
            "changes" | "series" => {
                let series = r.page == "series";
                if !r.rows.is_empty() {
                    q.choice(
                        if series {
                            "같은 작업 폴더의 실행"
                        } else {
                            "파일"
                        },
                        &r.current,
                        &r.rows,
                    );
                    q.btn("선택 추가", "rt.rv_mark");
                    q.btn("선택 해제", "rt.rv_unmark");
                    q.btn(
                        if series {
                            "최근 32개"
                        } else {
                            "전체 선택"
                        },
                        "rt.rv_all",
                    );
                    if series {
                        q.btn("실행 열기", "rt.rv_jump");
                        q.btn("누적 비교", "rt.rv_report")
                    } else {
                        q.btn("파일 차이", "rt.rv_view");
                        q.btn("줄별 코드 리뷰", "rt.rv_lines");
                        if self.snap.state == "review" {
                            q.btn("수정 요청", "rt.rv_revise");
                            q.btn("선택 변경 검토", "rt.rv_plan")
                        }
                        if self.snap.state == "applied" {
                            q.btn("선택 복원 검토", "rt.rv_plan")
                        }
                    }
                }
                if !series {
                    q.btn("누적 리뷰", "rt.rv_series");
                    q.btn("백업 · 검사", "rt.rv_backup")
                }
            }
            "report" => {
                q.choice(
                    "개인 검토 판정",
                    "checked",
                    &[
                        ("내용 확인".into(), "checked".into()),
                        ("추가 수정 필요".into(), "changes_requested".into()),
                    ],
                );
                q.entry("의견 · 원본 적용 승인과 별도", 'm', "");
                q.btn("의견 저장", "rt.rv_note");
                q.btn("실행 선택", "rt.rv_series")
            }
            "stage" if !r.rows.is_empty() => {
                q.choice("파일", &r.current, &r.rows);
                q.choice("이동할 빈 경로", "", &r.rows);
                q.entry("원본 폴더 · 예) src", 'e', "");
                q.entry("대상 폴더 · 예) lib", 'e', "");
                q.btn("폴더 이동 검토", "rt.rv_tree");
                q.confirm(
                    "파일 이동",
                    "rt.rv_move",
                    "작업 사본의 파일을 선택한 빈 경로로 옮길까요?",
                );
                q.confirm(
                    "파일 삭제",
                    "rt.rv_remove",
                    "작업 사본에서 파일을 지울까요? 아직 승인되지 않은 편집은 사라집니다.",
                );
                q.confirm(
                    "원본으로 초기화",
                    "rt.rv_restore",
                    "선택한 파일의 편집을 버리고 작업 시작 시점으로 되돌릴까요?",
                );
                q.btn("파일 목록", "rt.files");
            }
            "backup" => {
                q.btn("백업 보관 관리", "rt.rv_ret");
                q.entry("내보낼 새 폴더 · 프로젝트 밖 절대 경로", 'e', "");
                q.confirm(
                    "원본 내보내기",
                    "rt.rv_export",
                    "선택 파일의 변경 전 텍스트가 평문으로 저장됩니다. 개인 폴더에 내보낼까요?",
                );
            }
            "tree" => {
                q.confirm("일괄 이동","rt.rv_tree_save","표시된 파일만 작업 사본에서 한 번에 이동할까요? 원본 반영에는 별도 승인이 필요합니다.");
                q.btn("파일 작업", "rt.rv_files");
            }
            "revise" => {
                let writers = self
                    .snap
                    .steps
                    .iter()
                    .filter(|s| matches!(s.kind.as_str(), "code" | "test") && s.state == "done")
                    .map(|s| (format!("{} · {}", s.id, s.label), s.id.clone()))
                    .collect::<Vec<_>>();
                if !writers.is_empty() {
                    q.choice("수정 담당자", "", &writers);
                    q.entry("수정 요청 · 해당 노드의 다음 작업에 포함", 'm', "");
                    q.confirm(
                        "다시 준비",
                        "rt.rv_send",
                        "기존 승인을 무효화하고 담당자와 후속 노드를 다시 준비할까요?",
                    );
                }
            }
            "undo" | "select" => {
                if r.page == "undo" {
                    q.confirm(
                        "선택 복원",
                        "rt.rv_confirm",
                        "선택한 파일을 적용 전 원본으로 복원할까요?",
                    )
                } else {
                    q.confirm(
                        "선택 사본 준비",
                        "rt.rv_confirm",
                        "기존 승인을 무효화하고 선택 변경만 남긴 뒤 다시 검사할까요?",
                    )
                }
                q.btn("파일 선택", "rt.rv_changes");
            }
            _ => {}
        }
        q.btn("변경 검토", "rt.diff");
        q.btn("노드로", "rt.node");
        q
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn every_review_form_decodes() {
        let projects = Runner {
            snap: Snapshot::parse(
                "r1",
                "running\t\tlocal\nx\tdone\tcodex\tWriter\tcode\t0\t0\t\ta1\t\t100\t28\t",
            )
            .unwrap(),
            tab: Tab::Projects,
            path: "profile".into(),
            ticket: "123".into(),
            choices: vec![("profile".into(), "id".into())],
            ..Default::default()
        };
        assert!(!projects.active());
        let frame = projects.projects_page().frame(3);
        assert!(work::Form::parse(frame.strip_prefix("FORM\t").unwrap()).is_some());
        for p in [
            "changes",
            "series",
            "report",
            "stage",
            "tree",
            "revise",
            "select",
            "undo",
            "backup",
            "ret_item",
            "ret_options",
            "ret_list",
            "files_form",
            "files_apply",
            "files_inspect",
            "files_history",
            "files_rebind",
            "files_preview",
        ] {
            let mut r = Runner::default();
            r.snap.state = "review".into();
            r.review.page = p;
            r.review.rows.push(("표시".into(), "id".into()));
            let page = r.review_page();
            let frame = page.frame(2);
            assert!(page.actions.len() <= 12);
            assert!(
                work::Form::parse(frame.strip_prefix("FORM\t").unwrap()).is_some(),
                "{p}"
            )
        }
    }
}
