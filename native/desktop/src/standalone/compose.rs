//! Desktop counterpart of web/launch.js. All paths below update the same
//! editable Draft. Only the existing review page can issue a start request.
use super::{
    BAD, Result, Screen, State,
    graph::{self, Draft, Node},
    live::valid_id,
    project::Project,
    runner,
    ui::Page,
};
use crate::prefs::{english, label};

#[derive(Default)]
pub(super) struct Composer {
    pending: Option<Vec<String>>,
    original: Vec<String>,
    search: String,
    runs: Vec<(String, String)>,
    last: String,
    loaded: bool,
}
impl Composer {
    pub(super) fn reset_fields(&mut self) {
        self.pending = None;
        self.original.clear();
    }
    pub(super) fn pending(&self) -> bool {
        self.pending.is_some()
    }
    fn rows(&mut self, data: &str) {
        self.loaded = true;
        self.runs = data
            .lines()
            .take(500)
            .filter_map(|line| {
                let mut parts = line.splitn(3, '\t');
                let id = parts.next()?;
                let phase = parts.next()?;
                if !valid_id(id) {
                    return None;
                }
                let name: String = parts
                    .next()
                    .unwrap_or_default()
                    .chars()
                    .filter(|c| !c.is_control())
                    .take(110)
                    .collect();
                Some((
                    format!("{} · {} · {}", runner::phase(phase), name, id),
                    id.into(),
                ))
            })
            .collect();
    }
    fn visible(&self) -> Vec<(String, String)> {
        let filter = self.search.trim().to_lowercase();
        let mut rows: Vec<_> = self
            .runs
            .iter()
            .filter(|(name, _)| name.to_lowercase().contains(&filter))
            .cloned()
            .collect();
        if rows.is_empty() {
            rows.push((
                (if self.loaded {
                    "일치하는 실행 없음"
                } else {
                    "최근 실행 불러오기"
                })
                .into(),
                String::new(),
            ));
        }
        rows
    }
}
pub(crate) fn command_matches(id: &str, query: &str) -> bool {
    let n = id.strip_prefix('n').and_then(|s| s.parse::<usize>().ok());
    COMMANDS
        .iter()
        .any(|(i, ko, en)| Some(*i) == n && matches_words(ko, en, query))
}
fn matches_words(ko: &str, en: &str, query: &str) -> bool {
    let text = format!("{ko} {en}").to_lowercase();
    query
        .to_lowercase()
        .split_whitespace()
        .all(|word| text.contains(word))
}
#[test]
fn palette_follows_web_order_and_mixed_language_search() {
    assert_eq!(
        COMMANDS.iter().take(6).map(|c| c.0).collect::<Vec<_>>(),
        crate::work::ALT_NAV[..6]
    );
    assert!(command_matches("n7", "work 캔버스 alt+2"));
    assert!(!command_matches("n7", "캔버스 alt+1"));
}
const COMMANDS: &[(usize, &str, &str)] = &[
    (
        37,
        "작업 공간 · 파일과 Git   Alt+1",
        "Workspace · Files and Git   Alt+1",
    ),
    (7, "워크플로우 캔버스   Alt+2", "Workflow canvas   Alt+2"),
    (
        25,
        "라이브 스튜디오 · CLI 분할   Alt+3",
        "Live studio · Split view   Alt+3",
    ),
    (18, "사용량 대시보드   Alt+4", "Usage dashboard   Alt+4"),
    (26, "집중 화면   Alt+5", "Focus view   Alt+5"),
    (
        27,
        "분석 · 모델 배정과 예측   Alt+6",
        "Analysis · Routing and forecasts   Alt+6",
    ),
    (30, "변경 검토 · 승인", "Changes and approval"),
    (29, "기록 · 검사", "History and checks"),
    (31, "팀 협업", "Team collaboration"),
    (38, "프로젝트 결정·업무", "Project board"),
    (33, "전달 · 실행 이력", "Delivery and history"),
    (11, "시작 안내", "Getting started"),
    (16, "개인 봇 · 자동화", "Bots and automation"),
    (15, "스킬 관리", "Skills"),
    (17, "휴대폰 연결", "Mobile"),
    (
        41,
        "캔버스와 참여 CLI 위치 교환",
        "Swap canvas and CLI panes",
    ),
    (
        40,
        "화면 배치 · 저장 및 불러오기",
        "Save and restore layout",
    ),
    (42, "요청 기록 · 응답 복구", "Request history and recovery"),
    (35, "스웜 설계", "Design swarm"),
    (36, "선택 비교", "Compare selection"),
    (32, "미답변 질문", "Pending questions"),
    (28, "프로젝트 패널", "Project panel"),
    (34, "실행 Git 비교", "Run Git comparison"),
    (
        39,
        "독립 CLI · 세션 보관",
        "Independent CLI and parked sessions",
    ),
    (23, "새 실행", "New run"),
    (0, "폴더 열기", "Open folder"),
    (6, "라이브 스튜디오 · 실행 목록", "Live studio · Runs"),
    (21, "참여 CLI", "Participating CLI"),
    (20, "저장한 작업 폴더", "Saved folders"),
    (14, "현황 · 기록", "Reports and history"),
    (5, "보관함", "Library"),
    (19, "하위 흐름", "Subflows"),
    (3, "실행 순서", "Run order"),
    (2, "파일 선택", "Files"),
    (22, "버전 및 업데이트", "Version and updates"),
];
impl State {
    fn commands(&self) -> Vec<(String, String)> {
        let query = self.command_query.trim().to_lowercase();
        COMMANDS
            .iter()
            .filter(|(_, ko, en)| matches_words(ko, en, &query))
            .map(|(i, ko, en)| {
                (
                    (if english() { *en } else { *ko }).to_string(),
                    format!("n{i}"),
                )
            })
            .collect()
    }
    pub(super) fn command_page(&self) -> Page {
        let choices = self.commands();
        let list = choices
            .iter()
            .map(|c| c.0.as_str())
            .collect::<Vec<_>>()
            .join("\n");
        let mut q = Page::new(
            "명령 팔레트",
            if list.is_empty() {
                label("검색 결과 없음").to_owned()
            } else {
                list
            },
        );
        q.entry("명령 찾기", 'e', &self.command_query);
        if !choices.is_empty() {
            q.choice("명령", "", &choices);
            q.btn("열기", "command.open")
        }
        q.btn("검색", "command.filter");
        q.btn("닫기", "command.close");
        q
    }
    pub(super) fn command_action(&mut self, cmd: &str, fields: &[String]) -> Result<bool> {
        match cmd {
            "command.filter" => {
                self.command_query = fields.first().ok_or(BAD)?.chars().take(100).collect()
            }
            "command.close" => self.screen = self.before_commands,
            "command.open" => {
                let selected = fields.get(1).ok_or(BAD)?;
                if !self.commands().iter().any(|(_, v)| v == selected) {
                    return Err(BAD);
                }
                self.command_query = fields.first().ok_or(BAD)?.chars().take(100).collect();
                let choices = self.commands();
                let id = if choices.iter().any(|(_, v)| v == selected) {
                    selected
                } else if choices.len() == 1 {
                    &choices[0].1
                } else {
                    return Ok(false);
                };
                self.screen = self.before_commands;
                return self.press(id, &[]);
            }
            _ => return Err(BAD),
        }
        Ok(false)
    }
}
fn paths(raw: &str) -> Vec<String> {
    raw.lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| s.replace('\\', "/"))
        .collect()
}
impl State {
    pub(super) fn show_composer(&mut self) {
        if matches!(self.screen, Screen::Run) {
            self.follow_live_selection()
        }
        self.screen = Screen::Compose;
        // A cold start stays offline. Reading the current list never starts
        // the service, runs a provider, or opens any project files.
        if dd_client::folder().is_ok_and(|p| p.join("endpoint").is_file())
            && let Ok(raw) = dd_client::request("list", &[], false)
        {
            self.composer.rows(&raw)
        }
    }
    fn base_values(&self) -> Vec<String> {
        let d = &self.draft;
        vec![
            "current".into(),
            self.project.dir.clone(),
            d.files.join("\n"),
            d.tests.join("\n"),
            d.nodes
                .iter()
                .find(|n| n.kind == "input")
                .map(|n| n.task.clone())
                .unwrap_or_default(),
            d.scope.clone(),
            if d.local_only {
                "local".into()
            } else {
                "standard".into()
            },
        ]
    }
    pub(super) fn remember_form(&mut self, values: &[String]) -> Result<()> {
        if values.len() != 10 || values.iter().any(|s| s.len() > 65536 || s.contains('\0')) {
            return Err(BAD);
        }
        self.composer.search = values[9].clone();
        self.composer.last = values[8].clone();
        self.composer.original = self.base_values();
        self.composer.pending = (values[..7] != self.composer.original).then(|| values.to_vec());
        Ok(())
    }
    /// Keep unsubmitted fields while visiting tools. A later change on the
    /// canvas wins for that field, especially scope and local-only mode.
    pub(super) fn sync_composer(&mut self) {
        if !self.composer.pending() {
            return;
        }
        let now = self.base_values();
        if self.composer.original.get(1) != now.get(1) {
            self.composer.reset_fields();
            return;
        }
        if let Some(fields) = self.composer.pending.as_mut() {
            for (i, value) in now.iter().enumerate() {
                if self.composer.original.get(i) != Some(value) {
                    fields[i].clone_from(value);
                }
            }
            if fields[..7] == now {
                self.composer.reset_fields();
                return;
            }
        }
        self.composer.original = now;
    }
    pub(super) fn compose_page(&self) -> Page {
        let d = &self.draft;
        let mut p = Page::new("새 실행", "");
        let fields = self
            .composer
            .pending
            .clone()
            .unwrap_or_else(|| self.base_values());
        let mut recipes = vec![(
            format!("{} · {}", label("현재 구성"), label(&d.name)),
            "current".into(),
        )];
        recipes.extend(
            graph::PRESETS
                .iter()
                .map(|(name, key)| (label(name).to_string(), key.to_string())),
        );
        p.choice("작업 방식", &fields[0], &recipes);
        p.entry("작업 폴더", 'f', &fields[1]);
        p.entry("코드 파일", 'm', &fields[2]);
        p.entry("테스트 파일", 'm', &fields[3]);
        p.entry("작업 지시", 'm', &fields[4]);
        p.choice(
            "실행 범위",
            &fields[5],
            &[
                ("승인 후 적용".into(), "applicable".into()),
                ("변경 제안만".into(), "proposal_only".into()),
                ("읽기 전용".into(), "read_only".into()),
            ],
        );
        p.choice(
            "모델 허용 범위",
            &fields[6],
            &[
                ("노드별 지정".into(), "standard".into()),
                ("로컬 모델만 허용".into(), "local".into()),
            ],
        );
        let mut roles = d
            .nodes
            .iter()
            .enumerate()
            .filter(|(_, n)| n.agent())
            .map(|(i, n)| {
                let info = if n.model.is_empty() {
                    String::new()
                } else {
                    format!(" · {}", n.model)
                };
                (
                    format!(
                        "{} · {}{info}",
                        label(&n.name),
                        graph::display_name(&n.provider)
                    ),
                    i.to_string(),
                )
            })
            .collect::<Vec<_>>();
        if roles.is_empty() {
            roles.push(("에이전트 없음".into(), String::new()))
        }
        let selected = self
            .selection
            .first()
            .copied()
            .unwrap_or_default()
            .to_string();
        p.choice("역할 배정", fields.get(7).unwrap_or(&selected), &roles);
        p.choice("최근 실행", &self.composer.last, &self.composer.visible());
        p.entry("실행 찾기", 'e', &self.composer.search);
        p.btn("캔버스", "compose.canvas");
        p.btn("실행 검토", "compose.review");
        p.btn("파일 선택", "compose.files");
        p.btn("역할 편집", "compose.role");
        p.btn("실행 열기", "compose.open");
        p.btn("새로고침", "compose.refresh");
        p.btn("비용 계획", "compose.prices");
        p.confirm("방식 적용","compose.recipe",if english(){"Replace the current graph and its role settings with this template? Review the scope before running."}else{"현재 그래프와 역할 설정을 선택한 템플릿으로 바꿀까요? 실행 전에 변경된 범위를 확인하세요."});
        p.btn("현재 캔버스", "compose.resume");
        p.btn("초안 저장", "compose.save");
        p
    }
    pub(super) fn compose_action(&mut self, cmd: &str, args: &[String]) -> Result<()> {
        self.remember_form(args)?;
        match cmd {
            "compose.refresh" => {
                match dd_client::call("list", &[]) {
                    Ok(raw) => self.composer.rows(&raw),
                    Err(e) => self.notice = runner::short(&e),
                }
                return Ok(());
            }
            "compose.open" => {
                let id = &args[8];
                if id.is_empty() || !self.composer.runs.iter().any(|(_, v)| v == id) {
                    return Err("최근 실행을 새로고침한 뒤 선택하세요.");
                }
                match self.runner.open(id) {
                    Ok(()) => self.screen = Screen::Run,
                    Err(e) => self.notice = runner::short(&e),
                }
                return Ok(());
            }
            "compose.resume" => {
                self.screen = Screen::Home;
                return Ok(());
            }
            "compose.review" | "compose.role" | "compose.recipe" | "compose.files"
            | "compose.prices" | "compose.save" | "compose.canvas" => {}
            _ => return Err(BAD),
        }
        let recipe = cmd == "compose.recipe";
        if !recipe && args[0] != "current" {
            return Err("방식 적용으로 새 역할과 배선을 먼저 확인하세요.");
        }
        if recipe && args[0] == "current" {
            return Err("목록에서 새 작업 방식을 선택하세요.");
        }
        let role = if cmd == "compose.role" {
            let i = args[7]
                .parse::<usize>()
                .map_err(|_| "캔버스에서 에이전트를 추가하세요.")?;
            if !self.draft.nodes.get(i).is_some_and(Node::agent) {
                return Err(BAD);
            }
            Some(i)
        } else {
            None
        };
        let mut draft = if recipe {
            Draft::preset(&args[0])?
        } else {
            self.draft.clone()
        };
        if !recipe {
            draft.scope = args[5].clone();
            draft.local_only = match args[6].as_str() {
                "local" => true,
                "standard" => false,
                _ => return Err(BAD),
            };
        } else if self.draft.local_only && !draft.local_only {
            return Err(
                "로컬 전용 초안입니다. 외부 모델을 허용하려면 먼저 모델 허용 범위를 변경하세요.",
            );
        }
        if let Some(input) = draft.nodes.iter_mut().find(|n| n.kind == "input") {
            input.task = args[4].clone();
        } else if !args[4].is_empty() {
            return Err("캔버스에 요청 노드를 추가하세요.");
        }
        let dir = args[1].trim();
        let moved = dir != self.project.dir;
        if dir.is_empty()
            && (matches!(cmd, "compose.files" | "compose.review" | "compose.save") || moved)
        {
            return Err("작업 폴더를 먼저 선택하세요.");
        }
        if cmd == "compose.review" && args[4].trim().is_empty() {
            return Err("작업 지시를 입력하세요.");
        }
        let project = if dir.is_empty() {
            Project::default()
        } else {
            Project::open(dir)?
        };
        draft.files = paths(&args[2]);
        draft.tests = paths(&args[3]);
        if moved
            && !self.project.dir.is_empty()
            && (!draft.files.is_empty() || !draft.tests.is_empty())
        {
            return Err("폴더 변경 시 코드와 테스트 목록을 비우고 새 폴더에서 다시 선택하세요.");
        }
        if moved {
            draft.targets.clear()
        }
        let mut seen = std::collections::HashSet::new();
        for name in draft.files.iter().chain(&draft.tests) {
            if !seen.insert(name) {
                return Err("코드와 테스트 파일은 중복 없이 한 번씩 지정하세요.");
            }
            project.resolve(name)?;
        }
        draft.validate()?;
        // Only commit the new project and graph after all checks have passed.
        if moved {
            self.linked = None;
            self.saved.clear();
            self.file.clear();
            self.undo.clear();
            self.redo.clear();
            self.draft = draft;
            self.changed();
        } else {
            self.change(draft)?;
        }
        self.project = project;
        self.composer.reset_fields();
        if recipe {
            self.selection = vec![0];
            self.notice = if english() {
                "Template applied. Check roles and scope."
            } else {
                "작업 방식을 반영했습니다. 역할과 실행 범위를 확인하세요."
            }
            .into();
        } else if let Some(i) = role {
            self.selection = vec![i];
            self.screen = Screen::Edit;
        } else if cmd == "compose.prices" {
            self.press("au.prices", &[])?;
        } else {
            self.screen = match cmd {
                "compose.files" => Screen::Files,
                "compose.review" => Screen::Full,
                "compose.save" => Screen::Save,
                _ => Screen::Home,
            }
        }
        Ok(())
    }
}
