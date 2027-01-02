//! Authoring data stays separate from host-owned execution results, consents
//! and references. Standard drafts keep exporting the v1.3 byte layout.
use super::*;

pub fn display_name(provider: &str) -> &str {
    match provider {
        "codex" => "Codex",
        "claude" => "Claude Code",
        "ollama" => "Ollama",
        "lmstudio" => "LM Studio",
        "gemini" => "Gemini CLI",
        "manual" => "직접 입력",
        "antigravity" => "Antigravity",
        "openai-api" => "OpenAI API",
        "anthropic-api" => "Anthropic API",
        "gemini-api" => "Gemini API",
        "xai-api" => "xAI API",
        other => other,
    }
}

pub fn fan_member(i: usize, role: &str, provider: &str, model: &str, task: &str) -> Value {
    json!({"id":format!("m{}",i+1),"label":format!("{} · {}",i+1,provider),"kind":"Agent",
      "x":0,"y":i*320,"config":{"role":role,"provider":provider,"model":model,"instruction":task,"required":true}})
}
fn object(value: &Value) -> Result<String> {
    let text = value.to_string();
    Ok(text
        .strip_prefix('{')
        .and_then(|s| s.strip_suffix('}'))
        .ok_or(BAD)?
        .to_string())
}
fn checked(value: &Value, limit: usize) -> bool {
    value
        .as_str()
        .is_some_and(|s| !s.trim().is_empty() && valid(s, limit))
}
impl Node {
    pub fn defaults(kind: &str) -> Value {
        match kind {
            "human" => {
                json!({"question":"어떤 경로로 진행할까요?","choices":["예","아니요"],"duringRun":true})
            }
            "condition" => json!({"op":"equals","value":"예"}),
            "fanout" => {
                json!({"agents":[fan_member(0,"plan","ollama","gemma4:12b","구현 방안 제안"),fan_member(1,"plan","ollama","gemma4:12b","위험 및 대안 분석")]})
            }
            "merge" => json!({}),
            "retry" => json!({"limit":1,"role":"auto","timeoutSec":480}),
            "settings" => json!({"context":""}),
            _ => Value::Null,
        }
    }
    pub fn summary(&self) -> String {
        let detail = &self.detail;
        let short = |v: &str| {
            v.split_whitespace()
                .collect::<Vec<_>>()
                .join(" ")
                .chars()
                .take(72)
                .collect::<String>()
        };
        let field = |key: &str| detail[key].as_str().unwrap_or_default();
        match self.kind.as_str() {
            "human" => short(field("question")),
            "condition" => format!(
                "{} {}",
                match field("op") {
                    "equals" => "일치",
                    "contains" => "포함",
                    "not_contains" => "미포함",
                    "nonempty" => "결과 있음",
                    "failed" => "검사 실패",
                    "passed" => "검사 통과",
                    _ => "",
                },
                short(field("value"))
            ),
            "fanout" => format!(
                "{}명 · {}",
                detail["agents"].as_array().map_or(0, Vec::len),
                detail["agents"][0]["config"]["role"]
                    .as_str()
                    .unwrap_or_default()
            ),
            "merge" => "활성 경로 결과 수집".into(),
            "settings" => short(field("context")),
            "subflow" if detail.get("embedded").is_some() => format!(
                "내장 흐름 · 노드 {}개",
                detail["embedded"]["nodes"].as_array().map_or(0, Vec::len)
            ),
            "subflow" => format!(
                "{} · v{}",
                detail["pin"]["name"].as_str().unwrap_or_default(),
                detail["pin"]["version"]
            ),
            "retry" => format!("{} · 최대 {}회", field("role"), detail["limit"]),
            "input" => {
                if self.task.is_empty() {
                    "작업 요청 입력".into()
                } else {
                    short(&self.task)
                }
            }
            "workspace" => "선택한 작업 파일".into(),
            "check" if field("mode") == "compete" => {
                format!("후보 선택 · {}개 이상 통과", detail["minSuccess"])
            }
            "check" if detail["redGreen"] == true => "기준 → 실패 → 수정 → 회귀 검사".into(),
            "check" => "변경 사항 통합 검사".into(),
            "approval" => "변경 검토 및 승인".into(),
            "apply" => "원본 적용 및 복구".into(),
            _ => {
                let mut v = vec![display_name(&self.provider).to_string()];
                if !self.model.is_empty() {
                    v.push(short(&self.model))
                }
                if self.repeat.limit > 1 {
                    v.push(format!("×{}", self.repeat.limit))
                }
                if detail["orchestrator"] == true {
                    v.push("오케스트레이터".into())
                }
                if !field("groupId").is_empty() {
                    v.push(format!("후보 {}", field("groupId")))
                }
                v.join(" · ")
            }
        }
    }
    pub(super) fn check_detail(&self, local: bool) -> Result<()> {
        let d = &self.detail;
        if !d.is_null() && (!d.is_object() || d.to_string().len() > 128 * 1024) {
            return Err(BAD);
        }
        self.check_web_options()?;
        match self.kind.as_str() {
            "input" if !d.is_null() => {
                let ids = d["targets"].as_array().ok_or(BAD)?;
                if ids.len() > 128
                    || ids.iter().enumerate().any(|(i, id)| {
                        ids[..i].contains(id)
                            || !id.as_str().is_some_and(|s| {
                                !s.trim().is_empty()
                                    && s.chars().count() <= 300
                                    && !s.chars().any(char::is_control)
                            })
                    })
                {
                    return Err("목표 테스트는 중복 없이 128개, 이름은 300자까지 지정하세요.");
                }
            }
            "human" => {
                let choices = d["choices"].as_array().ok_or(BAD)?;
                if !checked(&d["question"], 1024)
                    || choices.len() > 12
                    || choices.iter().any(|s| !checked(s, 256))
                {
                    return Err("질문은 최대 1,024자, 선택지는 256자씩 12개까지입니다.");
                }
                if let Some(v) = d.get("answer")
                    && (!checked(v, 2048) || (!choices.is_empty() && !choices.contains(v)))
                {
                    return Err("기본 응답은 제시한 선택지 중 하나여야 합니다.");
                }
            }
            "condition" => match d["op"].as_str() {
                Some("passed" | "failed" | "nonempty") => {}
                Some("equals" | "contains" | "not_contains")
                    if checked(&d["value"], 1024)
                        && !d["value"].as_str().unwrap().chars().any(char::is_control) => {}
                _ => return Err("조건에 맞는 한 줄 비교 문구를 입력하세요."),
            },
            "merge" => {
                if !d.is_object() {
                    return Err(BAD);
                }
            }
            "fanout" => {
                let agents = d["agents"].as_array().ok_or(BAD)?;
                if !(2..=16).contains(&agents.len()) {
                    return Err("병렬 팀에는 2~16명의 구성원이 필요합니다.");
                }
                for agent in agents {
                    let cfg = &agent["config"];
                    let role = cfg["role"].as_str().ok_or(BAD)?;
                    let provider = cfg["provider"].as_str().ok_or(BAD)?;
                    if cfg
                        .get("groupId")
                        .is_some_and(|v| !v.as_str().is_some_and(wires::id))
                    {
                        return Err("후보 그룹 ID에는 영문, 숫자, -, _, : 만 사용하세요.");
                    }
                    if !ROLES.contains(&role)
                        || agents[0]["config"]["role"] != role
                        || (!PROVIDERS.contains(&provider) && !PAID.contains(&provider))
                        || !valid(cfg["model"].as_str().ok_or(BAD)?, 256)
                        || !valid(cfg["instruction"].as_str().ok_or(BAD)?, 8192)
                    {
                        return Err(BAD);
                    }
                    if local && !matches!(provider, "ollama" | "lmstudio") {
                        return Err("병렬 팀 구성원을 로컬 모델로 변경하세요.");
                    }
                }
            }
            "retry" => {
                if !d["limit"].as_u64().is_some_and(|i| i <= 3)
                    || !matches!(d["role"].as_str(), Some("code" | "test" | "auto"))
                    || !d["timeoutSec"]
                        .as_u64()
                        .is_some_and(|n| (1..=1800).contains(&n))
                {
                    return Err("재시도는 0~3회, 제한 시간은 1~1,800초입니다.");
                }
            }
            "settings" => {
                if (d.get("context").is_some() || d.get("settingPin").is_none())
                    && !valid(d["context"].as_str().ok_or(BAD)?, 8192)
                {
                    return Err(BAD);
                }
            }
            "subflow" if d.get("embedded").is_some() => {
                if d.get("pin").is_some()
                    || !d["embedded"]["nodes"]
                        .as_array()
                        .is_some_and(|a| (1..=16).contains(&a.len()))
                    || !d["inputs"].is_object()
                    || !d["outputs"].is_object()
                {
                    return Err("내장 하위 흐름과 연결할 포트를 확인하세요.");
                }
            }
            "subflow" => {
                let pin = &d["pin"];
                if !checked(&pin["name"], 320)
                    || !pin["version"].as_u64().is_some_and(|v| v > 0)
                    || !pin["digest"]
                        .as_str()
                        .is_some_and(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
                {
                    return Err("저장한 하위 워크플로우 버전을 선택하세요.");
                }
            }
            "check" if !d.is_null() => {
                if d["redGreen"] == true
                    && (!self.require_tool
                        || d["requireTest"] != true
                        || if let Some(rows) =
                            d["proofRows"].as_str().filter(|s| !s.trim().is_empty())
                        {
                            rows.len() > 16384
                                || rows.lines().filter(|s| !s.trim().is_empty()).any(|row| {
                                    let fields = row.split('|').map(str::trim).collect::<Vec<_>>();
                                    !(4..=5).contains(&fields.len())
                                        || fields[..4].iter().any(|s| s.is_empty())
                                })
                        } else {
                            ["testId", "assertion", "expected"].iter().any(|k| {
                                d[*k].as_str().is_none_or(|v| {
                                    v.trim().is_empty() || v.chars().any(char::is_control)
                                })
                            })
                        })
                {
                    return Err(
                        "회귀 증명은 이름과 검증문, 기대값을 입력하거나 경로 | 이름 | 검증문 | 기대값 형식으로 사례를 입력하세요.",
                    );
                }
                if !matches!(d["mode"].as_str(), Some("integrate" | "compete"))
                    || !matches!(
                        d["join"].as_str(),
                        Some("all_succeeded" | "all_settled" | "first_succeeded")
                    )
                    || !d["minSuccess"]
                        .as_u64()
                        .is_some_and(|v| (1..=16).contains(&v))
                {
                    return Err(BAD);
                }
            }
            _ if self.agent() => {
                if d.get("groupId")
                    .is_some_and(|v| !v.as_str().is_some_and(|id| id.is_empty() || wires::id(id)))
                {
                    return Err("후보 그룹 ID에는 영문, 숫자, -, _, : 만 사용하세요.");
                }
                if d.get("task")
                    .is_some_and(|s| s.as_str().is_none_or(|s| s.len() > 4096))
                {
                    return Err("위임 작업은 UTF-8 기준 4,096바이트까지입니다.");
                }
            }
            _ if !d.is_null() => return Err(BAD),
            _ => {}
        }
        Ok(())
    }
    pub(super) fn agent_config(&self) -> Result<String> {
        if self.detail.is_null() {
            return Ok(r#""paths":[]"#.into());
        }
        let mut cfg = self.detail.clone();
        cfg.as_object_mut().ok_or(BAD)?.remove("required");
        if cfg.get("paths").is_none() {
            cfg["paths"] = json!([])
        }
        object(&cfg)
    }
    pub(super) fn check_config(&self) -> Result<String> {
        let mut cfg = self.detail.clone();
        if self.require_tool || cfg["mode"] == "compete" {
            cfg["requireTool"] = true.into()
        }
        object(&cfg)
    }
    pub(super) fn extended(&self) -> Result<(&'static str, String)> {
        let mut cfg = self.detail.clone();
        let kind = match self.kind.as_str() {
            "human" => {
                cfg.as_object_mut().ok_or(BAD)?.remove("answer");
                "Human"
            }
            "condition" => "Condition",
            "fanout" => "FanOut",
            "merge" => "Merge",
            "retry" => "Retry",
            "settings" => {
                cfg.as_object_mut().ok_or(BAD)?.remove("snapshot");
                for (k, i) in [("skills", 0), ("contexts", 1), ("hooks", 2)] {
                    if !self.refs[i].is_empty() {
                        cfg[k] = json!(self.refs[i])
                    }
                }
                "Settings"
            }
            "subflow" => {
                cfg = cfg.get("embedded").unwrap_or(&cfg["pin"]).clone();
                "Subflow"
            }
            _ => return Err(BAD),
        };
        Ok((kind, object(&cfg)?))
    }
}
impl Draft {
    pub fn roster(&self) -> Vec<String> {
        let mut rows = vec![];
        for n in &self.nodes {
            if n.agent() || n.kind == "subflow" {
                rows.push(format!("{} · {}", n.name, n.summary()))
            }
            if let Some(team) = n.detail["agents"]
                .as_array()
                .or_else(|| n.detail["members"].as_array())
            {
                for m in team {
                    let c = &m["config"];
                    rows.push(format!(
                        "{} / {} · {} {}",
                        n.name,
                        m["label"]
                            .as_str()
                            .or_else(|| m["id"].as_str())
                            .unwrap_or(""),
                        display_name(c["provider"].as_str().unwrap_or("")),
                        c["model"].as_str().unwrap_or("")
                    ))
                }
            }
        }
        rows
    }
    pub fn has_paid(&self) -> bool {
        self.nodes.iter().any(|n| {
            PAID.contains(&n.provider.as_str())
                || n.detail["agents"]
                    .as_array()
                    .or_else(|| n.detail["members"].as_array())
                    .is_some_and(|team| {
                        team.iter()
                            .any(|m| PAID.contains(&m["config"]["provider"].as_str().unwrap_or("")))
                    })
        })
    }
    pub fn advanced(&self) -> bool {
        self.scope != "applicable"
            || !self.wires.is_empty()
            || self
                .nodes
                .iter()
                .any(|n| n.repeat.limit > 1 || !n.detail.is_null())
    }
    pub fn answers(&self) -> String {
        let mut answers = json!({});
        for (i, n) in self.nodes.iter().enumerate() {
            if n.kind == "human"
                && let Some(v) = n.detail.get("answer")
            {
                answers[self.node_id(i)] = v.clone()
            }
        }
        if answers == json!({}) {
            String::new()
        } else {
            format!(r#","answers":{answers}"#)
        }
    }
}
