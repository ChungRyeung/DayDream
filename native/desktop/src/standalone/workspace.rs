//! PC-only pre-run editor. A modal preview holds the original source hash
//! until an explicit submission. Only a fresh manual run receives edits.
use super::{
    Screen, State,
    live::{INVALID, Reply},
    ui::Page,
};
use dd_client::call;
use serde_json::{Value, json};

fn tr(ko: &'static str, en: &'static str) -> &'static str {
    if crate::prefs::english() { en } else { ko }
}
fn data(fields: &[&str]) -> Reply<Value> {
    serde_json::from_str(&call("workspace", fields)?).map_err(|_| INVALID.into())
}
fn field<'a>(v: &'a Value, key: &str) -> Reply<&'a str> {
    v[key].as_str().ok_or_else(|| INVALID.into())
}
#[derive(Default)]
pub(super) struct Panel {
    tab: &'static str,
    file: String,
    original: String,
    hash: String,
    text: String,
    staged: String,
    plan: String,
    seal: String,
    summary: String,
    branch: String,
    refs: Vec<(String, String)>,
    target: String,
    copy: String,
}
fn eol(prior: &str, body: &str) -> String {
    let body = body.replace("\r\n", "\n");
    if prior.contains("\r\n") {
        body.replace('\n', "\r\n")
    } else {
        body
    }
}
impl State {
    fn ws_file(&self, args: &[String]) -> Reply<String> {
        let name = args.first().ok_or(INVALID)?;
        self.project.resolve(name)?;
        Ok(name.replace('\\', "/"))
    }
    fn ws_selection(&self) -> (Vec<String>, Vec<String>) {
        let paths = |items: &[String]| {
            items
                .iter()
                .map(|s| s.replace('\\', "/"))
                .collect::<Vec<_>>()
        };
        (paths(&self.draft.files), paths(&self.draft.tests))
    }
    pub(super) fn workspace_action(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        if self.project.dir.is_empty() {
            self.screen = Screen::Open;
            return Ok(());
        }
        let dir = &self.project.dir;
        if cmd == "n37" || cmd == "ws.open" {
            if cmd == "ws.open" {
                self.file = args.first().ok_or(INVALID)?.clone();
                self.project.resolve(&self.file)?;
            }
            self.screen = Screen::Workspace;
            self.workspace.tab = "files";
            return Ok(());
        }
        if !matches!(self.screen, Screen::Workspace) {
            return Err(INVALID.into());
        }
        let (mut files, tests) = self.ws_selection();
        match cmd {
            "ws.files" => self.workspace.tab = "files",
            "ws.edit" => {
                let file = self.ws_file(args)?;
                let image = data(&["read", dir, &file])?;
                let body = field(&image, "body")?.to_string();
                if body.encode_utf16().count() > 60000 {
                    return Err("편집기는 60,000자까지 열 수 있습니다.".into());
                }
                self.file = args[0].clone();
                let p = &mut self.workspace;
                p.tab = "edit";
                p.file = file;
                p.original = body.clone();
                p.hash = field(&image, "hash")?.to_owned();
                p.text = body;
            }
            "ws.edit_back" => self.workspace.tab = "edit",
            "ws.preview" if self.workspace.tab == "edit" => {
                let p = &mut self.workspace;
                p.text = eol(&p.original, args.first().ok_or(INVALID)?);
                if tests.contains(&p.file) {
                    return Err(
                        "직접 편집할 소스는 코드로 지정하세요. 테스트는 별도 파일을 지정합니다."
                            .into(),
                    );
                }
                if !files.contains(&p.file) {
                    files.push(p.file.clone())
                }
                let raw =
                    json!({"file":p.file,"hash":p.hash,"body":p.text,"files":files,"tests":tests})
                        .to_string();
                let plan = data(&["manual", dir, &raw])?;
                p.summary = format!(
                    "{}\n{}\n{}\n\n{}",
                    if tests.is_empty() {
                        tr("변경 제안만 · 원본 적용 없음", "Proposal only · no apply")
                    } else {
                        tr(
                            "사본 제출 후 검사와 별도 승인 필요",
                            "Requires verification and separate approval",
                        )
                    },
                    files.join(" · "),
                    tests.join(" · "),
                    field(&plan, "diff")?
                );
                p.plan = raw;
                p.seal = field(&plan, "seal")?.to_string();
                p.tab = "preview";
            }
            "ws.submit" if self.workspace.tab == "preview" => {
                let p = &self.workspace;
                let id = call("workspace", &["manual", dir, &p.plan, &p.seal])?;
                self.runner.open(id.trim())?;
                self.workspace = Panel::default();
                self.screen = Screen::Run;
            }
            "ws.staged" | "ws.unstaged" | "ws.all" | "ws.run" => {
                let file = self.ws_file(args)?;
                let mode = cmd.trim_start_matches("ws.");
                let v = data(&["diff", dir, mode, &file, &self.runner.snap.run])?;
                self.file = args[0].clone();
                self.workspace.summary = format!("Git · {mode} · {file}\n\n{}", field(&v, "diff")?);
                self.workspace.staged.clear();
                self.workspace.tab = "files";
            }
            "ws.branches" => {
                let file = self.ws_file(args)?;
                let refs = data(&["refs", dir])?;
                self.file = args[0].clone();
                let p = &mut self.workspace;
                p.file = file;
                p.refs = refs
                    .as_array()
                    .ok_or(INVALID)?
                    .iter()
                    .filter_map(|r| {
                        Some((
                            format!(
                                "{} · {} · {}",
                                r["kind"].as_str()?,
                                r["label"].as_str()?,
                                r["commit"].as_str()?.get(..10)?
                            ),
                            r["key"].as_str()?.to_string(),
                        ))
                    })
                    .collect();
                if p.refs.is_empty() {
                    return Err("로컬 브랜치가 없습니다.".into());
                }
                p.summary.clear();
                p.staged.clear();
                p.tab = "branches";
            }
            "ws.compare" | "ws.copy_preview" => {
                let p = &mut self.workspace;
                let [key, name] = args else {
                    return Err(INVALID.into());
                };
                if !p.refs.iter().any(|(_, v)| v == key) {
                    return Err(INVALID.into());
                }
                p.target = name.clone();
                p.branch = key.clone();
                if cmd == "ws.compare" {
                    let v = data(&["diff", dir, "branch", &p.file, key])?;
                    p.summary = field(&v, "diff")?.to_owned();
                    p.staged = field(&v, "body")?.to_owned();
                    let original = data(&["read", dir, &p.file])?;
                    p.original = field(&original, "body")?.to_owned();
                    p.hash = field(&original, "hash")?.to_owned();
                    p.tab = "branch_view";
                } else {
                    if !files.contains(&p.file) && !tests.contains(&p.file) {
                        files.push(p.file.clone())
                    }
                    files.extend(tests);
                    p.plan = json!(files).to_string();
                    let v = data(&["copy", dir, key, name, &p.plan])?;
                    p.summary = format!(
                        "{}\n{}\n{} bytes\n\n{}",
                        field(&v, "dest")?,
                        field(&v, "commit")?,
                        v["bytes"],
                        files.join("\n")
                    );
                    p.seal = field(&v, "seal")?.to_string();
                    p.tab = "copy";
                }
            }
            "ws.take" if self.workspace.tab == "branch_view" => {
                let p = &mut self.workspace;
                p.text = eol(&p.original, &p.staged);
                p.tab = "edit";
            }
            "ws.copy" if self.workspace.tab == "copy" => {
                let p = &mut self.workspace;
                p.copy = call(
                    "workspace",
                    &["copy", dir, &p.branch, &p.target, &p.plan, &p.seal],
                )?;
                p.tab = "created";
            }
            "ws.switch" if self.workspace.tab == "created" => {
                self.open(&self.workspace.copy.clone())?
            }
            "ws.back" => self.workspace.tab = "branches",
            _ => return Err(INVALID.into()),
        }
        Ok(())
    }

