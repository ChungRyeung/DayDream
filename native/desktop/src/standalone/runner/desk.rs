//! Session and repository controls stay bound to the selected canvas run.
use super::*;
use crate::standalone::ui::Page;
#[derive(Default)]
pub(super) struct Desk {
    pub(super) page: &'static str,
    key: String,
    other: String,
    pub(super) raw: String,
    pub(super) files: Vec<(String, String)>,
}
fn list(s: &str) -> Vec<(String, String)> {
    s.lines()
        .filter_map(|x| {
            let key = x.split_whitespace().next()?;
            let label = x.split_once('\t').map_or(x, |(_, v)| v);
            Some((
                label.replace('\t', " · ").chars().take(140).collect(),
                key.into(),
            ))
        })
        .take(256)
        .collect()
}
fn graph(s: &str) -> Reply<String> {
    let p = std::path::Path::new(s.trim());
    if !p.is_absolute()
        || !p
            .extension()
            .is_some_and(|s| s.eq_ignore_ascii_case("json"))
        || !std::fs::symlink_metadata(p).is_ok_and(|m| m.is_file() && m.len() <= 1_048_576)
    {
        return Err("1MB 이내 JSON 파일의 절대 경로를 입력하세요.".into());
    }
    let raw = std::fs::read_to_string(p).map_err(|_| "UTF-8 JSON 파일을 열 수 없습니다.")?;
    if raw.contains('\0') || raw.len() > 1_048_576 {
        return Err(INVALID.into());
    }
    Ok(raw.trim_start_matches('\u{feff}').to_owned())
}
impl Runner {
    pub(in crate::standalone) fn visual_source(&self) -> Reply<&str> {
        match self.desk.page {
            "file" => Ok(&self.desk.raw),
            "resume" | "library" => Ok(&self.data),
            _ => Err(INVALID.into()),
        }
    }
    fn desk_view(&mut self, page: &'static str, body: String) -> Reply<()> {
        let data = displayable(body)?;
        self.view(Tab::Desk);
        self.desk = Desk {
            page,
            ..Desk::default()
        };
        self.data = data;
        Ok(())
    }
    pub(super) fn desk_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let f = |i: usize| args.get(i).map(String::as_str).ok_or(INVALID);
        let run = self.snap.run.clone();
        let id = run.as_str();
        let step = self.step().cloned().unwrap_or_default();
        let node = &step.id;
        let selection = || self.field(args).map(str::to_string);
        let key = &self.desk.key;
        let page = self.desk.page;
        match cmd {
            "rt.desk" => self.desk_view("home", call("session", &["show", id])?)?,
            "rt.desk_archive" | "rt.desk_legacy" => {
                let old = cmd == "rt.desk_legacy";
                let data = call(if old { "legacy" } else { "library" }, &["list"])?;
                let choices = list(&data);
                self.desk_view(if old { "legacy" } else { "archive" }, data)?;
                self.choices = choices;
            }
            "rt.desk_saved" => {
                let k = selection()?;
                let (s, op) = if page == "legacy" {
                    ("legacy", "preview")
                } else {
                    ("library", "show")
                };
                self.desk_view(s, call(s, &[op, &k])?)?;
                self.desk.page = if s == "legacy" { "resume" } else { "library" };
                self.desk.key = k;
            }
            "rt.desk_write" | "rt.desk_example" => {
                let source = if cmd == "rt.desk_example" {
                    include_str!("../../../../host/WORKFLOW.md")
                        .split_once("```json")
                        .and_then(|(_, s)| s.split_once("```"))
                        .map(|(v, _)| v.trim().to_string())
                        .ok_or(INVALID)?
                } else if page == "file" {
                    self.desk.raw.clone()
                } else if page == "archive" {
                    String::new()
                } else {
                    self.data.clone()
                };
                if source.len() > 64000 {
                    return Err("큰 그래프는 JSON 파일로 열어 주세요.".into());
                }
                self.desk_view("editor","작업 폴더와 파일을 확인한 뒤 실행 계획을 미리 보세요. 고급 분기와 하위 워크플로우도 편집할 수 있습니다.".into())?;
                self.desk.raw = source;
            }
            "rt.desk_subflows" => {
                let data = call("subflow", &["list"])?;
                let choices = data
                    .lines()
                    .filter(|row| !row.starts_with("legacy/"))
                    .filter_map(|s| {
                        let mut row = s.split('\t');
                        let (name, v) = (row.next()?, row.next()?);
                        Some((format!("{name} · v{v}"), format!("{name}/{v}")))
                    })
                    .take(256)
                    .collect();
                self.desk_view("parts", data)?;
                self.choices = choices;
            }
            "rt.desk_part" => {
                let id = selection()?;
                let (name, v) = id.split_once('/').ok_or(INVALID)?;
                self.desk_view("part", call("subflow", &["show", name, v])?)?;
            }
            "rt.desk_add_part" if page == "parts" => {
                let i = usize::from(!self.choices.is_empty());
                let raw = graph(f(i + 1)?)?;
                let stamp = call("subflow", &["save", f(i)?.trim(), &raw])?;
                self.desk_view("part", stamp)?;
            }
            "rt.desk_file" | "rt.desk_preview" => {
                let raw = if cmd == "rt.desk_file" {
                    graph(f(usize::from(!self.choices.is_empty()))?)?
                } else {
                    f(0)?.into()
                };
                self.desk_view("file", call("preview", &[&raw])?)?;
                self.desk.raw = raw;
            }
            "rt.desk_new" => {
                let name = match page {
                    "resume" => call("legacy", &["resume", key])?,
                    "library" => call("library", &["run", key])?,
                    "file" => {
                        if self.data != call("preview", &[&self.desk.raw])? {
                            return Err("그래프가 변경되었습니다. 다시 확인하세요.".into());
                        }
                        call("start", &[&self.desk.raw])?
                    }
                    _ => return Err(INVALID.into()),
                };
                self.open(&name)?
            }
            "rt.desk_save" => {
                let name = f(0)?.trim();
                if page == "file" {
                    call("library", &["save", name, &self.desk.raw])?;
                } else {
                    call("library", &["capture", name, id])?;
                }
                return self.desk_action("rt.desk_archive", &[]);
            }
            "rt.desk_turn" => self.desk_view("turn", call("session", &["show", id])?)?,
            "rt.desk_peek" => {
                let msg = f(0)?.to_string();
                self.desk_view("peek", call("session", &["preview", id, &msg])?)?;
                self.desk.raw = msg;
            }
            "rt.desk_next" | "rt.desk_fork" if page == "peek" => {
                let msg = &self.desk.raw;
                if call("session", &["preview", id, msg])? != self.data {
                    return Err("기억 또는 워크플로우가 변경되었습니다. 다시 확인하세요.".into());
                }
                let child = call(
                    "session",
                    &[
                        if cmd == "rt.desk_fork" {
                            "fork"
                        } else {
                            "next"
                        },
                        id,
                        msg,
                    ],
                )?;
                self.open(&child)?
            }
            "rt.desk_points" => {
                let data = call("session", &["points", id])?;
                let items = list(&data);
                self.desk_view("points", data)?;
                self.choices = items;
            }
            "rt.desk_restore" => {
                let child = call("session", &["restore", id, &selection()?, f(1)?])?;
                self.open(&child)?
            }
            "rt.desk_memory" => self.desk_view("memory", call("session", &["show", id])?)?,
            "rt.desk_set" => {
                match f(0)? {
                    "pin" => {
                        call("session", &["pin", id, f(1)?, f(2)?])?;
                    }
                    op @ ("close" | "reopen" | "archive") => {
                        call("session", &[op, id])?;
                    }
                    op @ ("unpin" | "exclude" | "include" | "dequeue") => {
                        call("session", &[op, id, f(1)?])?;
                    }
                    _ => return Err(INVALID.into()),
                }
                return self.desk_action("rt.desk_memory", &[]);
            }
            "rt.desk_checkpoint" | "rt.desk_queue" => {
                let op = if cmd == "rt.desk_queue" {
                    "queue"
                } else {
                    "checkpoint"
                };
                call("session", &[op, id, f(0)?])?;
                return self.desk_action(
                    if op == "queue" {
                        "rt.desk_turn"
                    } else {
                        "rt.desk_points"
                    },
                    &[],
                );
            }
            "rt.desk_candidates" => {
                let data = call("candidates", &[id])?;
                let items = data
                    .lines()
                    .filter_map(|s| {
                        s.split_once('\t').map(|(name, v)| {
                            (
                                format!("{} · {}", name, v.split('\t').next().unwrap_or("")),
                                name.into(),
                            )
                        })
                    })
                    .collect();
                self.desk_view("groups", data)?;
                self.choices = items;
            }
            "rt.desk_candidate" => {
                let name = selection()?;
                let data = call("candidate", &[id, &name])?;
                let (hash, body) = data.split_once('\n').ok_or(INVALID)?;
                self.desk_view("candidate", format!("{} · {}\n{}", name, hash, body))?;
                self.desk.key = name;
                self.desk.other = hash.into();
            }
            "rt.desk_choose" if page == "candidate" => {
                call("choose", &[id, key, &self.desk.other])?;
                self.refresh()?;
                self.view(Tab::Node);
            }
            "rt.desk_group_check" if page == "groups" && step.kind == "check" => {
                call("check", &[id, node, f(1)?, &selection()?, &step.attempt])?;
                self.refresh()?;
                self.view(Tab::Node)
            }
            "rt.desk_graph" | "rt.desk_events" => self.desk_view(
                "log",
                call(
                    if cmd == "rt.desk_graph" {
                        "graph"
                    } else {
                        "events"
                    },
                    &[id],
                )?,
            )?,
            "rt.desk_git" => {
                let data = call("git", &["list", id])?;
                let files = call("files", &[id])?
                    .lines()
                    .map(|s| (s.into(), s.into()))
                    .collect();
                self.desk_view("git",format!("브랜치 또는 작업 트리의 커밋에서 파일 하나를 비교합니다. 커밋하지 않은 다른 폴더의 변경은 가져오지 않습니다.\n\n{data}"))?;
                self.choices = list(&data);
                self.desk.files = files;
            }
            "rt.desk_compare" => {
                let k = selection()?;
                let file = f(1)?.to_owned();
                let data = call("git", &["compare", id, node, &k, &file])?;
                self.desk_view("compare", data)?;
                self.desk.key = k;
                self.desk.other = file;
            }
            "rt.desk_take" if page == "compare" => {
                if self.data != call("git", &["compare", id, node, key, &self.desk.other])? {
                    return Err("비교 대상이 변경되었습니다.".into());
                }
                call(
                    "git",
                    &["take", id, node, key, &self.desk.other, &step.attempt],
                )?;
                return self.act("rt.diff", &[]);
            }
            "rt.desk_hook" => {
                let data = call("hook", &["list", id, node])?;
                self.desk_view("hook",format!("이 노드에 고정된 로컬 스크립트만 실행할 수 있습니다. 설정 JSON은 열람 전용입니다.\n\n{data}"))?;
                self.choices = list(&data)
            }
            "rt.desk_script" => {
                let k = selection()?;
                let data = call("hook", &["preview", id, node, &k])?;
                let (token, src) = data.split_once('\n').ok_or(INVALID)?;
                self.desk_view("script", src.to_owned())?;
                self.desk.key = k;
                self.ticket = token.into();
            }
            "rt.desk_jobs" | "rt.desk_run" | "rt.desk_post" | "rt.desk_stop" => {
                match cmd {
                    "rt.desk_run" if page == "script" => {
                        call("hook", &["run", id, node, key, &self.ticket])?;
                    }
                    "rt.desk_post" => {
                        call("post", &[id, f(0)?])?;
                    }
                    "rt.desk_stop" => {
                        call("jobstop", &[id])?;
                    }
                    "rt.desk_jobs" => {}
                    _ => return Err(INVALID.into()),
                }
                self.desk_view("jobs", call("jobs", &[id])?)?
            }
            _ => return Err(INVALID.into()),
        }
        Ok(String::new())
    }
    pub(super) fn desk_page(&self) -> Page {
        let p = self.desk.page;
        let mut q = Page::new(
            match p {
                "archive" | "legacy" => "저장 버전 · 이전 실행",
                "peek" | "file" | "library" | "resume" => "새 실행 계획",
                "hook" | "script" => "노드 훅 · 실행 승인",
                "git" | "compare" => "Git · 선택 파일 비교",
                "memory" => "세션 기억 · 제외 설정",
                "jobs" => "적용 후 검사 · 훅 기록",
                "points" => "작업 사본 체크포인트",
                "groups" | "candidate" => "후보별 변경 검토",
                "log" => "실행 기록 · 그래프",
                "editor" => "워크플로우 JSON 편집",
                "parts" | "part" => "하위 워크플로우 · 고정 버전",
                _ => "세션 · 작업 이어가기",
            },
            if self.data.is_empty() {
                "아직 기록이 없습니다."
            } else {
                &self.data
            },
        );
        match p{
      "archive"|"legacy"=>{
        if !self.choices.is_empty(){q.choice("선택","",&self.choices);q.btn("내용 확인","rt.desk_saved");}
        if p=="archive"{q.entry("그래프 JSON 경로",'e',"");q.btn("파일 열기","rt.desk_file");q.btn("JSON 작성","rt.desk_write");q.btn("분기 예제","rt.desk_example");q.btn("하위 워크플로우","rt.desk_subflows");q.btn("이전 실행","rt.desk_legacy");}
        else{q.btn("저장 버전","rt.desk_archive");}
        q.btn("실행 목록","rt.list");return q
      }
      "editor"=>{q.entry("그래프 JSON",'m',&self.desk.raw);q.btn("실행 계획 보기","rt.desk_preview");q.btn("목록","rt.desk_archive");return q}
      "parts"=>{
         if !self.choices.is_empty(){q.choice("버전","",&self.choices);q.btn("버전 보기","rt.desk_part");}
         q.entry("새 버전 이름",'e',"");q.entry("하위 그래프 JSON 경로",'e',"");q.confirm("버전 저장","rt.desk_add_part","파일의 하위 그래프를 고정 버전으로 저장할까요?");
         q.btn("목록","rt.desk_archive");return q
      }
      "part"=>{q.btn("하위 워크플로우","rt.desk_subflows");q.btn("목록","rt.desk_archive");return q}
      "resume"|"file"|"library"=>{
        q.btn("캔버스에서 열기","au.from_record");
        if p!="resume"{q.btn("복사 편집","rt.desk_write");}
        if p=="file"{q.entry("버전 이름",'e',"");q.btn("버전 저장","rt.desk_save");}
        q.confirm("새 실행","rt.desk_new","표시한 폴더와 파일로 새 작업 사본을 만들까요? 기존 승인은 이어지지 않습니다.");
        q.btn("목록","rt.desk_archive");return q
      }
      "home"=>{
        q.entry("저장 버전 이름",'e',"");
        q.btn("작업 이어가기","rt.desk_turn");q.btn("기억 · 제외","rt.desk_memory");q.btn("Git 비교","rt.desk_git");
        q.btn("노드 훅","rt.desk_hook");q.btn("사후 검사","rt.desk_jobs");q.btn("실행 이력","rt.desk_events");q.btn("버전 저장","rt.desk_save");
      }
      "groups" if !self.choices.is_empty()=>{
         q.choice("후보","",&self.choices);q.choice("검사기","cargo",&["cargo","python","pytest","node","vitest"].map(|k|(k.into(),k.into())));
         q.btn("변경 비교","rt.desk_candidate");q.confirm("후보 검사","rt.desk_group_check","선택 후보의 스크립트를 내 Windows 계정으로 실행할까요?");
      }
      "candidate"=>{q.confirm("후보 선택","rt.desk_choose","검사를 통과한 이 후보의 변경을 작업 사본으로 옮길까요? 최종 검사와 승인이 필요합니다.");q.btn("후보 목록","rt.desk_candidates");}
      "log"=>{q.btn("실행 그래프","rt.desk_graph");q.btn("실행 이력","rt.desk_events");if self.data.trim_start().starts_with('{'){q.btn("복사 편집","rt.desk_write");}}
      "turn"=>{
        q.entry("다음 지시 또는 체크포인트 이름",'m',"");
        q.btn("연결 내용 확인","rt.desk_peek");
        q.confirm("지시 대기열","rt.desk_queue","적용과 사후 검사가 끝나면 새 작업 사본을 만들까요? 모델 호출은 직접 시작해야 합니다.");
        q.btn("지점 저장","rt.desk_checkpoint");q.btn("지점 열기","rt.desk_points");
      }
      "peek"=>{
         q.btn("현재 원본에서 시작","rt.desk_next");q.btn("작업 사본 분기","rt.desk_fork");
      }
      "points" if !self.choices.is_empty()=>{
         q.choice("저장 지점","",&self.choices);q.entry("다음 지시",'m',"");
         q.confirm("새 실행에 복원","rt.desk_restore","저장한 파일을 새 작업 사본에 복원할까요?");
      }
      "memory"=>{
         q.choice("작업","pin",&[("기억 고정","pin"),("기억 해제 · ID","unpin"),("자료 제외 · 경로, 노드 또는 history","exclude"),("제외 취소","include"),("대기 삭제 · ID","dequeue"),("세션 닫기","close"),("닫은 세션 보관","archive"),("다시 열기","reopen")].map(|(a,b)|(a.into(),b.into())));
         q.entry("내용 · 경로 · ID",'m',"");q.entry("기억 유지 시간",'e',"24");q.btn("설정 반영","rt.desk_set");
      }
      "git" if !self.choices.is_empty()=>{q.choice("비교 원본","",&self.choices);q.choice("파일","",&self.desk.files);q.btn("비교","rt.desk_compare");}
      "compare" if self.data!="identical"=>q.confirm("초안으로 가져오기","rt.desk_take","작업 사본의 이 파일을 비교한 커밋의 내용으로 바꿀까요?"),
      "hook" if !self.choices.is_empty()=>{q.choice("훅","",&self.choices);q.btn("스크립트 확인","rt.desk_script");}
      "script"=>q.confirm("한 번 실행","rt.desk_run","내 Windows 계정 권한으로 실행됩니다. 작업 폴더 밖과 네트워크에도 접근할 수 있습니다. 이 스크립트를 신뢰하고 실행할까요?"),
      "jobs"=>{
        if self.data.lines().any(|s|s.starts_with("post  running")||s.starts_with("hook  running")){q.btn("중지","rt.desk_stop");}
        else if self.snap.state=="applied"{q.choice("다시 검사","cargo",&["cargo","python","pytest","node","vitest"].map(|s|(s.into(),s.into())));q.confirm("검사 실행","rt.desk_post","적용된 파일의 사본에서 내 PC 권한으로 검사기를 실행할까요?");}
        q.btn("새로고침","rt.desk_jobs");
      }
      _=>{}
    }
        if p != "home" {
            q.btn("세션 관리", "rt.desk");
        }
        q.btn("노드로", "rt.node");
        q
    }
}
