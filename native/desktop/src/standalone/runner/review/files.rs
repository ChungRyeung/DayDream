//! Original-file actions are anchored to the PC project, never a bot or
//! remote run. Commit uses only the values already displayed in preview.
use super::*;

const FORM: &str = "files_form";
const APPLY: &str = "files_apply";
const HISTORY: &str = "files_history";
const INSPECT: &str = "files_inspect";
const REBIND: &str = "files_rebind";
const PREVIEW: &str = "files_preview";
impl Review {
    pub(in crate::standalone::runner) fn is_file_operation(&self) -> bool {
        if self.page.starts_with("batch") {
            return true;
        }
        matches!(
            self.page,
            FORM | APPLY | HISTORY | INSPECT | REBIND | PREVIEW
        )
    }
}
impl State {
    pub(super) fn file_operation(&mut self, cmd: &str, args: &[String]) -> Reply<()> {
        let folder = self.project.dir.clone();
        if folder.is_empty() {
            return Err("먼저 작업 폴더를 선택하세요.".into());
        }
        let request = |args: &[&str]| {
            let mut fields = vec!["fileset", folder.as_str()];
            fields.extend_from_slice(args);
            call("review", &fields)
        };
        let runner = &mut self.runner;
        let page = runner.review.page;
        let open = |runner: &mut Runner, id: &str| -> Reply<()> {
            let raw = request(&["inspect", id])?;
            let (stamp, body) = raw.split_once('\n').ok_or(INVALID)?;
            runner.review_open(INSPECT, format!("{folder}\n\n{body}"))?;
            runner.review.stamp = stamp.into();
            runner.review.current = id.into();
            if let Ok(mapping) = request(&["mapping", id])
                && let Some((from, to)) = mapping.split_once('\t')
            {
                runner.review.selected = vec![from.into(), to.into()];
                runner
                    .data
                    .push_str(&format!("\n\n초안에 반영할 수 있는 이동\n{from} → {to}"));
            }
            Ok(())
        };
        match cmd {
            "rt.rv_project_files" => runner.review_open(FORM,format!(
                "{folder}\n\n프로젝트 안의 상대 경로를 입력하세요. 대소문자까지 일치해야 합니다.\n• 새 폴더는 대상 경로만 지정합니다. 한 번에 16단계까지 만듭니다.\n• 이동은 파일 또는 폴더 전체를 기존 상위 폴더 아래 새 이름으로 옮깁니다. 대소문자만 바꾸는 것도 가능합니다.\n• 바이너리 복사는 후보를 유지하고 같은 확장자의 대상을 만들거나 교체합니다. 삭제는 원본 한 개만 지정하세요.\n• 폴더 최대 256개 항목, 합계 32 MiB. 이미지·폰트·WAV·BIN은 각각 최대 8 MiB입니다.\n\n이 작업은 PC에서만 승인할 수 있습니다. 에이전트에 파일을 전송하지 않습니다."))?,
            "rt.rv_project_files_rebind" if page==INSPECT && runner.review.selected.len()==2 => {
                let mut rows=vec![("현재 캔버스 · 미저장 편집 포함".into(),"current".into())];
                rows.extend(catalog::recent(&catalog::folder()?));
                runner.review.page=REBIND;
                runner.review.rows=rows;
                runner.data=format!("{} → {}\n\n현재 캔버스를 고르면 편집 중인 내용의 경로만 바꿉니다. 보관함 초안은 같은 프로젝트의 기록만 새 버전으로 저장합니다. 기존 초안과 실행은 유지합니다. 에이전트 지시문 속 경로는 직접 확인하세요.",runner.review.selected[0],runner.review.selected[1]);
            }
            "rt.rv_project_files_check" | "rt.rv_project_files_commit" if matches!(page,REBIND|PREVIEW) => {
                let commit=cmd=="rt.rv_project_files_commit";
                if commit!=(page==PREVIEW){return Err(INVALID.into())}
                let id=if commit {runner.review.stamp.as_str()} else {args.first().ok_or(INVALID)?.as_str()};
                if !runner.review.rows.iter().any(|(_,key)|key==id){return Err(INVALID.into())}
                let [src,dst]=runner.review.selected.as_slice() else {return Err(INVALID.into())};
                if request(&["mapping",&runner.review.current])?!=format!("{src}\t{dst}") {
                    return Err("이동 기록이 달라졌습니다. 상세 보기를 다시 여세요.".into())
                }
                let project=Project::open(&folder)?;
                let store=catalog::folder()?;
                let (draft,text)=catalog::relocated(&store,id,&project,&self.draft,src,dst)?;
                let destination=if id=="current" {"현재 캔버스 · 편집 후 저장 필요"}else{"보관함 · 별도 버전으로 저장"};
                let message=format!("{destination}\n{text}\n\n작업 파일·검사 및 역할별 읽기·쓰기·전송 허용 경로가 함께 바뀝니다. 이 단계에서는 파일을 전송하거나 실행하지 않습니다.");
                if !commit {
                    runner.review.stamp=id.into();
                    runner.review.page=PREVIEW;
                    runner.data=displayable(message)?;
                }else{
                    if runner.data!=message {return Err("초안이 달라졌습니다. 다시 확인하세요.".into())}
                    self.project=project;
                    if id=="current" {
                        self.change(draft)?;
                        self.file.clear();
                        self.home();
                        self.notice="이동한 경로를 캔버스에 연결했습니다. 저장하면 새 버전이 됩니다.".into();
                        return Ok(())
                    }
                    let new_id=catalog::save(&store,&self.project,&draft)?;
                    self.notice=format!("경로를 반영한 초안을 보관함에 저장했습니다. {new_id}");
                    let operation=runner.review.current.clone();
                    open(runner,&operation)?;
                }
            }
            "rt.rv_project_files_plan" if page==FORM => {
                let [kind,source,target]=args else{return Err(INVALID.into())};
                let (source,target)=(source.trim(),target.trim());
                if (kind=="mkdir")!=source.is_empty() || (kind=="remove")!=target.is_empty() {
                    return Err("이동과 복사는 두 경로를, 폴더 생성은 대상만, 삭제는 원본만 지정하세요.".into())
                }
                let raw=request(&["plan",kind,source,target])?;
                let (stamp,body)=raw.split_once('\n').ok_or(INVALID)?;
                runner.review_open(APPLY,format!("{folder}\n\n{body}\n\n원본에 바로 반영됩니다. 기존 실행의 작업 사본은 유지됩니다. 이동 후 상세 화면에서 해당 경로를 초안에 연결할 수 있습니다."))?;
                runner.review.stamp=stamp.into();
                runner.review.selected=vec![kind.clone(),source.into(),target.into()];
            }
            "rt.rv_project_files_history" => {
                let list=request(&["list"])?;
                let entries=rows(&list);
                let label=if entries.is_empty() {"기록이 없습니다."}else{"최근 256건까지 표시합니다. 내용을 확인한 뒤 복원할 수 있습니다."};
                runner.review_open(HISTORY,format!("{folder}\n\n{label}"))?;
                runner.review.rows=entries;
            }
            "rt.rv_project_files_inspect" if page==HISTORY => {
                let id=args.first().ok_or(INVALID)?;
                if !runner.review.rows.iter().any(|(_,key)|key==id){return Err(INVALID.into())}
                open(runner,id)?;
            }
            "rt.rv_project_files_apply" if page==APPLY => {
                let [kind,source,target]=runner.review.selected.as_slice() else{return Err(INVALID.into())};
                let id=request(&["apply",kind,source,target,&runner.review.stamp])?;
                self.notice="원본에 반영했습니다. 작업 기록에서 되돌릴 수 있습니다.".into();
                self.project=Project::open(&folder)?;
                open(runner,&id)?;
            }
            "rt.rv_project_files_undo" if page==INSPECT && runner.review.stamp.len()==64 => {
                let id=request(&["undo",&runner.review.current,&runner.review.stamp])?;
                self.notice="파일 작업을 되돌렸습니다.".into();
                self.project=Project::open(&folder)?;
                open(runner,&id)?;
            }
            _=>return Err(INVALID.into())
        }
        self.screen = Screen::Run;
        Ok(())
    }
}
impl Runner {
    pub(super) fn file_operation_page(&self) -> Page {
        let review = &self.review;
        let title = match review.page {
            FORM => "원본 파일 작업",
            APPLY => "적용 전 확인",
            HISTORY => "원본 작업 기록",
            REBIND => "초안 경로 연결",
            PREVIEW => "경로 변경 확인",
            _ => "원본 작업 상세",
        };
        let mut page = Page::new(title, self.data.clone());
        match review.page {
            FORM => {
                page.choice(
                    "작업",
                    "move",
                    &[
                        ("파일·폴더 이동 또는 이름 변경".into(), "move".into()),
                        ("폴더 생성 · 대상 경로만 입력".into(), "mkdir".into()),
                        ("바이너리 복사·교체".into(), "binary".into()),
                        ("바이너리 삭제".into(), "remove".into()),
                    ],
                );
                page.entry("원본 · 예) assets/Icons", 'e', "");
                page.entry("대상 · 예) assets/icons", 'e', "");
                page.btn("변경 미리보기", "rt.rv_project_files_plan");
                page.btn("여러 작업과 코드 함께 승인","rt.rv_project_batch");
                page.btn("묶음 기록 · 복구","rt.rv_project_batch_list");
            }
            REBIND => {
                page.choice("캔버스 · 최근 저장본","current",&review.rows);
                page.btn("경로 확인","rt.rv_project_files_check");
            }
            PREVIEW => page.confirm("경로 반영","rt.rv_project_files_commit","표시한 파일과 역할별 접근 경로를 반영할까요? 기존 보관함 버전은 덮어쓰지 않습니다."),
            APPLY => page.confirm(
                "승인·적용",
                "rt.rv_project_files_apply",
                "표시된 원본 작업을 승인할까요? 파일이 달라졌으면 적용하지 않습니다.",
            ),
            HISTORY if !review.rows.is_empty() => {
                page.choice("원본 작업 기록", "", &review.rows);
                page.btn("상세 보기", "rt.rv_project_files_inspect");
            }
            INSPECT if review.stamp.len() == 64 => page.confirm(
                "원본 되돌리기",
                "rt.rv_project_files_undo",
                "이 작업을 되돌릴까요? 적용한 내용이 달라졌으면 복원하지 않습니다.",
            ),
            _ => {}
        }
        if review.page == INSPECT && review.selected.len() == 2 {
            page.btn("초안 경로 연결", "rt.rv_project_files_rebind")
        }
        if review.page != FORM {
            page.btn("원본 파일 작업", "rt.rv_project_files")
        }
        if review.page != HISTORY {
            page.btn("작업 기록", "rt.rv_project_files_history")
        }
        page.btn("작업 폴더", "rt.rv_projects");
        page.btn("캔버스", "home");
        page
    }
}