    pub(super) fn workspace_page(&self) -> Page {
        let p = &self.workspace;
        let mut q = Page::new(
            tr("작업 공간 · 파일과 Git", "Workspace · Files and Git"),
            &self.project.dir,
        );
        match p.tab {
            "edit" => {
                q.body.push_str(&format!("\n{}\n{}\n{}\n{}",p.file,
                    tr("모델 호출 없이 새 작업 사본으로 제출합니다. 원본은 승인 전까지 유지됩니다.","Submit a manual working copy. No models run. The original remains unchanged until approval."),
                    self.draft.files.join(" · "),self.draft.tests.join(" · ")));
                q.entry(&p.file, 'm', &p.text);
                q.btn(tr("변경 검토", "Preview changes"), "ws.preview");
                q.confirm(
                    tr("편집 닫기", "Close editor"),
                    "ws.files",
                    tr("미제출 편집을 닫을까요?", "Discard unsubmitted edits?"),
                );
                return q;
            }
            "preview" => {
                q.body = p.summary.clone();
                q.confirm(
                    tr("사본으로 제출", "Submit working copy"),
                    "ws.submit",
                    tr(
                        "검토한 내용을 새 수동 실행에 제출할까요?",
                        "Submit this preview as a new manual run?",
                    ),
                );
                q.btn(tr("편집 계속", "Edit"), "ws.edit_back");
                return q;
            }
            "branches" => {
                q.body.push_str(&format!("\n{}\n{}\n{}\n{}",p.file,self.draft.files.join(" · "),self.draft.tests.join(" · "),
                tr("선택한 파일과 테스트를 커밋에서 읽어 별도 폴더에 저장합니다. 원격·이력·설정은 복사하지 않습니다.","Copy selected files and tests from the specified commit, without history, remotes or configuration.")));
                q.choice(
                    tr("브랜치 · 작업 트리", "Branch · worktree"),
                    &p.branch,
                    &p.refs,
                );
                q.entry(
                    tr("새 폴더와 브랜치 이름", "New folder and branch"),
                    'e',
                    &p.target,
                );
                q.btn(tr("현재 파일과 비교", "Compare file"), "ws.compare");
                q.btn(
                    tr("독립 사본 검토", "Preview independent copy"),
                    "ws.copy_preview",
                );
            }
            "branch_view" => {
                q.body = p.summary.clone();
                q.btn(tr("편집 초안에 가져오기", "Use in editor"), "ws.take");
                q.btn(tr("다른 커밋", "Other commit"), "ws.back");
            }
            "copy" => {
                q.body = p.summary.clone();
                q.confirm(tr("독립 사본 만들기","Create independent copy"),"ws.copy",tr("새 폴더에 선택한 파일만 저장하고 별도 Git 인덱스에 추가할까요? 커밋하지 않습니다.","Stage only these files in a new local Git folder? No commit will be created."));
                q.btn(tr("다시 선택", "Back"), "ws.back");
            }
            "created" => {
                q.body = p.copy.clone();
                q.confirm(
                    tr("사본 열기", "Open copy"),
                    "ws.switch",
                    tr(
                        "새 폴더로 전환하고 파일 선택을 초기화할까요?",
                        "Open the new folder and clear file selection?",
                    ),
                );
            }
            _ => {
                q.body.push_str(&format!(
                    "\n{}  {}\n{}  {}\n\n{}",
                    tr("코드", "Code"),
                    self.draft.files.join(" · "),
                    tr("테스트", "Tests"),
                    self.draft.tests.join(" · "),
                    p.summary
                ));
                if !self.project.files.is_empty() {
                    let paths = self
                        .project
                        .files
                        .iter()
                        .map(|s| (s.clone(), s.clone()))
                        .collect::<Vec<_>>();
                    q.choice(tr("파일", "File"), &self.file, &paths);
                    q.btn(tr("편집", "Edit"), "ws.edit");
                    q.btn(tr("스테이징", "Staged"), "ws.staged");
                    q.btn(tr("미스테이징", "Unstaged"), "ws.unstaged");
                    q.btn(tr("전체 변경", "All changes"), "ws.all");
                    if !self.runner.snap.run.is_empty() {
                        q.btn(tr("이번 실행", "Current run"), "ws.run");
                    }
                    q.btn(
                        tr("브랜치 · 작업 트리", "Branches · worktrees"),
                        "ws.branches",
                    );
                }
                q.btn(tr("코드 · 테스트 선택", "Select code and tests"), "files");
                q.btn(tr("프로젝트 권한", "Project permissions"), "au.policy.open");
                q.btn(tr("캔버스", "Canvas"), "home");
                return q;
            }
        }
        q.btn(tr("파일로", "Files"), "ws.files");
        q
    }
}
