//! Import only an explicit file or an already selected local record. The
//! original document and project remain untouched. Paths in a graph never
//! trigger discovery of a folder without a user-selected destination.
use super::*;
use crate::standalone::{Project, project};
use std::{fs, io::Read, path::Path};

pub(super) fn read_file(name: &str) -> Result<String> {
    let path = Path::new(name.trim().trim_matches('"'));
    if !path.is_absolute()
        || !path
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("json"))
        || !path.parent().is_some_and(project::directory)
        || !project::plain(path)
    {
        return Err("로컬 JSON 파일의 절대 경로를 입력하세요.");
    }
    let mut raw = String::new();
    let error = "512 KiB 이내 UTF-8 워크플로우 파일을 선택하세요.";
    if fs::File::open(path)
        .map_err(|_| error)?
        .take(524289)
        .read_to_string(&mut raw)
        .map_err(|_| error)?
        > 524288
    {
        return Err(error);
    }
    Ok(raw)
}

fn resolve_block(pin: &Value) -> Result<Value> {
    if pin.get("nodes").is_some() {
        if pin["nodes"]
            .as_array()
            .is_some_and(|list| list.iter().all(|n| n["kind"] == "Agent"))
        {
            return blocks::embedded(pin, pin);
        }
        let flat = call("subflow", &["interface", &pin.to_string()])
            .map_err(|_| "하위 흐름의 입출력과 중첩된 버전을 확인하세요.")?;
        let definition: Value = serde_json::from_str(&flat).map_err(|_| BAD)?;
        return blocks::embedded(pin, &definition);
    }
    let name = pin["name"].as_str().ok_or(BAD)?;
    let ver = pin["version"].as_u64().ok_or(BAD)?.to_string();
    let message = "보관함에서 일치하는 하위 워크플로우 버전을 찾을 수 없습니다.";
    let txt = call("subflow", &["inspect", name, &ver]).map_err(|_| message)?;
    let stored: Value = serde_json::from_str(&txt).map_err(|_| message)?;
    if pin != &stored["pin"] {
        return Err(message);
    }
    Ok(blocks::block(pin, &stored["definition"], (0, 0))?.detail)
}

impl State {
    pub(in crate::standalone) fn stage_document(
        &mut self,
        raw: &str,
    ) -> std::result::Result<(), String> {
        let (dir, draft) = Draft::import_review(raw, resolve_block)?;
        let mut files = draft.files.clone();
        files.extend(draft.targets.iter().map(|p| format!("+ {p} · 새 경로")));
        files.extend_from_slice(&draft.tests);
        self.editor.preview = format!(
            "{} · 노드 {}개 · 연결 {}개\n원본 폴더  {}\n\n{}\n\n선택한 폴더의 같은 상대 경로로 열립니다. 파일은 변경하지 않습니다.",
            draft.name,
            draft.nodes.len(),
            draft.edges.len(),
            dir,
            files.join("\n")
        );
        if !draft.cost_plan.is_null() {
            self.editor.preview.push_str(&format!(
                "\n\n{} · 프로젝트 API 예산과 별도로 적용",
                dd_client::cost::summary(&draft.cost_plan)?
            ));
        }
        if draft.execution_version == Some(1) {
            self.editor.preview.push_str("\n\n실행 규칙 v1 유지 · 정적 분기는 실행 준비 전에 답을 지정하세요. 고급 구성에서 v2로 전환할 수 있습니다.");
        }
        self.editor.incoming = Some((dir, draft));
        self.panel("copy");
        Ok(())
    }
    pub(in crate::standalone) fn import_copy(&mut self, folder: &str) -> Result<()> {
        let project = Project::open(folder.trim())?;
        let (_, draft) = self.editor.incoming.as_ref().ok_or(BAD)?;
        for file in draft.files.iter().chain(&draft.tests) {
            project.resolve(file)?;
        }
        project.validate_targets(&draft.targets)?;
        draft.json(&project.dir)?;
        let (_, draft) = self.editor.incoming.take().ok_or(BAD)?;
        self.project = project;
        self.draft = draft;
        self.undo.clear();
        self.redo.clear();
        self.selection = vec![0];
        self.file.clear();
        self.screen = Screen::Home;
        self.changed();
        self.notice = "편집용 사본을 열었습니다. 저장하면 새 버전이 됩니다.".into();
        Ok(())
    }
}
