//! Offline graph drafts use the existing schema 1 ports. The full PC engine
//! must revalidate the exported document, providers, workspace and consents.
#![forbid(unsafe_code)]
use super::{Result, work::encode};
use serde_json::{Value, json};
use std::collections::BTreeMap;
mod cards;
mod import;
mod presets;
mod wires;
pub use cards::{display_name, fan_member};
pub use presets::PRESETS;
pub use wires::Wire;

pub const MATERIALS: [&str; 3] = ["skill", "context", "hook"];
pub fn approved(key: &str) -> bool {
    key.split_once('@').is_some_and(|(name, hash)| {
        name.len() <= 80
            && name.chars().next().is_some_and(char::is_alphanumeric)
            && name
                .chars()
                .all(|c| c.is_alphanumeric() || matches!(c, '-' | '_' | '.'))
            && hash.len() == 64
            && hash.bytes().all(|b| b.is_ascii_hexdigit())
    })
}
pub const ROLES: [&str; 4] = ["plan", "code", "test", "review"];
pub const PAID: [&str; 4] = ["openai-api", "anthropic-api", "gemini-api", "xai-api"];
pub const PROVIDERS: [&str; 7] = [
    "ollama",
    "codex",
    "claude",
    "gemini",
    "lmstudio",
    "manual",
    "antigravity",
];
pub const KINDS: [&str; 16] = [
    "input",
    "workspace",
    "plan",
    "code",
    "test",
    "check",
    "review",
    "approval",
    "apply",
    "human",
    "condition",
    "fanout",
    "merge",
    "retry",
    "settings",
    "subflow",
];
pub const NAMES: [&str; 16] = [
    "요청",
    "작업 폴더",
    "계획",
    "구현",
    "테스트",
    "검사",
    "리뷰",
    "사람 승인",
    "적용",
    "사용자 질문",
    "조건 분기",
    "병렬 팀",
    "결과 병합",
    "실패 시 재시도",
    "공통 설정",
    "하위 워크플로우",
];
pub const BAD: &str = "워크플로우 노드 또는 연결을 확인하세요.";
pub const DEFAULT_CALLS: u16 = 12;
pub const REPEAT_MODES: [(&str, &str); 5] = [
    ("지정 횟수 실행", "count"),
    ("완료 문구와 일치", "equals"),
    ("완료 문구에 포함", "contains"),
    ("완료 문구에 없음", "not_contains"),
    ("완료 문구가 비어 있지 않음", "nonempty"),
];
#[derive(Clone, PartialEq)]
pub struct Repeat {
    pub limit: u8,
    pub op: String,
    pub value: String,
}
impl Default for Repeat {
    fn default() -> Self {
        Self {
            limit: 1,
            op: "count".into(),
            value: String::new(),
        }
    }
}
impl Repeat {
    pub fn parse(limit: &str, op: &str, value: &str) -> Result<Self> {
        let limit = limit.trim().parse::<u8>().map_err(|_| BAD)?;
        let spec = Self {
            limit,
            op: op.into(),
            value: value.into(),
        };
        spec.validate()?;
        Ok(spec)
    }
    fn validate(&self) -> Result<()> {
        if !(1..=8).contains(&self.limit) || !REPEAT_MODES.iter().any(|(_, key)| *key == self.op) {
            return Err("노드 실행 횟수는 1~8회까지 선택할 수 있습니다.");
        }
        if self.limit == 1 && self.op != "count" {
            return Err("조기 종료 조건을 쓰려면 최대 실행 횟수를 2회 이상으로 설정하세요.");
        }
        if matches!(self.op.as_str(), "count" | "nonempty") {
            if !self.value.is_empty() {
                return Err(
                    "선택한 조건에는 비교 문구가 필요하지 않습니다. 비교 문구를 비워 주세요.",
                );
            }
        } else if self.value.trim().is_empty()
            || self.value.chars().count() > 1024
            || self.value.chars().any(char::is_control)
        {
            return Err("비교 문구는 한 줄로 1~1,024자까지 입력하세요.");
        }
        Ok(())
    }
    fn json(&self) -> String {
        if self.limit == 1 {
            return String::new();
        }
        let stop = match self.op.as_str() {
            "count" => String::new(),
            "nonempty" => r#","until":{"op":"nonempty"}"#.into(),
            op => format!(r#","until":{{"op":{},"value":{}}}"#, q(op), q(&self.value)),
        };
        format!(r#","repeat":{{"limit":{}{stop}}}"#, self.limit)
    }
}

#[derive(Clone, PartialEq)]
pub struct Node {
    pub id: String,
    pub detail: Value,
    pub kind: String,
    pub name: String,
    pub provider: String,
    pub model: String,
    pub task: String,
    pub refs: [Vec<String>; 3],
    pub repeat: Repeat,
    pub require_tool: bool,
    pub post_test: bool,
    pub x: i32,
    pub y: i32,
}
impl Node {
    pub fn new(kind: &str, x: i32, y: i32) -> Result<Self> {
        let i = KINDS.iter().position(|&s| s == kind).ok_or(BAD)?;
        let provider = match kind {
            "plan" => "ollama",
            "code" | "review" => "codex",
            "test" => "claude",
            _ => "",
        };
        Ok(Self {
            id: String::new(),
            detail: Self::defaults(kind),
            kind: kind.into(),
            name: NAMES[i].into(),
            provider: provider.into(),
            model: if kind == "plan" { "gemma4:12b" } else { "" }.into(),
            task: String::new(),
            refs: Default::default(),
            repeat: Repeat::default(),
            require_tool: false,
            post_test: kind == "apply",
            x,
            y,
        })
    }
    pub fn agent(&self) -> bool {
        ROLES.contains(&self.kind.as_str())
    }
}
#[derive(Clone, PartialEq)]
pub struct Draft {
    /// None keeps older native draft records on automatic version selection.
    pub execution_version: Option<u8>,
    pub stop_at: Option<String>,
    pub cost_plan: Value,
    pub wires: BTreeMap<(usize, usize), Vec<Wire>>,
    pub parallel: u8,
    pub timeout: u32,
    pub scope: String,
    pub max_calls: u16,
    pub local_only: bool,
    pub name: String,
    pub nodes: Vec<Node>,
    pub edges: Vec<(usize, usize)>,
    pub files: Vec<String>,
    pub targets: Vec<String>,
    pub tests: Vec<String>,
}
fn q(s: &str) -> String {
    let mut out = String::from("\"");
    for ch in s.chars() {
        match ch {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            c if c < ' ' => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out.push('"');
    out
}
fn list(files: &[String]) -> String {
    files.iter().map(|f| q(f)).collect::<Vec<_>>().join(",")
}
impl Default for Draft {
    fn default() -> Self {
        let coords = [
            (30, 50),
            (30, 382),
            (308, 215),
            (586, 50),
            (586, 382),
            (864, 215),
            (1142, 382),
            (1142, 50),
            (1420, 215),
        ];
        Self {
            execution_version: None,
            stop_at: None,
            cost_plan: Value::Null,
            wires: Default::default(),
            parallel: 4,
            timeout: 480,
            scope: "applicable".into(),
            max_calls: DEFAULT_CALLS,
            local_only: false,
            name: "세 AI 협업".into(),
            nodes: KINDS
                .into_iter()
                .zip(coords)
                .map(|(k, (x, y))| Node::new(k, x, y).expect("known kind"))
                .collect(),
            edges: vec![
                (0, 2),
                (1, 2),
                (2, 3),
                (1, 3),
                (2, 4),
                (1, 4),
                (3, 5),
                (4, 5),
                (3, 4),
                (5, 6),
                (5, 7),
                (5, 8),
                (6, 7),
                (7, 8),
            ],
            files: vec![],
            targets: vec![],
            tests: vec![],
        }
    }
}
pub fn valid(s: &str, max: usize) -> bool {
    !s.contains('\0') && s.encode_utf16().count() <= max
}
impl Draft {
    pub fn node_id(&self, index: usize) -> String {
        if !self.nodes[index].id.is_empty() {
            return self.nodes[index].id.clone();
        }
        let mut key = format!("d{index}");
        while self.nodes.iter().any(|n| n.id == key)
            || self.cost_plan["rates"].as_array().is_some_and(|rs| {
                rs.iter().any(|r| {
                    r["id"] == key
                        || r["id"].as_str().is_some_and(|id| {
                            id.strip_prefix(&key)
                                .is_some_and(|suffix| suffix.starts_with("__"))
                        })
                })
            })
        {
            key.push('_')
        }
        key
    }
    pub fn validate(&self) -> Result<()> {
        if let Some(id) = &self.stop_at
            && (self.scope == "applicable"
                || id.is_empty()
                || id.len() > 40
                || !self.nodes.iter().enumerate().any(|(i, n)| {
                    self.node_id(i) == *id
                        && (n.agent() || matches!(n.kind.as_str(), "check" | "merge" | "approval"))
                }))
        {
            return Err(
                "선택 출력은 승인·적용 없는 실행에서만 열 수 있습니다. 출력 노드와 범위를 확인하세요.",
            );
        }
        if !self.cost_plan.is_null() {
            dd_client::cost::rows(&self.cost_plan)?;
        }
        if !(1..=16).contains(&self.parallel)
            || !(1..=86400).contains(&self.timeout)
            || !matches!(
                self.scope.as_str(),
                "applicable" | "proposal_only" | "read_only"
            )
        {
            return Err(BAD);
        }
        if !(1..=256).contains(&self.max_calls) {
            return Err("워크플로우 전체 호출 한도는 1~256회입니다.");
        }
        if self.name.trim().is_empty()
            || !valid(&self.name, 120)
            || self.nodes.len() > 48
            || self.nodes.is_empty()
            || self.edges.len() > 128
            || self.files.len() > 32
            || self.files.len() + self.tests.len() + self.targets.len() + self.new_tests().len()
                > 48
            || self.tests.len() > 8
        {
            return Err(BAD);
        }
        for (index, n) in self.nodes.iter().enumerate() {
            if !n.id.is_empty()
                && (!wires::id(&n.id) || self.nodes[..index].iter().any(|m| m.id == n.id))
            {
                return Err(BAD);
            }
            n.repeat.validate()?;
            n.check_detail(self.local_only)?;
            if (!n.agent() && n.repeat.limit > 1)
                || (n.require_tool && n.kind != "check")
                || (n.post_test && n.kind != "apply")
            {
                return Err(BAD);
            }
            if self.local_only && n.agent() && !matches!(n.provider.as_str(), "ollama" | "lmstudio")
            {
                return Err(
                    "로컬 전용 실행에는 Ollama와 LM Studio만 연결할 수 있습니다. 모든 AI 노드의 하네스를 먼저 변경하세요.",
                );
            }
            if n.detail["memoryIds"]
                .as_array()
                .is_some_and(|a| !a.is_empty())
                && !self.can_bind_material(index, 3)
            {
                return Err(
                    "프로젝트 기억은 로컬 역할에만 연결하세요. 다른 역할이 설정을 상속하는지 확인하세요.",
                );
            }
            for (kind, items) in n.refs.iter().enumerate() {
                if !items.is_empty() && !self.can_bind_material(index, kind) {
                    return Err(
                        "등록 자료는 로컬 AI 역할에만 연결하세요. 외부 역할의 설정 상속을 해제하거나 전부 로컬이면 로컬 전용을 켜세요.",
                    );
                }
                if items.len() > 16
                    || items
                        .iter()
                        .enumerate()
                        .any(|(i, k)| !approved(k) || items[..i].contains(k))
                {
                    return Err("같은 종류의 자료는 중복 없이 16개까지 연결할 수 있습니다.");
                }
            }
            if !KINDS.contains(&n.kind.as_str())
                || n.name.trim().is_empty()
                || !valid(&n.name, 120)
                || !valid(&n.model, 256)
                || !valid(&n.task, 8192)
                || n.x.unsigned_abs() > 999999
                || n.y.unsigned_abs() > 999999
                || n.agent()
                    && !PROVIDERS.contains(&n.provider.as_str())
                    && !PAID.contains(&n.provider.as_str())
            {
                return Err(BAD);
            }
        }
        self.validate_wires()?;
        Ok(())
    }
    pub fn toggle(&mut self, i: usize, j: usize) -> Result<()> {
        if let Some(at) = self.edges.iter().position(|pair| *pair == (i, j)) {
            self.edges.remove(at);
            self.wires.remove(&(i, j));
        } else {
            let route = self
                .compatible(i, j)?
                .into_iter()
                .next()
                .ok_or("두 노드의 포트 형식이 다릅니다.")?;
            self.link(i, j, route)?;
            // Legacy and template pair-level edits carry both check outputs.
            if self.nodes[i].kind == "check"
                && matches!(self.nodes[j].kind.as_str(), "approval" | "apply")
            {
                self.wires.remove(&(i, j));
            }
        }
        Ok(())
    }
    pub fn remove(&mut self, i: usize) -> Result<()> {
        if self.nodes.len() <= 1 || i >= self.nodes.len() {
            return Err(BAD);
        }
        self.nodes.remove(i);
        self.wires = std::mem::take(&mut self.wires)
            .into_iter()
            .filter_map(|((a, b), wire)| {
                (a != i && b != i).then(|| ((a - usize::from(a > i), b - usize::from(b > i)), wire))
            })
            .collect();
        self.edges.retain(|&(a, b)| a != i && b != i);
        for (a, b) in &mut self.edges {
            *a -= usize::from(*a > i);
            *b -= usize::from(*b > i);
        }
        Ok(())
    }
    pub fn board(&self, revision: u64, selected: &[usize]) -> String {
        self.visual(revision, selected, super::native_core())
    }
    fn visual(&self, revision: u64, selected: &[usize], native: bool) -> String {
        let routes = self.routes();
        let mut out = format!(
            "VIS\t{revision}\tboard\t{}\t{}\t{}",
            encode(&self.name),
            self.nodes.len(),
            if native {
                routes.len()
            } else {
                self.edges.len()
            }
        );
        for (i, n) in self.nodes.iter().enumerate() {
            let (input, output) = n.ports();
            let mut kind = format!("{}\n{}", n.kind, n.summary());
            if n.require_tool {
                kind.push_str(" · 도구 필수")
            }
            if n.kind == "apply" && !n.post_test {
                kind.push_str(" · 사후 검사 끔")
            }
            out.push_str(&format!(
                "\t{}\t{}\t{}\t{}\t{}\t{}\t{}",
                n.x,
                n.y,
                u8::from(selected.contains(&i)),
                encode(&n.name),
                encode(&kind),
                encode(&input),
                encode(&output)
            ))
        }
        if native {
            for (i, j, _) in &routes {
                out.push_str(&format!("\t{i}\t{j}"))
            }
            out.push_str("\tports");
            for (_, _, (a, b)) in routes {
                out.push_str(&format!("\t{a}\t{b}"));
            }
        } else {
            for (i, j) in &self.edges {
                out.push_str(&format!("\t{i}\t{j}"))
            }
        }
        out
    }
    /// A fifth proof column explicitly asks for a new test module.
    /// New files never replace already selected project files.
    pub fn new_tests(&self) -> Vec<String> {
        let mut out = vec![];
        for node in self
            .nodes
            .iter()
            .filter(|n| n.kind == "check" && n.detail["redGreen"] == true)
        {
            if let Some(rows) = node.detail["proofRows"].as_str() {
                for row in rows.lines() {
                    let fields = row.split('|').map(str::trim).collect::<Vec<_>>();
                    if fields.len() == 5 && !fields[4].is_empty() {
                        let file = fields[0].replace('\\', "/");
                        if !out.contains(&file) {
                            out.push(file);
                        }
                    }
                }
            }
        }
        out
    }
    pub fn json(&self, dir: &str) -> Result<String> {
        self.validate()?;
        if !valid(dir, 2048) {
            return Err(BAD);
        }
        let mut nodes = vec![];
        for (i, n) in self.nodes.iter().enumerate() {
            let (kind, config) = match n.kind.as_str() {
                "human" | "condition" | "fanout" | "merge" | "retry" | "settings" | "subflow" => {
                    n.extended()?
                }
                "input" => (
                    "Input",
                    format!(
                        r#""goal":{},"targets":{}"#,
                        q(&n.task),
                        n.detail
                            .get("targets")
                            .cloned()
                            .unwrap_or_else(|| serde_json::json!([]))
                    ),
                ),
                "workspace" => (
                    "Workspace",
                    format!(
                        r#""dir":{},"base":"current","files":[{}],"tests":[{}]{}{}"#,
                        q(dir),
                        list(&self.files),
                        list(&self.tests),
                        if self.targets.is_empty() {
                            String::new()
                        } else {
                            format!(r#","moveTargets":[{}]"#, list(&self.targets))
                        },
                        {
                            let extra = self.new_tests();
                            if extra.is_empty() {
                                String::new()
                            } else {
                                format!(r#","create":[{}]"#, list(&extra))
                            }
                        }
                    ),
                ),
                "check" if !n.detail.is_null() => ("Check", n.check_config()?),
                "check" => (
                    "Check",
                    format!(
                        r#""mode":"integrate","minSuccess":1,"requireTest":true{}"#,
                        if n.require_tool {
                            r#","requireTool":true"#
                        } else {
                            ""
                        }
                    ),
                ),
                "approval" => ("Approval", String::new()),
                "apply" => ("Apply", format!(r#""postTest":{}"#, n.post_test)),
                role => {
                    let model = if n.model.is_empty() {
                        String::new()
                    } else {
                        format!(r#","model":{}"#, q(&n.model))
                    };
                    let skills = list(&n.refs[0]);
                    let contexts = if n.refs[1].is_empty() {
                        String::new()
                    } else {
                        format!(r#","contexts":[{}]"#, list(&n.refs[1]))
                    };
                    let hooks = list(&n.refs[2]);
                    let repeat = n.repeat.json();
                    let options = n.agent_config()?;
                    (
                        "Agent",
                        format!(
                            r#""role":{},"provider":{},"skills":[{skills}]{contexts},"hooks":[{hooks}],"instruction":{},"required":{},{options}{model}{repeat}"#,
                            q(role),
                            q(&n.provider),
                            q(&n.task),
                            n.detail["required"] != false
                        ),
                    )
                }
            };
            nodes.push(format!(
                r#"{{"id":"{}","kind":"{kind}","label":{},"x":{},"y":{},"config":{{{config}}}}}"#,
                self.node_id(i),
                q(&n.name),
                n.x,
                n.y
            ))
        }
        let mut edges = vec![];
        for &(i, j) in &self.edges {
            for (a, b) in self.expanded_wire(i, j)? {
                edges.push(format!(
                    r#"{{"from":"{}.{a}","to":"{}.{b}"}}"#,
                    self.node_id(i),
                    self.node_id(j)
                ));
            }
        }
        let mut version = match self.execution_version {
            Some(1) => format!(r#","executionVersion":1{}"#, self.answers()),
            Some(2) => format!(r#","executionVersion":2{}"#, self.answers()),
            None if self.advanced() => format!(r#","executionVersion":2{}"#, self.answers()),
            None => String::new(),
            _ => return Err(BAD),
        };
        if let Some(id) = &self.stop_at {
            version.push_str(&format!(r#","stopAt":{}"#, q(id)));
        }
        if !self.cost_plan.is_null() {
            version.push_str(&format!(r#","costPlan":{}"#, self.cost_plan))
        }
        let json = format!(
            r#"{{"schema":1{version},"name":{},"scope":{},"localOnly":{},"maxCalls":{},"timeoutSec":{},"maxParallel":{},"nodes":[{}],"edges":[{}]}}"#,
            q(&self.name),
            q(&self.scope),
            self.local_only,
            self.max_calls,
            self.timeout,
            self.parallel,
            nodes.join(","),
            edges.join(",")
        );
        if json.len() > 524288 {
            return Err("초안이 512 KiB를 초과했습니다.");
        }
        Ok(json)
    }
    pub fn order(&self) -> Result<String> {
        self.validate()?;
        let mut left: Vec<_> = (0..self.nodes.len()).collect();
        let mut order = vec![];
        while !left.is_empty() {
            let ready: Vec<_> = left
                .iter()
                .copied()
                .filter(|&i| {
                    !self.edges.iter().any(|(a, b)| {
                        *b == i
                            && left.contains(a)
                            && !(self.nodes[*a].kind == "condition"
                                && self.nodes[*b].kind == "retry")
                    })
                })
                .collect();
            if ready.is_empty() {
                return Err(BAD);
            }
            order.push(
                ready
                    .iter()
                    .map(|&i| {
                        let node = &self.nodes[i];
                        if node.repeat.limit > 1 {
                            let condition = REPEAT_MODES
                                .iter()
                                .find(|(_, key)| *key == node.repeat.op)
                                .map_or("", |(label, _)| *label);
                            format!(
                                "{} (최대 {}회 · {})",
                                node.name, node.repeat.limit, condition
                            )
                        } else if node.require_tool {
                            format!("{} (도구 필수)", node.name)
                        } else if node.kind == "apply" && !node.post_test {
                            format!("{} (사후 검사 끔)", node.name)
                        } else {
                            node.name.clone()
                        }
                    })
                    .collect::<Vec<_>>()
                    .join(" + "),
            );
            left.retain(|i| !ready.contains(i))
        }
        Ok(order.join("\n↓\n"))
    }
}
