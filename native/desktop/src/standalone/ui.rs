//! Map commands to the exact form revision. No typed field becomes an action.
#![forbid(unsafe_code)]
use super::{
    Screen, State, catalog,
    graph::{self, PROVIDERS},
    work::encode,
};
pub const NAV: [&str; 12] = [
    "폴더 열기",
    "새 캔버스",
    "파일 선택",
    "실행 순서",
    "저장",
    "보관함",
    "작업실",
    "캔버스",
    "노드 편집",
    "노드 추가",
    "실행 준비",
    "도움말",
];
pub struct Page {
    pub title: &'static str,
    pub body: String,
    pub fields: Vec<String>,
    pub actions: Vec<(&'static str, &'static str, &'static str)>,
}
impl Page {
    pub(super) fn new(title: &'static str, body: impl Into<String>) -> Self {
        Self {
            title,
            body: body.into(),
            fields: vec![],
            actions: vec![],
        }
    }
    pub(super) fn entry(&mut self, name: &str, kind: char, value: &str) {
        self.fields
            .push(format!("{}\t{kind}\t{}\t0", encode(name), encode(value)))
    }
    pub(super) fn choice(&mut self, name: &str, choice: &str, items: &[(String, String)]) {
        if items.is_empty() {
            return;
        }
        let value = if items.iter().any(|(_, s)| s == choice) {
            choice
        } else {
            &items[0].1
        };
        let mut field = format!("{}\tc\t{}\t{}", encode(name), encode(value), items.len());
        for (label, value) in items {
            field.push_str(&format!("\t{}\t{}", encode(label), encode(value)))
        }
        self.fields.push(field)
    }
    pub(super) fn btn(&mut self, label: &'static str, action: &'static str) {
        self.actions.push((label, action, ""))
    }
    pub(super) fn confirm(
        &mut self,
        label: &'static str,
        action: &'static str,
        question: &'static str,
    ) {
        self.actions.push((label, action, question))
    }
    pub fn frame(&self, rev: u64) -> String {
        let mut out = format!(
            "FORM\t{rev}\t{}\t{}\t{}",
            encode(self.title),
            encode(&self.body),
            self.fields.len()
        );
        for field in &self.fields {
            out.push('\t');
            out.push_str(field)
        }
        out.push_str(&format!("\t{}", self.actions.len()));
        for (label, _, question) in &self.actions {
            out.push_str(&format!("\t{}\t{}", encode(label), encode(question)))
        }
        out
    }
}
impl State {
    pub fn page(&self) -> Page {
        let draft = &self.draft;
        let p = &self.project;
        let files = format!(
            "코드 {}개   ·   테스트 {}개",
            draft.files.len(),
            draft.tests.len()
        );
        let opened = !p.dir.is_empty();
        let ready = if opened {
            &p.dir
        } else {
            "폴더를 먼저 선택하세요."
        };
        let selected = self.selection.first().and_then(|&i| draft.nodes.get(i));
        let mut page = match self.screen {
            Screen::Compose => self.compose_page(),
            Screen::Commands => self.command_page(),
            Screen::Arrangement => self.layout_page(),
            Screen::Updates => self
                .updates
                .page(draft.local_only || self.runner.snap.local_only),
            Screen::Planner => self.plan_page(),
            Screen::Open => {
                let mut q = Page::new(
                    "로컬 프로젝트 열기",
                    if crate::prefs::english() {
                        "Choose a folder. Opening a folder lists file names. Use Preview to read a file.\n\nOpen the studio to view recent runs, receipts and participating terminals."
                    } else {
                        "찾기에서 프로젝트를 선택하세요. 폴더를 열면 파일 이름만 확인합니다. 파일 내용은 미리보기를 눌러 읽습니다.\n\n기존 실행·영수증과 참여 CLI를 열려면 전체 작업실을 선택하세요."
                    },
                );
                q.entry("프로젝트 폴더", 'f', &p.dir);
                q.btn("폴더 열기", "open");
                q.btn("저장한 초안", "library");
                if super::native_core() {
                    q.btn("실행 목록", "rt.list");
                    q.btn("현황 · 기록", "rt.reports");
                    q.btn("워크플로우 가져오기", "au.import");
                } else {
                    q.btn("전체 작업실", "full");
                }
                q
            }
            Screen::New => {
                let mut q = Page::new(
                    "새 캔버스",
                    "세 AI 협업은 Ollama 계획 → Codex 구현 + Claude 테스트 → Codex 리뷰를 구성합니다. 웹판 템플릿은 기존 배선을 불러옵니다. 요청과 작업 파일은 직접 지정하세요.",
                );
                q.entry("워크플로우 이름", 'e', "새 워크플로우");
                q.entry("요청", 'm', "");
                q.choice(
                    "시작 템플릿",
                    "team",
                    &graph::PRESETS
                        .iter()
                        .take(if super::native_core() {
                            graph::PRESETS.len()
                        } else {
                            3
                        })
                        .map(|(label, id)| (label.to_string(), id.to_string()))
                        .collect::<Vec<_>>(),
                );
                q.confirm(
                    "새로 만들기",
                    "new",
                    "현재 캔버스의 저장하지 않은 변경을 버리고 새로 만들까요?",
                );
                q.btn("취소", "home");
                q
            }
            Screen::Files => {
                let mut q = Page::new(
                    "작업 파일 선택",
                    format!(
                        "{ready}\n{}\n{files}\n\n코드\n{}\n\n테스트\n{}",
                        if p.limited {
                            "일부 파일만 표시합니다. 더 작은 폴더를 열어 보세요."
                        } else {
                            "코드 32개와 테스트 8개까지 지정할 수 있습니다."
                        },
                        draft.files.join("\n"),
                        draft.tests.join("\n")
                    ),
                );
                if !p.files.is_empty() {
                    q.choice(
                        "대상 파일",
                        &self.file,
                        &p.files
                            .iter()
                            .map(|s| (s.clone(), s.clone()))
                            .collect::<Vec<_>>(),
                    );
                    q.btn("미리보기", "preview");
                    if super::native_core() {
                        q.btn("파일 편집 · Git", "ws.open");
                    }
                    q.btn("코드 지정", "code");
                    q.btn("테스트 지정", "test");
                    q.btn("선택 해제", "unfile");
                }
                if super::native_core() {
                    q.entry("새 경로 · 한 줄에 하나", 'm', &draft.targets.join("\n"));
                    q.btn("새 경로 반영", "targets");
                    if !p.dir.is_empty() {
                        q.btn("프로젝트 권한", "au.policy.open");
                    }
                    q.body.push_str("\n\n이동·생성할 빈 경로를 기존 폴더 아래 지정한 뒤 새 경로 반영을 누르세요. 예) new/main.py");
                }
                q.btn("새로고침", "scan");
                q.btn("캔버스", "home");
                q
            }
            Screen::Preview => {
                let mut q = Page::new(
                    "코드 미리보기 · 읽기 전용",
                    p.preview(&self.file).unwrap_or_else(|e| e.into()),
                );
                q.btn("파일 선택", "files");
                q.btn("캔버스", "home");
                q
            }
            Screen::Edit if selected.is_some() => {
                let n = selected.expect("selected");
                let mut q = Page::new(
                    "노드 편집",
                    format!(
                        "종류  ·  {}\n입력 후 '변경 반영'을 누르세요. 다른 화면으로 이동하면 입력 중인 내용은 사라집니다.",
                        n.kind
                    ),
                );
                q.entry("표시 이름", 'e', &n.name);
                if n.agent() {
                    let mut options = PROVIDERS
                        .iter()
                        .filter(|&&s| !draft.local_only || matches!(s, "ollama" | "lmstudio"))
                        .map(|&s| (s.to_string(), s.to_string()))
                        .collect::<Vec<_>>();
                    if super::native_core() && !draft.local_only {
                        options.extend(
                            graph::PAID
                                .iter()
                                .map(|&s| (format!("{s} · 유료 API"), s.into())),
                        );
                    }
                    q.choice("하네스", &n.provider, &options);
                    if super::native_core() {
                        let linked = n.refs.iter().map(Vec::len).sum::<usize>();
                        q.body.push_str(&format!(
                            "\n연결 자료 {linked}개 · 유료 API는 별도 확인 후 전송합니다."
                        ));
                    }
                    q.entry("모델 ID", 'e', &n.model);
                    q.entry("역할 지시", 'm', &n.task);
                    q.body.push_str(&format!("\n첫 실행을 포함합니다. 매번 완료 문구를 비교해 조건이 맞으면 멈춥니다. 전체 호출 한도 {}회는 요청 노드에서 설정합니다.",draft.max_calls));
                    let counts = (1..=8)
                        .map(|i| {
                            (
                                if i == 1 {
                                    "1회 · 반복 끔".into()
                                } else {
                                    format!("{i}회")
                                },
                                i.to_string(),
                            )
                        })
                        .collect::<Vec<_>>();
                    q.choice("최대 실행 횟수", &n.repeat.limit.to_string(), &counts);
                    q.choice(
                        "종료 조건",
                        &n.repeat.op,
                        &graph::REPEAT_MODES
                            .iter()
                            .map(|(label, id)| (label.to_string(), id.to_string()))
                            .collect::<Vec<_>>(),
                    );
                    q.entry("비교 문구", 'e', &n.repeat.value)
                } else if n.kind == "input" {
                    q.entry("요청", 'm', &n.task);
                    q.entry("전체 호출 한도", 'e', &draft.max_calls.to_string());
                    q.entry(
                        "목표 테스트 · 한 줄에 한 이름",
                        'm',
                        &n.detail["targets"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(|v| v.as_str())
                            .collect::<Vec<_>>()
                            .join("\n"),
                    );
                    q.body.push_str(
                        "\n목표를 지정하면 모든 이름의 통과 근거가 있어야 승인할 수 있습니다.",
                    );
                    q.btn("역할별 비용 계획", "au.prices");
                    q.body.push_str("\n워크플로우 전체 AI 호출을 1~256회로 제한합니다. 반복 실행도 이 한도를 따릅니다.")
                } else if n.kind == "check" {
                    q.choice(
                        "검사 완료 기준",
                        if n.require_tool { "true" } else { "false" },
                        &[
                            ("수동 확인 허용".into(), "false".into()),
                            ("검사 도구 통과 필수".into(), "true".into()),
                        ],
                    );
                    q.body.push_str("\n검사 도구 필수로 설정하면 PC에서 검사에 성공해야 승인 단계로 넘어갑니다.")
                } else if n.kind == "apply" {
                    q.choice(
                        "적용 후 검사",
                        if n.post_test { "true" } else { "false" },
                        &[
                            ("사용한 도구로 재검사".into(), "true".into()),
                            ("자동 재검사 끄기".into(), "false".into()),
                        ],
                    );
                    q.body.push_str("\n검사 도구를 사용한 경우 적용 후 새 작업 사본에서 같은 도구로 재검사합니다. 자동 재검사가 예약되면 PC에서 적용하세요.")
                }
                n.extra_fields(&mut q);
                q.btn("변경 반영", "edit");
                if super::native_core() && n.agent() {
                    q.btn("반영 · 모델 비교", "plan.open")
                }
                if super::native_core() && (n.agent() || n.kind == "settings") {
                    q.btn("반영 · 자료 연결", "res.list");
                    q.btn(
                        if n.agent() {
                            "실행 옵션"
                        } else {
                            "공통 설정 세부 사항"
                        },
                        "au.web.options",
                    );
                    if n.agent() {
                        q.btn("설정 상속", "au.web.inherit");
                    }
                    q.btn("프로젝트 기억", "au.web.memories");
                }
                if n.agent() {
                    q.btn("반영 · 작업 범위", "au.access");
                }
                if n.kind == "fanout" {
                    q.btn("반영 · 팀 구성", "au.members")
                }
                if n.kind == "settings" {
                    q.btn("반영 · 설정 버전", "au.pref.edit")
                }
                if n.kind == "subflow" {
                    q.btn("저장 버전", "au.bank")
                }
                q.btn("포트 연결", "au.ports");
                if n.kind == "workspace" {
                    q.btn("파일 선택", "files")
                }
                q.btn("취소", "home");
                q
            }
            Screen::Add => {
                let mut q = Page::new(
                    "노드 추가",
                    "오른쪽 출력에서 대상 노드로 연결하세요. 여러 경로가 가능하면 포트를 선택합니다. 하위 워크플로우는 저장 버전에서 고릅니다.",
                );
                q.choice(
                    "노드 종류",
                    "code",
                    &graph::KINDS
                        .iter()
                        .take(if super::native_core() {
                            graph::KINDS.len()
                        } else {
                            9
                        })
                        .zip(graph::NAMES)
                        .map(|(k, n)| (n.to_owned(), k.to_string()))
                        .collect::<Vec<_>>(),
                );
                q.btn("추가", "add");
                q.btn("취소", "home");
                q
            }
            Screen::Order => {
                let calls: u16 = draft
                    .nodes
                    .iter()
                    .map(|n| {
                        if n.agent() {
                            u16::from(n.repeat.limit)
                        } else if n.kind == "fanout" {
                            n.detail["agents"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .map(|m| {
                                    m["config"]["repeat"]["limit"]
                                        .as_u64()
                                        .unwrap_or(1)
                                        .clamp(1, 8) as u16
                                })
                                .sum()
                        } else {
                            0
                        }
                    })
                    .sum();
                let notice = if calls > draft.max_calls {
                    "모든 반복을 끝내기 전에 호출 한도에 도달할 수 있습니다. 요청 노드에서 한도를 조정할 수 있습니다."
                } else {
                    ""
                };
                let mut text = format!(
                    "{ready}\n{files}\n\n{}\n\n반복 포함 최대 {calls}회 · 전체 호출 한도 {}회\n하위 워크플로우와 실패 시 재시도는 예상치에서 제외합니다.\n{notice}\n모델과 권한은 실행 전에 작업실에서 확인하세요.",
                    draft.order().unwrap_or_else(|e| e.into()),
                    draft.max_calls
                );
                if let Ok(summary) = dd_client::cost::summary(&draft.cost_plan) {
                    text.push_str(&format!(
                        "\n{summary} · 프로젝트 예산과 함께 적용 · 대화형 CLI 제외"
                    ));
                }
                for (row, _) in draft.route_names() {
                    text.push_str(&format!("\n{row}"))
                }
                let mut q = Page::new("실행 순서 · 전송 없음", text);
                q.btn("캔버스", "home");
                q.btn("실행 준비", "full");
                q
            }
            Screen::Save => {
                let drafts = if cfg!(target_os = "linux") {
                    "XDG 사용자 데이터 폴더의 daydream/DayDream-Drafts"
                } else {
                    r"%LOCALAPPDATA%\DayDream-Drafts"
                };
                let mut q = Page::new(
                    "새 버전으로 저장",
                    format!(
                        "{ready}\n{files}\n\n{drafts}에 경로·요청 및 역할 지시를 담은 JSON과 편집 기록을 저장합니다. 비밀번호나 키를 입력하지 마세요. 프로젝트 원본은 변경하지 않습니다."
                    ),
                );
                q.entry("워크플로우 이름", 'e', &draft.name);
                if opened {
                    q.btn("저장", "save")
                } else {
                    q.btn("폴더 열기", "project")
                }
                q.btn("취소", "home");
                q
            }
            Screen::Library => {
                let items = catalog::folder()
                    .map(|dir| catalog::recent(&dir))
                    .unwrap_or_default();
                let mut q = Page::new(
                    "저장한 로컬 초안",
                    if items.is_empty() {
                        "저장한 초안이 없습니다."
                    } else {
                        "최근 100개 초안입니다. 연결된 폴더와 JSON을 함께 확인합니다."
                    },
                );
                if !items.is_empty() {
                    q.choice("저장본", "", &items);
                    q.confirm(
                        "열기",
                        "load",
                        "현재 변경을 버리고 저장한 워크플로우와 프로젝트 폴더를 열까요?",
                    );
                }
                q.btn("돌아가기", "home");
                q
            }
            Screen::Run => {
                let mut q = self.runner.page();
                if q.title == "사용량 · 역할 배정" {
                    let roles = self
                        .draft
                        .nodes
                        .iter()
                        .enumerate()
                        .filter(|(_, n)| n.agent())
                        .map(|(i, n)| {
                            (
                                format!(
                                    "{}  ·  {}  /  {}",
                                    i + 1,
                                    n.name,
                                    graph::display_name(&n.provider)
                                ),
                                i.to_string(),
                            )
                        })
                        .collect::<Vec<_>>();
                    if let Some(first) = roles.first() {
                        q.choice("초안 역할", &first.1, &roles);
                        q.btn("모델 비교 및 배정", "plan.assign");
                    } else {
                        q.body
                            .insert_str(0, "먼저 캔버스에서 에이전트를 추가하세요.\n");
                    }
                }
                q
            }
            Screen::Advanced => self.author_page(),
            Screen::Context => self.context_page(),
            Screen::Workspace => self.workspace_page(),
            Screen::Compare => self.comparison_page(),
            Screen::Materials => self.material_page(),
            Screen::Swarm => self.swarm_page(),
            Screen::Decisions => self.board_page(),
            Screen::Full if super::native_core() => self.prepare_run(),
            Screen::Full => {
                let mut q = Page::new(
                    "전체 작업실로 이동",
                    format!(
                        "{ready}\n\n기존 실행과 승인·복구, 참여 CLI, 모바일 및 자동화를 전체 작업실에서 확인합니다. 저장한 로컬 초안은 캔버스로 전달하며 자동 실행하지 않습니다. 전환이 보류되면 원래 초안을 보관함에서 다시 열 수 있습니다."
                    ),
                );
                if self.dirty {
                    q.btn("먼저 저장", "presave")
                } else {
                    q.confirm(
                        "전체 작업실 열기",
                        "handoff",
                        "현재 창을 닫고 전체 작업실을 열까요?",
                    )
                }
                q.btn("돌아가기", "home");
                q
            }
            Screen::Help => {
                let mut q = Page::new(
                    "DayDream · 로컬 편집",
                    "Alt+1 작업실   Alt+2 캔버스   F10 패널 확대\n\n노드 더블 클릭으로 편집합니다. 오른쪽 포트를 끌어 연결하거나 같은 연결을 다시 끌어 해제합니다.\n\nCtrl+Z 이전 상태   Ctrl+Y 다시 실행\nCtrl+S 저장 화면   F 화면 맞춤\n\n저장한 초안에는 파일 내용이 포함되지 않습니다. 실행 준비에서 전체 작업실로 옮긴 뒤 워크플로우의 검토와 실행을 진행하세요.",
                );
                q.btn("작업실", "home");
                q.btn("폴더 열기", "project");
                q
            }
            _ => {
                let mut q = Page::new(
                    "로컬 작업실",
                    format!(
                        "{ready}\n{files}\n\n{} · 노드 {}개 · 연결 {}개\n{}\n\n노드를 더블 클릭해 요청과 모델을 수정하세요. 작업 파일과 요청을 지정한 뒤 저장하면 전체 작업실에서 이어서 작업할 수 있습니다.",
                        draft.name,
                        draft.nodes.len(),
                        draft.edges.len(),
                        selected.map_or_else(
                            || "선택된 노드 없음".into(),
                            |n| format!("선택  ·  {}  {}", n.name, n.provider)
                        )
                    ),
                );
                q.btn("파일 선택", "files");
                q.btn("노드 편집", "node");
                q.btn("실행 순서", "order");
                q.btn("저장", "presave");
                q.btn("실행 준비", "full");
                q.btn("폴더 열기", "project");
                q
            }
        };
        if super::native_core() {
            match self.screen{
                Screen::Open=>page.body="찾기에서 프로젝트 폴더를 선택하세요. 파일 내용은 미리보기를 눌러 읽습니다. 실행 목록에서 기존 워크플로우의 그래프와 참여 CLI를 함께 확인할 수 있습니다.".into(),
                Screen::Home=>{
                    let folder=std::path::Path::new(&p.dir).file_name().and_then(|v|v.to_str()).unwrap_or("작업 폴더");
                    let connected=self.linked_run()==Some(&self.runner.snap.run);
                    page.body=if crate::prefs::english(){
                        format!("{folder}  ·  {} files  ·  {} tests\n{}",draft.files.len(),draft.tests.len(),if connected {"Linked run · CLI opens this role"}else{"Double-click to edit · Shift to select"})
                    }else if connected{format!("{folder}   ·   {files}\n실행 연결됨 · CLI로 선택한 역할 열기")}
                    else{format!("{folder}   ·   {files}\n노드를 더블 클릭해 편집 · Shift로 다중 선택")};
                    let choices=draft.nodes.iter().enumerate().map(|(i,n)|(format!("{}   {}",i+1,n.name),i.to_string())).collect::<Vec<_>>();
                    page.choice("선택한 노드",&self.selection.first().copied().unwrap_or_default().to_string(),&choices);
                    page.choice("모델 허용 범위",if draft.local_only{"local"}else{"standard"},&[
                        ("로컬 모델만 허용".into(),"local".into()),("노드별 지정".into(),"standard".into())
                    ]);
                    page.choice("실행 범위",&draft.scope,&[
                        ("승인 후 적용".into(),"applicable".into()),("변경 제안만".into(),"proposal_only".into()),("읽기 전용".into(),"read_only".into())
                    ]);
                    page.btn("선택 편집","open_selected");
                    page.btn("선택 비교","n36");
                    page.confirm("범위 반영","set_limits","선택한 모델과 실행 범위를 초안에 반영할까요? 노드와 연결은 그대로 유지하며 실행 전 호환성을 검사합니다.");
                    page.btn("실행 계획 확인","au.inspect");
                    page.btn("포트 연결","au.ports");
                    page.btn("고급 구성","au.home");
                    page.btn("하위 워크플로우","au.bank");
                }
                Screen::New=>page.body=page.body.replace("전체 작업실에서","실행 중 변경 검토 화면에서"),
                Screen::Library=>page.btn("워크플로우 가져오기","au.import"),
                Screen::Help=>{
                    page.body="Alt+1 작업 공간   Alt+2 캔버스   Alt+3 라이브   Alt+4 사용량\nAlt+5 집중   Alt+6 분석   Alt+7 현황 · 기록\nF9 팀 구조   F10 패널 확대   F11 CLI 창\n\n노드를 더블 클릭해 편집합니다. 입력 또는 출력 포트에서 반대 포트로 끌어 연결합니다. 선을 누르면 배선을 편집합니다. Shift+드래그로 여러 노드를 선택하고 Ctrl+D로 내부 배선과 함께 복제합니다. Shift+휠은 가로 이동, F는 화면 맞춤입니다. Ctrl+Z / Ctrl+Y로 변경을 취소하거나 다시 실행하세요. Ctrl+S로 저장합니다.\n\n실행 준비 → 실행 시작 → 노드 선택 → 작업 내용 → CLI 열기 또는 로컬 모델 실행. 직접 입력을 눌러 CLI에 개입하세요. 작업 사본에 제안을 반영한 뒤 결과 전달을 눌러 단계를 진행합니다.\n\n변경 검토에서 원본 적용과 Undo, 복구를 진행합니다.".into();
                    page.btn("실행 목록","rt.list");
                }
                _=>{}
            }
        }
        if !self.notice.is_empty() {
            page.body = format!("{}\n\n{}", self.notice, page.body)
        }
        page
    }
}
