//! Team actions are drafted in the inspector, reviewed with their recipients,
//! then sent once against the exact attempts shown. Never forward raw screens.
use super::*;
use crate::standalone::ui::Page;
type Items = Vec<(String, String)>;
#[derive(Default)]
pub(super) struct Panel {
    page: &'static str,
    paused: bool,
    dialogue: String,
    peers: Items,
    local: Items,
    children: Items,
    lead: bool,
    restricted: bool,
    sheet: Vec<(Step, String)>,
    version: String,
    log: Items,
    draft: String,
    memory: String,
    staged: Option<Staged>,
}
struct Staged {
    action: &'static str,
    source: Step,
    targets: Vec<Step>,
    text: String,
}
impl Panel {
    pub(super) fn following(&self) -> bool {
        matches!(self.page, "home" | "log" | "history")
    }
}
fn kind(key: &str) -> &str {
    match key {
        "post" => "작업 지시",
        "assign" => "업무 배정",
        "clear" => "지시 해제",
        "result" => "결과 전달",
        "relay" => "참여 CLI 입력",
        "question" => "협업 질문",
        "request" => "PC에 질문",
        "answer" => "PC 답변",
        "connected" => "CLI 연결",
        "remembered" => "대화 연결 시작",
        "resumed" => "이전 대화 연결",
        "forget" => "대화 연결 해제",
        "placed" => "입력 준비",
        "key" => "입력 제어",
        "reply" => "동료 답변",
        "consult" => "로컬 자문",
        "pause" => "배정 중지",
        "resume" => "재개",
        "failed" => "실패",
        "stopped" => "중단",
        "timeout" => "시간 초과",
        "interrupted" => "연결 종료",
        other => other,
    }
}
fn member(s: &Step) -> String {
    format!("{} · {} · {} {}", s.id, s.label, s.provider, s.model)
}
fn messages(raw: &str) -> Reply<(Items, String)> {
    let mut choices = vec![];
    let mut body = String::new();
    for line in raw.lines() {
        let row = line.split('\t').collect::<Vec<_>>();
        let [seq, time, tag, from, to, _, preview] = row.as_slice() else {
            return Err(INVALID.into());
        };
        let label = format!("#{seq}  {from} → {to} · {}", kind(tag));
        let clock = time.parse::<u64>().map_err(|_| INVALID)? % 86400;
        body.push_str(&format!(
            "{:02}:{:02}:{:02} UTC    {label}\n{preview}\n\n",
            clock / 3600,
            clock % 3600 / 60,
            clock % 60
        ));
        choices.push((label, seq.to_string()));
    }
    if choices.is_empty() {
        body = "아직 전달한 내용이 없습니다.".into()
    }
    Ok((choices, body))
}
impl Runner {
    fn member_step(&self, id: &str) -> Reply<&Step> {
        self.snap
            .steps
            .iter()
            .find(|s| s.id == id && !s.provider.is_empty())
            .ok_or_else(|| INVALID.into())
    }
    pub(super) fn read_team(&mut self) -> Reply<()> {
        let run = &self.snap.run;
        let current = self.step()?;
        let mut panel = Panel {
            page: self.team.page,
            ..Panel::default()
        };
        let data = if matches!(panel.page, "log" | "history") {
            let records = if panel.page == "history" {
                call("team", &[run, "history", &current.id])?
            } else {
                call("team", &[run, "log"])?
            };
            let (list, text) = messages(&records)?;
            panel.log = list;
            text
        } else {
            panel.page = "home";
            let source = call("team", &[run, "status"])?;
            let mut rows = source.lines();
            let head = rows.next().ok_or(INVALID)?.split('\t').collect::<Vec<_>>();
            let [_, state, used, limit, requests, job] = head.as_slice() else {
                return Err(INVALID.into());
            };
            panel.paused = *state == "paused";
            panel.dialogue = job.to_string();
            let status = if panel.paused {
                "배정 일시 중지"
            } else if !job.is_empty() {
                "자문 진행 중"
            } else {
                "협업 가능"
            };
            let mut out = format!(
                "{status}   ·   호출 {used}/{limit}   ·   자문 {requests}/6\n선택  {}\n\n",
                current.label
            );
            let mut children = vec![];
            for row in rows {
                let parts = row.split('\t').collect::<Vec<_>>();
                let [
                    id,
                    phase,
                    provider,
                    model,
                    lead,
                    direct,
                    input,
                    output,
                    turn,
                    conflicts,
                    notes,
                ] = parts.as_slice()
                else {
                    return Err(INVALID.into());
                };
                let peer = self.member_step(id)?;
                let mine = current.id == *id;
                if mine {
                    panel.lead = *lead == "true"
                }
                let arrow = if mine { "▶" } else { "·" };
                let control = if *lead == "true" {
                    "개별 배정"
                } else {
                    "공유 계획"
                };
                out.push_str(&format!(
                    "{arrow} {id}   {provider} {model}   {}   ·   {}회",
                    pages::phase(phase),
                    turn
                ));
                if *input != "0" || *output != "0" {
                    out.push_str(&format!("   ·   입력 {input} / 출력 {output}"))
                }
                out.push('\n');
                if !direct.is_empty() {
                    out.push_str(&format!("  └ {control}  →  {direct}\n"));
                    if mine {
                        children = direct.split(',').map(str::to_owned).collect();
                    }
                }
                if !conflicts.is_empty() {
                    out.push_str(&format!("  ! 파일 범위 중복  {conflicts}\n"))
                }
                if !notes.is_empty() {
                    out.push_str(&format!("  {notes}\n"))
                }
                if !mine && peer.state != "skipped" {
                    let item = (member(peer), peer.id.clone());
                    if peer.generates() && peer.mode.is_empty() {
                        panel.local.push(item.clone())
                    }
                    panel.peers.push(item)
                }
                out.push('\n');
            }
            panel.children = panel
                .peers
                .iter()
                .filter(|(_, id)| children.contains(id))
                .cloned()
                .collect();
            let (_, last) = messages(&call("team", &[run, "log"])?)?;
            out.push_str("최근 전달\n");
            out.push_str(&last.lines().take(9).collect::<Vec<_>>().join("\n"));
            out
        };
        self.view(Tab::Team);
        self.team = panel;
        self.data = displayable(data)?;
        Ok(())
    }
    fn team_go(&mut self, page: &'static str) -> Reply<String> {
        self.team.page = page;
        self.read_team()?;
        Ok(String::new())
    }
    fn stage(&mut self, what: &'static str, ids: Vec<String>, text: String) -> Reply<String> {
        let source = self.step()?.clone();
        let targets = ids
            .iter()
            .map(|id| self.member_step(id).cloned())
            .collect::<Reply<Vec<_>>>()?;
        if targets.is_empty()
            || targets.len() > 6
            || source.provider.is_empty()
            || text.trim().is_empty()
            || text.len() > 4096
        {
            return Err("담당자와 4096바이트 이내의 내용을 확인하세요.".into());
        }
        let route = targets.iter().map(member).collect::<Vec<_>>().join("\n→ ");
        if what == "relay"
            && (!targets[0].cli()
                || text.contains(['\n', '\r', '\t'])
                || text.trim_start().starts_with(['/', '!', '@']))
        {
            return Err(
                "열린 참여 CLI를 선택하고 명령 접두사가 없는 일반 문장을 한 줄로 입력하세요."
                    .into(),
            );
        }
        let detail = match what {
            "relay" => {
                "이 참여 CLI에 직접 입력하고 Enter를 전송합니다. 외부 제공자에게 전달될 수 있습니다."
            }
            "consult" => {
                "각 로컬 모델에는 질문과 바로 앞 답변만 전달합니다. 파일과 기억을 첨부하지 않습니다."
            }
            "clear" => {
                "이 관계의 수동 배정과 지시를 해제합니다. 원래 설정한 기본 업무는 유지됩니다."
            }
            "assign" => {
                "직속 담당자의 다음 작업에만 포함됩니다. 다른 담당자의 입력에 포함되지 않습니다."
            }
            _ => "대상 노드의 작업 입력에 추가합니다. 진행 중인 터미널에는 입력하지 않습니다.",
        };
        self.data = format!(
            "{}   {}\n{}\n→ {route}\n\n{detail}\n\n{text}",
            kind(what),
            if what == "consult" {
                format!("{}회 호출", targets.len())
            } else {
                String::new()
            },
            member(&source)
        );
        self.team.staged = Some(Staged {
            action: what,
            source,
            targets,
            text,
        });
        self.team.page = "staged";
        Ok(String::new())
    }
    fn send_team(&mut self) -> Reply<String> {
        let stage = self.team.staged.take().ok_or(INVALID)?;
        let s = &stage.source;
        let t = &stage.targets[0];
        let now = Snapshot::load(&self.snap.run)?;
        if std::iter::once(s).chain(stage.targets.iter()).any(|item| {
            !now.steps.iter().any(|cur| {
                cur.id == item.id
                    && cur.attempt == item.attempt
                    && cur.lease == item.lease
                    && cur.mode == item.mode
                    && cur.provider == item.provider
                    && cur.state == item.state
            })
        }) {
            self.team.page = "home";
            self.read_team()?;
            return Err("참여자의 시도가 변경되었습니다. 다시 검토하세요.".into());
        }
        let run = &self.snap.run;
        let result = if stage.action == "consult" {
            let path = stage
                .targets
                .iter()
                .map(|x| x.id.as_str())
                .collect::<Vec<_>>()
                .join(",");
            call(
                "team",
                &[run, "consult", &s.id, &path, &stage.text, &s.attempt],
            )
        } else {
            let mut fields = vec![
                run.as_str(),
                stage.action,
                &s.id,
                &t.id,
                &stage.text,
                &s.attempt,
                &t.attempt,
            ];
            if stage.action == "relay" && !t.lease.is_empty() {
                fields.push(&t.lease)
            }
            call("team", &fields)
        };
        if let Err(err) = result {
            self.team.page = if stage.action == "consult" {
                "route"
            } else {
                "write"
            };
            self.team.draft = stage.text;
            return Err(err);
        }
        self.team_go("home")
    }
    pub(super) fn team_action(&mut self, cmd: &str, args: &[String]) -> Reply<String> {
        let get = |i: usize| args.get(i).map(String::as_str).ok_or(INVALID);
        if cmd == "rt.team" {
            return self.team_go("home");
        }
        if self.tab != Tab::Team {
            return Err(INVALID.into());
        }
        let run = &self.snap.run;
        match cmd {
            "rt.team_sheet" | "rt.team_parse" => {
                let s = self.step()?;
                let mut fields = vec![run.as_str(), "sheet", &s.id, &s.attempt];
                if cmd == "rt.team_parse" {
                    fields.push(get(0)?)
                }
                let raw = call("team", &fields)?;
                let mut rows = raw.lines();
                let (version, mode) = rows
                    .next()
                    .and_then(|line| line.split_once('\t'))
                    .ok_or(INVALID)?;
                let mut sheet = vec![];
                for row in rows {
                    let mut parts = row.splitn(3, '\t');
                    let target = self.member_step(parts.next().ok_or(INVALID)?)?;
                    if parts.next() != Some(&target.attempt) {
                        return Err("현재 시도를 다시 확인하세요.".into());
                    }
                    sheet.push((target.clone(), parts.next().ok_or(INVALID)?.to_string()));
                }
                self.team.sheet = sheet;
                self.team.restricted = mode == "restricted";
                self.team.version = version.into();
                self.team.page = "sheet";
                self.data = format!(
                    "{}\n각 담당자에게 보낼 업무와 완료 조건을 한 줄씩 확인하세요. 배정 후 리더 결과를 확정하면 다음 노드가 준비됩니다.",
                    if mode == "suggested" {
                        "리더 제안 · 아직 전달되지 않았습니다."
                    } else if self.team.restricted {
                        "파일 범위가 다른 담당자가 있습니다. 업무를 직접 입력하세요."
                    } else {
                        "기본 업무 · CLI의 제안은 응답 가져오기로 불러올 수 있습니다."
                    }
                );
            }
            "rt.team_paste" if self.team.page == "sheet" => self.team.page = "paste",
            "rt.team_distribute" if self.team.page == "sheet" => {
                let s = self.step()?.clone();
                if args.len() != self.team.sheet.len() {
                    return Err(INVALID.into());
                }
                let mut packet = self.team.version.clone();
                for ((child, draft), text) in self.team.sheet.iter_mut().zip(args) {
                    *draft = text.clone();
                    if text.trim().is_empty()
                        || text.chars().count() > 384
                        || text.contains(['\n', '\r', '\t'])
                    {
                        return Err("업무마다 384자 이내의 한 줄을 입력하세요.".into());
                    }
                    packet.push_str(&format!("\n{}\t{}\t{text}", child.id, child.attempt))
                }
                call("team", &[run, "distribute", &s.id, &s.attempt, &packet])?;
                return self.team_go("home");
            }
            "rt.team_memory" => {
                let s = self.step()?;
                let state = call("team", &[run, "memory", &s.id, &s.attempt])?;
                let notice = match state.as_str() {
                    "none" => {
                        "연결한 대화가 없습니다. 같은 작업에서만 이어갈 새 대화를 시작할 수 있습니다."
                    }
                    "linked" => {
                        "같은 작업의 대화가 연결되어 있습니다. 계정, CLI, 모델과 과제 일치 여부를 다시 확인합니다."
                    }
                    "stale" => {
                        "이전 연결이 만료되었거나 작업 내용이 변경되었습니다. 연결을 해제하고 새로 시작할 수 있습니다."
                    }
                    _ => return Err(INVALID.into()),
                };
                self.data = format!(
                    "{}\n\n{notice}\n\n공식 Claude Code의 대화 저장과 재개 기능을 사용합니다. CLI가 PC에 대화를 보관할 수 있습니다. 모델 입력은 직접 보내세요.\n\nDayDream은 최대 2시간 동안 메모리에만 연결 정보를 둡니다. 서비스 종료, 작업 완료, 되감기 또는 일반 CLI 시작 시 연결이 해제됩니다. 연결 해제는 Claude의 기록을 삭제하지 않습니다.",
                    member(s)
                );
                self.team.memory = state;
                self.team.page = "memory";
            }
            "rt.team_new" | "rt.team_continue" if self.team.page == "memory" => {
                let mode = match (cmd, self.team.memory.as_str()) {
                    ("rt.team_new", "none") => "remember",
                    ("rt.team_continue", "linked") => "resume",
                    _ => return Err(INVALID.into()),
                };
                self.step()?.call(run, "launch", &[mode])?;
                self.refresh()?;
                self.view(Tab::Node);
            }
            "rt.team_forget" if self.team.page == "memory" => {
                let s = self.step()?;
                call("team", &[run, "forget", &s.id, &s.attempt])?;
                return self.team_go("home");
            }
            "rt.team_log" => return self.team_go("log"),
            "rt.team_history" => return self.team_go("history"),
            "rt.team_refresh" => return self.team_go(self.team.page),
            "rt.team_message" => {
                let id = get(0)?;
                if !self.team.log.iter().any(|(_, n)| n == id) {
                    return Err(INVALID.into());
                }
                self.data = displayable(call("team", &[run, "show", id])?)?;
                self.team.page = "message";
            }
            "rt.team_visit" => {
                let idx = self
                    .snap
                    .steps
                    .iter()
                    .position(|s| s.id == get(0).unwrap_or(""))
                    .ok_or(INVALID)?;
                if !self.pick(idx) {
                    return Err(INVALID.into());
                }
            }
            "rt.team_post" | "rt.team_adopt" | "rt.team_assign" | "rt.team_route" => {
                let draft = if cmd == "rt.team_adopt" {
                    self.data.clone()
                } else {
                    String::new()
                };
                if cmd == "rt.team_adopt" {
                    self.team_go("home")?;
                }
                self.team.page = match cmd {
                    "rt.team_assign" => "assign",
                    "rt.team_route" => "route",
                    _ => "write",
                };
                self.team.draft = draft;
            }
            "rt.team_prepare" => {
                if self.team.page == "route" {
                    let path = args
                        .iter()
                        .take(6)
                        .filter(|x| x.as_str() != "-")
                        .cloned()
                        .collect();
                    return self.stage("consult", path, get(6)?.to_owned());
                }
                let mode = if self.team.page == "assign" {
                    "assign"
                } else {
                    "post"
                };
                return self.stage(mode, vec![get(0)?.into()], get(1)?.into());
            }
            "rt.team_relay" => return self.stage("relay", vec![get(0)?.into()], get(1)?.into()),
            "rt.team_clear" => return self.stage("clear", vec![get(0)?.into()], "-".into()),
            "rt.team_send" if self.team.page == "staged" => return self.send_team(),
            "rt.team_pause" | "rt.team_resume" => {
                call(
                    "team",
                    &[
                        run,
                        if cmd == "rt.team_pause" {
                            "pause"
                        } else {
                            "resume"
                        },
                    ],
                )?;
                return self.team_go("home");
            }
            "rt.team_stop" if !self.team.dialogue.is_empty() => {
                call("team", &[run, "stop", &self.team.dialogue])?;
                return self.team_go("home");
            }
            _ => return Err(INVALID.into()),
        }
        Ok(String::new())
    }
    pub(super) fn team_page(&self) -> Page {
        let panel = &self.team;
        let member = self.step().is_ok_and(|s| !s.provider.is_empty());
        let mut q = Page::new("팀 협업 · 전달 이력", &self.data);
        match panel.page {
            "home" => {
                if !panel.peers.is_empty() {
                    q.choice("동료 노드", "", &panel.peers);
                    q.btn("동료로 이동", "rt.team_visit")
                }
                if member && !panel.children.is_empty() {
                    if panel.lead && panel.children.len() <= 8 {
                        q.btn("배정표 검토", "rt.team_sheet")
                    }
                    q.btn("하위 업무 배정", "rt.team_assign")
                }
                if member && !panel.peers.is_empty() {
                    q.btn("지시 · CLI 전달", "rt.team_post")
                }
                if !panel.dialogue.is_empty() {
                    q.btn("자문 중지", "rt.team_stop")
                } else if member && !panel.local.is_empty() && !panel.paused {
                    q.btn("로컬 자문", "rt.team_route")
                }
                q.btn("전체 대화", "rt.team_log");
                q.btn("이 노드 이력", "rt.team_history");
                if self
                    .step()
                    .is_ok_and(|s| s.provider == "claude" && s.kind != "review" && s.launchable())
                {
                    q.btn("Claude 대화", "rt.team_memory");
                }
                if panel.paused {
                    q.btn("배정 재개", "rt.team_resume")
                } else {
                    q.confirm("배정 중지","rt.team_pause","자동 후속 배정과 로컬 자문을 중지할까요? 이미 시작한 터미널과 도구는 계속 실행됩니다.")
                }
                q.btn("새로고침", "rt.team_refresh");
            }
            "sheet" => {
                q = Page::new("스웜 배정표 · 직접 연결된 담당자", &self.data);
                for (step, task) in &panel.sheet {
                    q.entry(&self::member(step), 'f', task)
                }
                q.confirm(
                    "전체 배정",
                    "rt.team_distribute",
                    "각 업무와 전달 대상을 검토하셨나요? 각 담당자에게 본인의 업무만 배정합니다.",
                );
                if !panel.restricted {
                    q.btn("응답 가져오기", "rt.team_paste");
                }
            }
            "paste" => {
                q = Page::new(
                    "리더 제안 가져오기",
                    "참여 CLI에서 직접 선택한 배정안만 붙여 넣으세요. 터미널을 자동으로 읽지 않습니다. 표로 검토한 뒤 배정할 수 있습니다.",
                );
                q.entry("리더 응답", 'm', "");
                q.btn("표로 검토", "rt.team_parse");
                q.btn("기본 배정표", "rt.team_sheet");
            }
            "memory" => {
                if panel.memory == "none" {
                    q.confirm(
                        "새 대화 연결",
                        "rt.team_new",
                        "공식 Claude Code에 새 대화 저장을 허용하고 이 작업에 한해 연결할까요?",
                    )
                } else {
                    if panel.memory == "linked" {
                        q.confirm("이전 대화 재개","rt.team_continue","본인의 Claude Code 대화를 이 작업에서 다시 열까요? 질문은 자동 전송되지 않습니다.")
                    }
                    q.confirm(
                        "연결 해제",
                        "rt.team_forget",
                        "DayDream에서 이 대화의 연결 정보를 지울까요?",
                    )
                }
            }
            "log" | "history" => {
                if !panel.log.is_empty() {
                    q.choice("전달 내역", "", &panel.log);
                    q.btn("내용 보기", "rt.team_message")
                }
                q.btn("새로고침", "rt.team_refresh");
            }
            "message" => {
                if member {
                    q.btn("지시로 편집", "rt.team_adopt")
                }
                q.btn("전체 대화", "rt.team_log");
            }
            "route" => {
                q = Page::new(
                    "로컬 자문 · 최대 6회",
                    "각 단계는 같은 질문과 직전의 답변을 받습니다. PC의 파일과 기억은 전송하지 않습니다. 답변은 검토 후 지시로 사용할 수 있습니다.",
                );
                q.choice("첫 담당자", "", &panel.local);
                let mut options = vec![("생략".into(), "-".into())];
                options.extend(panel.local.clone());
                if let Ok(step) = self.step()
                    && step.generates()
                    && step.mode.is_empty()
                {
                    options.push((format!("{} · 원래 담당", step.id), step.id.clone()))
                }
                for label in ["2차", "3차", "4차", "5차", "6차"] {
                    q.choice(label, "-", &options)
                }
                q.entry("질문", 'm', &panel.draft);
                q.btn("전달 경로 검토", "rt.team_prepare");
            }
            "assign" | "write" => {
                let assignment = panel.page == "assign";
                q = Page::new(
                    if assignment {
                        "하위 업무 배정"
                    } else {
                        "노드 간 전달"
                    },
                    "작업 지시는 다음 작업 입력에 포함됩니다. CLI에 직접 전달할 때는 참가자가 보내려는 문장을 먼저 확인합니다.",
                );
                let items = if assignment {
                    &panel.children
                } else {
                    &panel.peers
                };
                if !items.is_empty() {
                    q.choice("담당자", "", items);
                    q.entry("내용", 'm', &panel.draft);
                    q.btn("지시 검토", "rt.team_prepare");
                    if !assignment {
                        q.btn("참여 CLI 검토", "rt.team_relay")
                    }
                    q.btn("지시 해제", "rt.team_clear");
                }
            }
            "staged" => q.confirm(
                "확인 · 전달",
                "rt.team_send",
                "표시된 대상, 전달 순서와 내용을 확인하고 이 작업을 한 번 승인할까요?",
            ),
            _ => {}
        }
        if panel.page != "home" {
            q.btn("팀 협업", "rt.team")
        }
        q.btn("노드로", "rt.node");
        q
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fixture() -> Runner {
        let snap = Snapshot::parse(
            "run",
            concat!(
                "ready\t\t\t0\t0\t2\n",
                "d1\tready\tclaude\t계획\tplan\t0\t0\t\ta1\tsonnet\t100\t28\t\n",
                "d2\tqueued\tollama\t코드\tcode\t10\t40\td1\ta2\tgemma4\t100\t28\t\n",
                "d3\trunning\tcodex\t테스트\ttest\t15\t80\td1\ta3\t\t100\t28\tpty"
            ),
        )
        .unwrap();
        let mut r = Runner {
            snap,
            tab: Tab::Team,
            ..Runner::default()
        };
        let local = vec![("코드".into(), "d2".into())];
        r.team.peers = local.clone();
        r.team.children = local.clone();
        r.team.local = local;
        r.team.memory = "linked".into();
        r.team.lead = true;
        r.team.sheet = vec![(r.snap.steps[1].clone(), "Work".into())];
        r.team.log = vec![("질문".into(), "2".into())];
        r
    }
    #[test]
    fn team_pages_and_review_steps_fit_native_controls() {
        let mut r = fixture();
        for page in [
            "home", "sheet", "paste", "memory", "history", "log", "assign", "write", "route",
            "message", "staged",
        ] {
            r.team.page = page;
            let frame = r.team_page().frame(1);
            let parsed = work::Form::parse(frame.strip_prefix("FORM\t").unwrap()).unwrap();
            if page == "route" {
                assert_eq!(parsed.fields.len(), 7)
            }
            if page == "home" {
                assert!(
                    parsed
                        .actions
                        .iter()
                        .any(|(label, _)| label == "Claude 대화")
                )
            }
        }
    }
    #[test]
    fn relay_is_reviewed_against_a_specific_live_target_without_triggering_input() {
        let mut r = fixture();
        assert!(r.stage("relay", vec!["d2".into()], "hello".into()).is_err());
        assert!(r.stage("relay", vec!["d3".into()], "/quit".into()).is_err());
        r.stage("relay", vec!["d3".into()], "hello".into()).unwrap();
        assert_eq!(r.team.page, "staged");
        assert_eq!(r.team.staged.as_ref().unwrap().targets[0].attempt, "a3");
        assert!(r.data.contains("hello") && r.data.contains("codex"));
        let list = messages("6\t86465\treply\td2\td1\ta2\tanswer").unwrap();
        assert_eq!(list.0[0].1, "6");
        assert!(list.1.contains("00:01:05") && list.1.contains("d2 → d1"));
    }
}
