//! A policy is bound to the canonical project by the host. The desktop
//! keeps an unsaved copy until the exact preview is accepted.
use super::*;
type Outcome<T> = std::result::Result<T, String>;
#[derive(Default)]
pub(super) struct Form {
    dir: String,
    back: Screen,
    rev: u64,
    selected: u64,
    changed: bool,
    current: Value,
    edit: Value,
    review: Value,
    references: Vec<String>,
    content: String,
}
const LISTS: [(&str, &str); 5] = [
    ("파일", "files"),
    ("테스트", "tests"),
    ("생성·이동 목적지", "operations"),
    ("수정 허용", "writePaths"),
    ("외부 전송 허용", "sendPaths"),
];
fn api(fields: &[&str]) -> Outcome<Value> {
    serde_json::from_str(&call("policy", fields)?).map_err(|_| BAD.into())
}
fn lines(text: &str) -> Value {
    json!(
        text.lines()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>()
    )
}
fn display(v: &Value) -> String {
    match v {
        Value::Array(a) => a
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join("\n"),
        Value::String(s) => s.clone(),
        Value::Bool(b) => if *b { "예" } else { "아니요" }.into(),
        _ => "—".into(),
    }
}
fn choose(q: &mut Page, label: &str, v: &Value, items: &[&str]) {
    q.choice(
        label,
        v.as_str().unwrap_or(""),
        &items
            .iter()
            .map(|s| (s.to_string(), s.to_string()))
            .collect::<Vec<_>>(),
    )
}
fn switch(q: &mut Page, label: &str, v: &Value) {
    q.choice(
        label,
        if v == true { "1" } else { "0" },
        &[("허용".into(), "1".into()), ("차단".into(), "0".into())],
    )
}
fn diff(current: &Value, next: &Value) -> String {
    if current.is_null() {
        return "첫 등록".into();
    }
    LISTS
        .into_iter()
        .chain([
            ("사용", "enabled"),
            ("원본 적용", "writable"),
            ("로컬 전용", "localOnly"),
            ("코드 일부 선택", "allowSubset"),
            ("검사기", "runner"),
            ("의존성", "packages"),
            ("작업 사본", "worktree"),
            ("참조", "refs"),
            ("검사 참조", "stageRefs"),
            ("고정 설정", "configs"),
        ])
        .filter(|(_, k)| current[*k] != next[*k])
        .map(|(name, k)| {
            format!(
                "{name}  {} → {}",
                display(&current[k]).replace('\n', ", "),
                display(&next[k]).replace('\n', ", ")
            )
        })
        .collect::<Vec<_>>()
        .join("\n")
}
impl Form {
    fn start(dir: &str, back: Screen, d: &Draft) -> Outcome<Self> {
        let data = api(&["get", dir])?;
        let rev = data["revision"].as_u64().ok_or(BAD)?;
        let current = data["policy"].clone();
        let edit = if current.is_null() {
            json!({"enabled":true,"writable":d.scope=="applicable","localOnly":d.local_only,"allowSubset":false,
            "files":d.files,"tests":d.tests,"operations":d.targets,"writePaths":d.files,"sendPaths":[],
            "runner":"auto","packages":"none","worktree":"default","refs":[],"configs":[],"stageRefs":false})
        } else {
            current.clone()
        };
        Ok(Self {
            dir: dir.into(),
            back,
            rev,
            selected: rev,
            changed: data["folderChanged"] == true,
            current,
            edit,
            ..Self::default()
        })
    }
    fn collect(&mut self, mode: &str, args: &[String]) -> Result<()> {
        let mut next = self.edit.clone();
        let mut iter = args.iter().map(String::as_str);
        let mut val = || iter.next().ok_or(BAD);
        match mode {
            "policy" => {
                for key in ["enabled", "writable", "localOnly", "allowSubset"] {
                    next[key] = json!(val()? == "1");
                }
                for (_, key) in LISTS {
                    next[key] = lines(val()?);
                }
            }
            "policy_env" => {
                for k in ["runner", "packages", "worktree"] {
                    next[k] = json!(val()?);
                }
                next["configs"] = lines(val()?);
                next["refs"] = lines(val()?);
                next["stageRefs"] = json!(val()? == "1");
            }
            _ => return Err(BAD),
        }
        self.edit = next;
        self.review = Value::Null;
        Ok(())
    }
}
impl State {
    pub(super) fn policy_page(&self) -> Page {
        let f = &self.editor.policy;
        let d = &f.edit;
        let mut header = format!(
            "{}  ·  현재 v{}  ·  편집 기준 v{}",
            f.dir, f.rev, f.selected
        );
        if f.changed {
            header.push_str("\n같은 경로의 폴더가 교체되었습니다. 다시 검토하세요.");
        }
        let mut q = match self.editor.mode {
            "policy_env" => {
                let mut q = Page::new(
                    "실행 환경",
                    format!(
                        "{header}\n자동 설치 없음 · selected는 등록한 설정을 사용합니다. 참조는 읽기 전용입니다. private은 격리를 지원할 때만 실행합니다."
                    ),
                );
                choose(
                    &mut q,
                    "검사기",
                    &d["runner"],
                    &[
                        "auto", "none", "node", "python", "pytest", "vitest", "cargo",
                    ],
                );
                choose(&mut q, "의존성", &d["packages"], &["none", "selected"]);
                choose(
                    &mut q,
                    "작업 사본",
                    &d["worktree"],
                    &["default", "independent", "private"],
                );
                q.entry("고정할 설정·잠금 파일", 'm', &display(&d["configs"]));
                q.entry(
                    "공유 참조 · 상대 경로 또는 repo:경로",
                    'm',
                    &display(&d["refs"]),
                );
                switch(&mut q, "Node 검사 사본에 참조 추가", &d["stageRefs"]);
                q.btn("참조 탐색", "au.policy.refs");
                q.btn("경로와 권한", "au.policy.paths");
                q.btn("변경 검토", "au.policy.preview");
                q
            }
            "policy_refs" => {
                let mut q = Page::new(
                    "공유 참조",
                    format!(
                        "{header}\n저장된 참조만 내용을 확인할 수 있습니다.\n{}",
                        f.content
                    ),
                );
                if !f.references.is_empty() {
                    choose(
                        &mut q,
                        "참조 파일",
                        &json!(f.references[0]),
                        &f.references.iter().map(String::as_str).collect::<Vec<_>>(),
                    );
                    q.btn("읽기 전용으로 추가", "au.policy.add");
                    q.btn("내용 확인", "au.policy.read");
                }
                q.btn("실행 환경", "au.policy.env");
                q
            }
            "policy_review" => {
                let mut q = Page::new(
                    "프로젝트 권한 검토",
                    format!(
                        "{header}\n{}\n\n{}\n\n이전 권한으로 시작한 실행은 다시 검토해야 합니다.",
                        diff(&f.current, &f.review["policy"]),
                        display(&f.review["summary"])
                    ),
                );
                q.confirm(
                    "새 버전으로 저장",
                    "au.policy.save",
                    "이 폴더의 권한을 검토한 내용으로 변경할까요?",
                );
                q.btn("수정", "au.policy.paths");
                q
            }
            _ => {
                let mut q = Page::new(
                    "프로젝트 권한",
                    format!(
                        "{header}\n한 줄에 경로 하나 · *는 등록 경로 전체 · 비워 두면 허용 없음\n제한 사용을 끄면 등록 정책이 해제됩니다. 별도 실행·적용 승인은 유지됩니다.\n{}",
                        diff(&f.current, d)
                    ),
                );
                switch(&mut q, "제한 사용", &d["enabled"]);
                switch(&mut q, "원본 적용", &d["writable"]);
                q.choice(
                    "외부 연결",
                    if d["localOnly"] == true { "1" } else { "0" },
                    &[
                        ("로컬 전용".into(), "1".into()),
                        ("전송 허용 목록 사용".into(), "0".into()),
                    ],
                );
                switch(&mut q, "코드 일부 선택", &d["allowSubset"]);
                for (label, k) in LISTS {
                    q.entry(label, 'm', &display(&d[k]));
                }
                q.btn("실행 환경", "au.policy.env");
                q.btn("변경 검토", "au.policy.preview");
                q.btn("현재 선택 가져오기", "au.policy.draft");
                if f.selected > 1 {
                    q.confirm(
                        "이전 버전",
                        "au.policy.prev",
                        "입력 내용을 버리고 이전 버전을 불러올까요?",
                    );
                }
                if f.selected < f.rev {
                    q.confirm(
                        "다음 버전",
                        "au.policy.next",
                        "입력 내용을 버리고 다음 버전을 불러올까요?",
                    );
                }
                q
            }
        };
        q.btn("취소", "au.policy.cancel");
        q
    }
    pub(super) fn policy_action(&mut self, cmd: &str, args: &[String]) -> Outcome<()> {
        let dir = &self.project.dir;
        if cmd == "au.policy.open" && !dir.is_empty() {
            self.editor.policy = Form::start(dir, self.screen, &self.draft)?;
            self.panel("policy");
            return Ok(());
        }
        let mode = self.editor.mode;
        let f = &mut self.editor.policy;
        if dir != &f.dir || !mode.starts_with("policy") || !matches!(self.screen, Screen::Advanced)
        {
            return Err(BAD.into());
        }
        let rev = f.rev.to_string();
        let target = match cmd {
            "au.policy.cancel" => {
                self.screen = f.back;
                *f = Form::default();
                return Ok(());
            }
            "au.policy.draft" if mode == "policy" => {
                f.collect(mode, args)?;
                f.edit["files"] = json!(self.draft.files);
                f.edit["tests"] = json!(self.draft.tests);
                f.edit["operations"] = json!(self.draft.targets);
                "policy"
            }
            "au.policy.prev" | "au.policy.next" if mode == "policy" => {
                let n = if cmd.ends_with(".prev") {
                    f.selected.saturating_sub(1)
                } else {
                    f.selected + 1
                };
                let data = api(&["get", dir, &n.to_string()])?;
                if data["revision"] != f.rev || n == 0 {
                    return Err("권한이 변경되었습니다. 프로젝트 권한을 다시 여세요.".into());
                }
                f.edit = data["policy"].clone();
                f.selected = n;
                "policy"
            }
            "au.policy.env" => {
                if mode == "policy" {
                    f.collect(mode, args)?;
                }
                "policy_env"
            }
            "au.policy.paths" => {
                if mode == "policy_env" {
                    f.collect(mode, args)?;
                }
                "policy"
            }
            "au.policy.refs" if mode == "policy_env" => {
                f.collect(mode, args)?;
                f.references = serde_json::from_value(api(&["refs", dir])?).map_err(|_| BAD)?;
                for s in f.current["refs"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(Value::as_str)
                {
                    if !f.references.iter().any(|k| k == s) {
                        f.references.push(s.into())
                    }
                }
                f.content.clear();
                "policy_refs"
            }
            "au.policy.add" | "au.policy.read" if mode == "policy_refs" => {
                let name = args
                    .first()
                    .filter(|s| f.references.contains(s))
                    .ok_or(BAD)?;
                if cmd.ends_with(".read") {
                    f.content = call("policy", &["read", dir, &rev, name])?;
                    "policy_refs"
                } else {
                    let list = f.edit["refs"].as_array_mut().ok_or(BAD)?;
                    if !list.contains(&json!(name)) {
                        list.push(json!(name))
                    }
                    "policy_env"
                }
            }
            "au.policy.preview" => {
                f.collect(mode, args)?;
                f.review = api(&["preview", dir, &rev, &f.edit.to_string()])?;
                "policy_review"
            }
            "au.policy.save" if mode == "policy_review" => {
                let stamp = f.review["fingerprint"].as_str().ok_or(BAD)?;
                api(&["save", dir, &rev, &f.edit.to_string(), stamp])?;
                self.screen = f.back;
                *f = Form::default();
                return Ok(());
            }
            _ => return Err(BAD.into()),
        };
        self.panel(target);
        Ok(())
    }
}
#[test]
fn policy_page_roundtrip_revokes_old_preview() {
    let mut f = Form {
        edit: json!({"runner":"vitest"}),
        review: json!({"fingerprint":"old"}),
        ..Form::default()
    };
    f.collect(
        "policy",
        &[
            "1",
            "0",
            "1",
            "1",
            "a.rs\r\nb.rs",
            "tests.rs",
            "",
            "a.rs",
            "",
        ]
        .map(String::from),
    )
    .unwrap();
    assert_eq!(f.edit["files"], json!(["a.rs", "b.rs"]));
    assert_eq!(f.edit["sendPaths"], json!([]));
    assert_eq!(f.edit["runner"], "vitest");
    assert_eq!(f.edit["localOnly"], true);
    assert!(f.review.is_null());
}
