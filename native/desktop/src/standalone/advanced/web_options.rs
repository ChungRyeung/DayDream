//! Web schema fields stay attached to the editable node. Runtime settings
//! resolution and provider authorization are intentionally host-owned.
use super::*;
const MODES: &[(&str, &str)] = &[
    ("상속 후 추가", "inherit"),
    ("개별 설정만", "replace"),
    ("비우기", "empty"),
];
const OVERRIDES: &[(&str, &str)] = &[
    ("기본 규칙", "default"),
    ("상속 후 추가", "inherit"),
    ("개별 설정만", "replace"),
    ("비우기", "empty"),
];
const SWITCH: &[(&str, &str)] = &[("끄기", "off"), ("켜기", "on")];
const KEYS: [(&str, &str); 4] = [
    ("스킬", "skillsMode"),
    ("맥락", "contextMode"),
    ("프로젝트 기억", "memoryIdsMode"),
    ("선택 훅", "hooksMode"),
];

fn choices(q: &mut Page, label: &str, v: &str, options: &[(&str, &str)]) {
    q.choice(
        label,
        v,
        &options
            .iter()
            .map(|&(k, s)| (k.into(), s.into()))
            .collect::<Vec<_>>(),
    );
}
fn flag(v: &Value) -> &'static str {
    if v == true { "on" } else { "off" }
}
fn field<'a>(d: &'a Value, k: &str, default: &'a str) -> &'a str {
    d[k].as_str().unwrap_or(default)
}
fn number(d: &Value, k: &str) -> String {
    d[k].as_u64().map(|v| v.to_string()).unwrap_or_default()
}
fn assign(d: &mut Value, k: &str, v: Option<Value>) -> Result<()> {
    let cfg = d.as_object_mut().ok_or(BAD)?;
    if let Some(v) = v {
        cfg.insert(k.into(), v);
    } else {
        cfg.remove(k);
    }
    Ok(())
}
fn str_value(s: &str) -> Option<Value> {
    (!s.is_empty()).then(|| json!(s))
}
fn numeric(s: &str) -> Result<Option<Value>> {
    if s.trim().is_empty() {
        return Ok(None);
    }
    Ok(Some(json!(
        s.trim().parse::<u32>().map_err(|_| "숫자만 입력하세요.")?
    )))
}
impl Node {
    pub(in crate::standalone) fn check_web_options(&self) -> Result<()> {
        let d = &self.detail;
        if let Some(ids) = d.get("memoryIds") {
            let m = ids.as_array().ok_or(BAD)?;
            if m.len() > 16
                || m.iter().enumerate().any(|(i, s)| {
                    m[..i].contains(s)
                        || !s.as_str().is_some_and(|x| {
                            !x.is_empty() && x.len() <= 128 && !x.chars().any(char::is_whitespace)
                        })
                })
            {
                return Err("프로젝트 기억은 중복 없이 16개까지 선택하세요.");
            }
        }
        if self.kind == "settings" {
            let v = field(d, "modelDefault", "");
            if d.get("modelDefault").is_some_and(|v| !v.is_string())
                || (!v.is_empty()
                    && (v.len() > 160
                        || !v.split_once('=').is_some_and(|(p, m)| {
                            (graph::PROVIDERS.contains(&p) || graph::PAID.contains(&p))
                                && !m.is_empty()
                                && m.bytes()
                                    .all(|b| b.is_ascii_alphanumeric() || b"._:/+-".contains(&b))
                        })))
            {
                return Err("기본 모델은 제공자=모델 형식으로 적으세요.");
            }
        }
        if !self.agent() {
            return Ok(());
        }
        if d.get("required")
            .is_some_and(|v| !v.is_boolean() || (v == false && self.kind != "review"))
        {
            return Err("참고용 검토는 리뷰 노드에만 지정할 수 있습니다.");
        }
        for (k, opts) in KEYS
            .map(|(_, k)| (k, OVERRIDES))
            .into_iter()
            .chain([("inheritance", MODES), ("modelMode", MODES)])
        {
            if d.get(k)
                .is_some_and(|v| !opts.iter().any(|(_, op)| v == op))
            {
                return Err("설정 상속 방식을 확인하세요.");
            }
        }
        if d.get("effort").is_some_and(|s| {
            !matches!(
                s.as_str(),
                Some("low" | "medium" | "high" | "xhigh" | "max")
            ) || !matches!(self.provider.as_str(), "codex" | "claude")
                || (self.provider == "codex" && s == "max")
                || self.model.is_empty()
        }) {
            return Err("추론 강도는 모델을 지정한 Codex와 Claude Code에서 설정하세요.");
        }
        let local = matches!(self.provider.as_str(), "ollama" | "lmstudio");
        if d.get("outputTokens")
            .is_some_and(|v| !local || !v.as_u64().is_some_and(|n| (256..=4096).contains(&n)))
        {
            return Err("로컬 모델의 최대 출력은 256~4096 토큰입니다.");
        }
        if d.get("localSteps").is_some_and(|v| {
            !local
                || self.model.is_empty()
                || !matches!(self.kind.as_str(), "code" | "test")
                || !v.as_u64().is_some_and(|n| (2..=6).contains(&n))
        }) || d
            .get("localCheck")
            .is_some_and(|v| v != true || d.get("localSteps").is_none())
            || d.get("localDetail")
                .is_some_and(|v| v != true || d["localCheck"] != true)
        {
            return Err(
                "로컬 구현·테스트의 호출 한도를 2~6회로 지정하세요. 실패 상세 전달에는 중간 검사가 필요합니다.",
            );
        }
        if d.get("groupAttempts")
            .is_some_and(|v| !v.as_u64().is_some_and(|n| n <= 3))
        {
            return Err("그룹 재시도 횟수는 0~3회입니다.");
        }
        if d["research"] == true
            && (!local || self.kind != "plan" || d["readOnly"] != true || d["orchestrator"] == true)
        {
            return Err("조사는 로컬 읽기 전용 계획 노드에만 지정하세요.");
        }
        Ok(())
    }
    fn options(&self, inherit: bool) -> Page {
        let d = &self.detail;
        let mut q = Page::new(
            if inherit {
                "설정 상속"
            } else {
                "실행 옵션"
            },
            &self.name,
        );
        if inherit && self.agent() {
            choices(
                &mut q,
                "공통 설정",
                field(d, "inheritance", "inherit"),
                MODES,
            );
            for (title, k) in KEYS {
                choices(&mut q, title, field(d, k, "default"), OVERRIDES)
            }
            choices(
                &mut q,
                "모델",
                field(d, "modelMode", "replace"),
                &[
                    ("이 역할의 모델", "replace"),
                    ("연결 설정에서 가져오기", "inherit"),
                    ("제공자 기본 모델", "empty"),
                ],
            );
            q.entry("개별 맥락", 'm', field(d, "context", ""));
        } else if self.kind == "settings" {
            choices(
                &mut q,
                "설정 계층",
                field(d, "settingsLayer", "linked"),
                &[
                    ("직접 연결", "linked"),
                    ("프로젝트", "project"),
                    ("레시피", "recipe"),
                ],
            );
            q.entry("기본 모델 · 제공자=모델", 'e', field(d, "modelDefault", ""));
            choices(&mut q, "선택 훅 허용", flag(&d["optionalHooks"]), SWITCH);
        } else {
            q.body.push_str(&format!(" · {} · {}\n\n비워 두면 제공자 기본값을 사용합니다. 실제 사용 가능한 호출 방식은 실행 전에 확인하세요.",self.provider,self.model));
            if matches!(self.provider.as_str(), "codex" | "claude") {
                choices(
                    &mut q,
                    "추론 강도",
                    field(d, "effort", ""),
                    &[
                        ("기본", ""),
                        ("낮음", "low"),
                        ("중간", "medium"),
                        ("높음", "high"),
                        ("매우 높음", "xhigh"),
                        ("최대", "max"),
                    ],
                );
            }
            if matches!(self.provider.as_str(), "ollama" | "lmstudio") {
                q.entry("최대 출력 토큰 · 256~4096", 'e', &number(d, "outputTokens"));
                if matches!(self.kind.as_str(), "code" | "test") {
                    q.entry("로컬 도구 호출 한도 · 2~6", 'e', &number(d, "localSteps"));
                    choices(&mut q, "중간 검사", flag(&d["localCheck"]), SWITCH);
                    choices(
                        &mut q,
                        "검사 실패 세부 정보 전달",
                        flag(&d["localDetail"]),
                        SWITCH,
                    );
                } else if self.kind == "plan" {
                    choices(&mut q, "읽기 전용 조사", flag(&d["research"]), SWITCH);
                }
            }
            if self.kind == "review" {
                choices(
                    &mut q,
                    "리뷰 통과",
                    if d["required"] == false {
                        "optional"
                    } else {
                        "required"
                    },
                    &[("필수", "required"), ("참고용 · 생략 가능", "optional")],
                );
            }
            if matches!(self.kind.as_str(), "code" | "test") {
                q.entry("그룹 재시도 · 0~3", 'e', &number(d, "groupAttempts"));
            }
            if q.fields.is_empty() {
                q.body.push_str(
                    "\n추가 실행 옵션이 없습니다. 역할별 설정은 설정 상속에서 조정하세요.",
                );
            }
        }
        if self.detail.get("settingPin").is_some() {
            q.body
                .push_str("\n고정된 웹 설정입니다. 내용을 바꾸려면 이 노드의 고정을 해제하세요.");
            q.confirm(
                "고정 해제",
                "au.web.detach",
                "고정 버전은 유지하고 이 초안의 설정 노드만 분리할까요?",
            );
        } else if !q.fields.is_empty() {
            q.btn("변경 반영", "au.web.save")
        }
        q.btn("취소", "node");
        q
    }
    fn save_options(&mut self, inherit: bool, args: &[String]) -> Result<()> {
        let mut it = args.iter().map(String::as_str);
        let mut next = || it.next().ok_or(BAD);
        let d = &mut self.detail;
        if d.is_null() {
            *d = json!({})
        }
        if d.get("settingPin").is_some() {
            return Err("고정된 설정입니다. 고정 해제 후 편집하세요.");
        }
        if inherit {
            for (k, default) in [
                ("inheritance", "inherit"),
                ("skillsMode", "default"),
                ("contextMode", "default"),
                ("memoryIdsMode", "default"),
                ("hooksMode", "default"),
                ("modelMode", "replace"),
                ("context", ""),
            ] {
                let v = next()?;
                if v != field(d, k, default) {
                    assign(d, k, (v != default).then(|| json!(v)))?;
                }
            }
            if d["modelMode"] == "empty" {
                self.model.clear();
                assign(d, "effort", None)?;
            }
        } else if self.kind == "settings" {
            d["settingsLayer"] = next()?.into();
            assign(d, "modelDefault", str_value(next()?.trim()))?;
            d["optionalHooks"] = (next()? == "on").into();
            for k in ["snapshot", "autoDefault", "autoTargets"] {
                assign(d, k, None)?;
            }
        } else {
            match self.provider.as_str() {
                "codex" | "claude" => assign(d, "effort", str_value(next()?))?,
                "ollama" | "lmstudio" => {
                    assign(d, "outputTokens", numeric(next()?)?)?;
                    if matches!(self.kind.as_str(), "code" | "test") {
                        assign(d, "localSteps", numeric(next()?)?)?;
                        for k in ["localCheck", "localDetail"] {
                            assign(d, k, (next()? == "on").then_some(json!(true)))?;
                        }
                    } else if self.kind == "plan" {
                        let enabled = next()? == "on";
                        assign(d, "research", enabled.then_some(json!(true)))?;
                        if enabled {
                            d["readOnly"] = true.into();
                        }
                    }
                }
                _ => {}
            }
            if self.kind == "review" {
                assign(
                    d,
                    "required",
                    (next()? == "optional").then_some(json!(false)),
                )?;
            }
            if matches!(self.kind.as_str(), "code" | "test") {
                assign(d, "groupAttempts", numeric(next()?)?)?;
            }
        }
        if it.next().is_some() {
            return Err(BAD);
        }
        if *d == json!({}) {
            *d = Value::Null;
        }
        self.check_web_options()
    }
}
impl State {
    pub(super) fn web_action(
        &mut self,
        cmd: &str,
        args: &[String],
    ) -> std::result::Result<(), String> {
        let i = *self.selection.first().ok_or(BAD)?;
        if matches!(cmd, "au.web.options" | "au.web.inherit" | "au.web.memories")
            && matches!(self.screen, Screen::Edit)
        {
            self.press("edit", args)?;
            match cmd {
                "au.web.options" => self.panel("agent_options"),
                "au.web.inherit" => self.panel("inherit"),
                _ => {
                    self.editor.memories.clear();
                    self.panel("memory_links");
                    let raw = call("resource", &["pins", &self.project.dir])?;
                    self.editor.memories = serde_json::from_str(&raw).map_err(|_| BAD)?;
                }
            }
            return Ok(());
        }
        let mut draft = self.draft.clone();
        let node = draft.nodes.get_mut(i).ok_or(BAD)?;
        match cmd {
            "au.web.save" if matches!(self.editor.mode, "agent_options" | "inherit") => {
                node.save_options(self.editor.mode == "inherit", args)?
            }
            "au.web.detach" if self.editor.mode == "agent_options" && node.kind == "settings" => {
                for k in ["snapshot", "autoDefault", "autoTargets", "settingPin"] {
                    assign(&mut node.detail, k, None)?;
                }
            }
            "au.web.link" | "au.web.unlink" if self.editor.mode == "memory_links" => {
                if node.detail.get("settingPin").is_some() {
                    return Err("먼저 공통 설정 세부 사항에서 고정을 해제하세요.".into());
                }
                let id = args.first().ok_or(BAD)?;
                if node.detail.is_null() {
                    node.detail = json!({})
                }
                let mut ids = node.detail["memoryIds"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                if cmd == "au.web.link" {
                    if !self.editor.memories.iter().any(|v| v["id"] == id.as_str()) {
                        return Err(BAD.into());
                    }
                    if !ids.contains(&json!(id)) {
                        ids.push(json!(id));
                    }
                } else {
                    ids.retain(|v| v != id.as_str());
                }
                node.detail["memoryIds"] = json!(ids);
                assign(&mut node.detail, "snapshot", None)?;
            }
            _ => return Err(BAD.into()),
        }
        self.change(draft)?;
        self.editor.memories.clear();
        self.screen = Screen::Edit;
        Ok(())
    }
    pub(super) fn web_options_page(&self) -> Page {
        let Some(n) = self
            .selection
            .first()
            .and_then(|&i| self.draft.nodes.get(i))
        else {
            return Page::new("실행 옵션", BAD);
        };
        if self.editor.mode != "memory_links" {
            return n.options(self.editor.mode == "inherit");
        }
        let ids = n.detail["memoryIds"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut choices = vec![];
        let mut body = format!(
            "{} · 이 프로젝트에 고정된 기억만 선택하세요. 실행 시 접근 권한과 유효성을 다시 확인합니다.\n",
            n.name
        );
        for v in &self.editor.memories {
            if let (Some(k), Some(s)) = (v["id"].as_str(), v["text"].as_str()) {
                let checked = ids.contains(&json!(k));
                let title = format!(
                    "{} {}",
                    if checked { "✓" } else { " " },
                    s.lines()
                        .next()
                        .unwrap_or_default()
                        .chars()
                        .take(48)
                        .collect::<String>()
                );
                choices.push((title, k.to_string()));
                body.push_str(&format!(
                    "\n{} · {}\n{}\n",
                    v["run"],
                    v["pin"],
                    s.chars().take(320).collect::<String>()
                ));
            }
        }
        for id in ids.iter().filter_map(Value::as_str) {
            if !choices.iter().any(|(_, k)| k == id) {
                choices.push((format!("연결 확인 필요 · {id}"), id.into()));
            }
        }
        if choices.is_empty() {
            body.push_str("\n세션 관리 → 기억 · 제외에서 기억을 먼저 고정하세요.");
        }
        let mut q = Page::new(
            "프로젝트 기억",
            body.chars().take(12000).collect::<String>(),
        );
        if !choices.is_empty() {
            q.choice("고정 기억", "", &choices);
            q.confirm(
                "연결",
                "au.web.link",
                "선택한 기억을 이 노드의 입력 자료에 추가할까요?",
            );
            q.btn("연결 해제", "au.web.unlink");
        }
        q.btn("닫기", "node");
        q
    }
}
