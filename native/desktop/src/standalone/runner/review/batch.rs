use super::*;
use serde_json::Value;
#[derive(Default)]
pub(in crate::standalone::runner) struct Batch {
    folder: String,
    rows: Vec<[String; 3]>,
    run: String,
    preview: Value,
    runs: Vec<(String, String)>,
}
impl State {
    pub(super) fn batch_action(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        let folder = self.project.dir.clone();
        if folder.is_empty() {
            return Err("작업 폴더를 먼저 여세요.".into());
        }
        let request = |a: &[&str]| {
            let mut f = vec!["batch", &folder];
            f.extend_from_slice(a);
            call("review", &f)
        };
        let runner = &mut self.runner;
        let page = runner.review.page;
        let b = &mut runner.review.batch;
        if !matches!(cmd, "rt.rv_project_batch" | "rt.rv_project_batch_list") && b.folder != folder
        {
            return Err(INVALID.into());
        }
        let field = |i: usize| args.get(i).map(|s| s.trim()).ok_or(INVALID);
        let mut response = None;
        match cmd {
            "rt.rv_project_batch" => {
                let mut runs = vec![("파일 작업만".into(), "-".into())];
                runs.extend(
                    call("list", &[])?
                        .lines()
                        .filter_map(|line| {
                            let mut f = line.splitn(3, '\t');
                            let id = f.next()?;
                            (f.next()? == "review")
                                .then(|| (format!("{} · {id}", f.next().unwrap_or("")), id.into()))
                        })
                        .take(250),
                );
                runner.review_open("batch", String::new())?;
                runner.review.batch = Batch {
                    folder,
                    run: "-".into(),
                    runs,
                    ..Default::default()
                };
            }
            "rt.rv_project_batch_list" => {
                let list = request(&["list"])?;
                runner.review_open(
                    "batch_list",
                    format!(
                        "{folder}\n{}",
                        if list.is_empty() {
                            "원본 작업 묶음 기록이 없습니다."
                        } else {
                            "중단된 작업은 자동으로 재개되지 않습니다."
                        }
                    ),
                )?;
                runner.review.rows = rows(&list);
                runner.review.batch.folder = folder;
            }
            "rt.rv_project_batch_add"
            | "rt.rv_project_batch_pop"
            | "rt.rv_project_batch_prepare"
                if page == "batch" =>
            {
                b.run = field(0)?.into();
                if !b.runs.iter().any(|(_, id)| id == &b.run) {
                    return Err(INVALID.into());
                }
                if cmd.ends_with("_pop") {
                    b.rows.pop();
                } else if cmd.ends_with("_add") {
                    let row = [
                        field(1)?.to_string(),
                        field(2)?.to_string(),
                        field(3)?.to_string(),
                    ];
                    if b.rows.len() >= 8
                        || row.iter().any(|s| s.contains(['\r', '\n', '\t']))
                        || row[1].is_empty()
                        || (row[0] == "remove") != row[2].is_empty()
                    {
                        return Err("최대 8개입니다. 삭제는 원본만, 이동과 복사는 원본과 대상을 모두 입력하세요.".into());
                    }
                    b.rows.push(row);
                } else {
                    if !field(2)?.is_empty() || !field(3)?.is_empty() {
                        return Err("입력한 작업을 목록에 추가하세요.".into());
                    }
                    let raw = b
                        .rows
                        .iter()
                        .map(|f| f.join("\t"))
                        .collect::<Vec<_>>()
                        .join("\n");
                    response = Some(request(&[
                        "prepare",
                        if b.run == "-" { "" } else { &b.run },
                        &raw,
                    ])?);
                }
            }
            "rt.rv_project_batch_open" if page == "batch_list" => {
                response = Some(request(&["preview", field(0)?, "resume"])?);
            }
            "rt.rv_project_batch_resume"
            | "rt.rv_project_batch_undo"
            | "rt.rv_project_batch_keep"
                if page == "batch_preview" =>
            {
                response = Some(request(&[
                    "preview",
                    b.preview["id"].as_str().ok_or(INVALID)?,
                    cmd.trim_start_matches("rt.rv_project_batch_"),
                ])?);
            }
            "rt.rv_project_batch_commit" if page == "batch_preview" => {
                let v = &b.preview;
                let stamp = v["stamp"].as_str().ok_or(INVALID)?;
                if v["allowed"] != true || Some(field(0)?) != stamp.get(..8) {
                    return Err("현재 표시된 지문 앞 8자를 입력하세요.".into());
                }
                let id = v["id"].as_str().ok_or(INVALID)?;
                let result = request(&[
                    "commit",
                    id,
                    v["action"].as_str().ok_or(INVALID)?,
                    stamp,
                    field(0)?,
                ]);
                self.notice = match result {
                    Ok(s) => format!("작업 상태 · {s}"),
                    Err(e) => format!("중단됨 · {e} · 기록에서 남은 단계를 검토하세요."),
                };
                response = Some(request(&["preview", id, "resume"])?);
                if let Ok(project) = Project::open(&folder) {
                    self.project = project;
                }
            }
            _ => return Err(INVALID.into()),
        }
        if let Some(response) = response {
            let data: Value = serde_json::from_str(&response).map_err(|_| INVALID)?;
            runner.data = displayable(data["summary"].as_str().ok_or(INVALID)?.into())?;
            runner.review.batch.preview = data;
            runner.review.page = "batch_preview";
        }
        self.screen = Screen::Run;
        Ok(())
    }
}
impl Runner {
    pub(super) fn batch_page(&self) -> Page {
        let b = &self.review.batch;
        let mut q = Page::new("여러 작업과 코드 함께 승인", &self.data);
        match self.review.page {
            "batch" => {
                q.body = format!(
                    "{}\n코드 먼저 · 최대 8건 · 경로 중복 금지 · Undo는 역순\n{}\n\n선택한 코드는 같은 폴더의 승인 대기 실행이어야 합니다.",
                    b.folder,
                    b.rows
                        .iter()
                        .enumerate()
                        .map(|(i, a)| format!("{}. {} · {} → {}", i + 1, a[0], a[1], a[2]))
                        .collect::<Vec<_>>()
                        .join("\n")
                );
                q.choice("코드 실행", &b.run, &b.runs);
                q.choice(
                    "작업",
                    "move",
                    &[
                        ("파일·폴더 이동".into(), "move".into()),
                        ("바이너리 복사·교체".into(), "binary".into()),
                        ("바이너리 삭제".into(), "remove".into()),
                    ],
                );
                q.entry("원본", 'e', "");
                q.entry("대상", 'e', "");
                q.btn("목록에 추가", "rt.rv_project_batch_add");
                if !b.rows.is_empty() {
                    q.btn("마지막 작업 삭제", "rt.rv_project_batch_pop");
                    q.btn("묶음 검토", "rt.rv_project_batch_prepare");
                }
            }
            "batch_list" => {
                if !self.review.rows.is_empty() {
                    q.choice("작업 묶음", "", &self.review.rows);
                    q.btn("기록 · 복구", "rt.rv_project_batch_open");
                }
            }
            "batch_preview" => {
                let v = &b.preview;
                if v["allowed"] == true {
                    let stamp = v["stamp"].as_str().unwrap_or_default();
                    q.body.insert_str(0, &format!("확인 지문  {stamp}\n\n"));
                    q.entry("지문 앞 8자", 'e', "");
                    q.confirm(match v["action"].as_str(){Some("keep")=>"현재 상태 유지 · 종료",Some("undo")=>"역순 복원 승인",_=>"남은 단계 승인"},"rt.rv_project_batch_commit","표시된 상태와 남은 작업을 확인했나요? 원본 파일과 복구 기록이 변경될 수 있습니다.");
                }
                let state = v["state"].as_str().unwrap_or_default();
                if matches!(state, "preview" | "applying") {
                    q.btn("남은 단계 검토", "rt.rv_project_batch_resume");
                }
                if matches!(state, "applied" | "applying" | "undoing") {
                    q.btn("역순 Undo 검토", "rt.rv_project_batch_undo");
                }
                if matches!(state, "preview" | "applying" | "undoing") {
                    q.btn("현재 상태 유지 검토", "rt.rv_project_batch_keep");
                }
            }
            _ => {}
        }
        if self.review.page != "batch_list" {
            q.btn("묶음 기록 · 복구", "rt.rv_project_batch_list");
        }
        q.btn("원본 파일 작업", "rt.rv_project_files");
        q
    }
}
