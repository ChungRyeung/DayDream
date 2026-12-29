//! Templates produce editable canvas nodes, using the same port checks as drag actions.
use super::*;

pub const PRESETS: &[(&str, &str)] = &[
    ("세 AI 협업", "team"),
    ("로컬 모델 팀", "local"),
    ("요청과 작업 폴더", "empty"),
    ("질문 → 조건 분기 → 구현 경로 선택", "branch"),
    ("병렬 계획 → 결과 병합 → 구현", "parallel"),
    ("두 구현 후보 → 개별 검사 → 선택", "compete"),
    ("검사 실패 → 원인 분석 → 보완", "repair"),
    ("공통 설정 → 계획과 구현 → 제안만", "proposal"),
    ("읽기 전용 · 파일 리뷰", "readonly"),
    ("오케스트레이터 → 구현 · 테스트", "delegate"),
    ("웹판 · 두 팀의 구현과 테스트 비교", "web/group-race"),
    ("웹판 · 두 계획을 병합해 공동 구현", "web/merge-plans"),
    ("웹판 · 두 리뷰 비교와 종합", "web/merge-reviews"),
    ("웹판 · 실패 분석과 재설계", "web/repair-team"),
    ("웹판 · 답변에 따라 리뷰 선택", "web/branch"),
    ("웹판 · 실패한 구현 다시 수정 · 회귀 증명", "web/retry"),
    ("웹판 · 세 AI 협업", "web/three-providers"),
    ("웹판 · Gemma 로컬 협업", "web/gemma-team"),
    ("웹판 · 네 AI 협업", "web/four-providers"),
    ("웹판 · 다섯 AI 협업", "web/five-providers"),
    ("웹판 · Codex + Ollama 협업", "web/codex-ollama"),
    ("웹판 · 구현 + 테스트", "web/fix-and-test"),
    ("웹판 · 후보 비교", "web/best-of-n"),
    ("웹판 · 읽기 전용 리뷰", "web/local-to-review"),
    ("웹판 · 계획 + 구현", "web/plan-and-code"),
];
impl Draft {
    pub fn preset(route: &str) -> Result<Self> {
        if let Some(name) = route.strip_prefix("web/") {
            // Snapshots from the original graph builder, embedded as data.
            // Only the user's current folder and deliberate file selections
            // may be bound. Never copy template paths into a fresh run.
            let bank: Value =
                serde_json::from_str(include_str!("web-presets.json")).map_err(|_| BAD)?;
            let doc = bank.get(name).ok_or(BAD)?;
            let (_, mut draft) = Draft::from_document(&doc.to_string(), |_| Err(BAD))?;
            draft.files.clear();
            draft.tests.clear();
            draft.arrange()?;
            return Ok(draft);
        }
        let mut draft = Self::default();
        match route {
            "team" => return Ok(draft),
            "local" => {
                draft.local_only = true;
                for n in draft.nodes.iter_mut().filter(|n| n.agent()) {
                    n.provider = "ollama".into();
                    n.model = "gemma4:12b".into();
                }
                return Ok(draft);
            }
            "delegate" => {
                draft.nodes[2].detail = json!({"orchestrator":true});
                draft.nodes[3].detail = json!({"task":"요청한 기능을 구현하세요."});
                draft.nodes[4].detail = json!({"task":"구현을 검증할 테스트를 작성하세요."});
                return Ok(draft);
            }
            _ => {}
        }
        draft.nodes.truncate(2);
        draft.edges.clear();
        let (kinds, links): (&[&str], &[(usize, usize)]) = match route {
            "empty" => return Ok(draft),
            "branch" => (
                &[
                    "human",
                    "condition",
                    "code",
                    "code",
                    "check",
                    "approval",
                    "apply",
                ],
                &[
                    (2, 3),
                    (0, 4),
                    (1, 4),
                    (0, 5),
                    (1, 5),
                    (4, 6),
                    (5, 6),
                    (6, 7),
                    (6, 8),
                    (7, 8),
                ],
            ),
            "parallel" => (
                &["fanout", "merge", "code", "check", "approval", "apply"],
                &[
                    (0, 2),
                    (1, 2),
                    (2, 3),
                    (3, 4),
                    (1, 4),
                    (4, 5),
                    (5, 6),
                    (5, 7),
                    (6, 7),
                ],
            ),
            "compete" => (
                &["code", "code", "check", "approval", "apply"],
                &[
                    (0, 2),
                    (1, 2),
                    (0, 3),
                    (1, 3),
                    (2, 4),
                    (3, 4),
                    (4, 5),
                    (4, 6),
                    (5, 6),
                ],
            ),
            "repair" => (
                &[
                    "plan",
                    "code",
                    "retry",
                    "check",
                    "condition",
                    "approval",
                    "apply",
                ],
                &[
                    (0, 2),
                    (1, 2),
                    (0, 3),
                    (1, 3),
                    (2, 4),
                    (4, 5),
                    (3, 5),
                    (5, 6),
                    (6, 4),
                    (5, 7),
                    (5, 8),
                    (7, 8),
                ],
            ),
            "proposal" => (
                &["settings", "plan", "code", "check"],
                &[(0, 3), (1, 3), (2, 3), (2, 4), (3, 4), (1, 4), (4, 5)],
            ),
            "readonly" => (&["review"], &[(0, 2), (1, 2)]),
            _ => return Err(BAD),
        };
        for kind in kinds {
            draft.nodes.push(Node::new(kind, 0, 0)?)
        }
        for &(a, b) in links {
            draft.toggle(a, b)?
        }
        match route {
            "branch" => {
                draft.nodes[2].detail = json!({"question":"어떤 방식으로 구현할까요?","choices":["최소 변경","구조 개선"],"duringRun":true});
                draft.nodes[3].detail = json!({"op":"equals","value":"최소 변경"});
                draft.nodes[4].name = "최소 변경".into();
                draft.nodes[4].task = "기존 구조를 유지하고 요청한 부분만 수정하세요.".into();
                draft.nodes[5].name = "구조 개선".into();
                draft.nodes[5].task = "요청을 구현하고 관련 구조를 개선하세요.".into();
                draft.nodes[5].provider = "claude".into();
                draft.link(3, 4, ("yes".into(), "when".into()))?;
                draft.link(3, 5, ("no".into(), "when".into()))?;
            }
            "compete" => {
                for (i, name) in [(2, "A"), (3, "B")] {
                    draft.nodes[i].detail = json!({"groupId":name});
                    draft.nodes[i].name = format!("구현 후보 {name}")
                }
                draft.nodes[3].provider = "claude".into();
                draft.nodes[4].name = "후보 검사 · 선택".into();
                draft.nodes[4].require_tool = true;
                draft.nodes[4].detail = json!({"mode":"compete","requireTest":false,"join":"all_settled","minSuccess":1})
            }
            "repair" => {
                draft.nodes[2].name = "실패 원인 분석".into();
                draft.nodes[5].require_tool = true;
                draft.nodes[6].detail = json!({"op":"failed"});
            }
            "proposal" => {
                draft.scope = "proposal_only".into();
            }
            "readonly" => {
                draft.scope = "read_only".into();
            }
            _ => {}
        }
        draft.arrange()?;
        draft.validate()?;
        Ok(draft)
    }
    fn feedback(&self, a: usize, b: usize) -> bool {
        self.nodes[a].kind == "condition" && self.nodes[b].kind == "retry"
    }
    pub fn arrange(&mut self) -> Result<()> {
        let mut remaining: Vec<_> = (0..self.nodes.len()).collect();
        let mut cols = vec![];
        while !remaining.is_empty() {
            let row: Vec<_> = remaining
                .iter()
                .copied()
                .filter(|i| {
                    !self
                        .edges
                        .iter()
                        .any(|&(a, b)| *i == b && remaining.contains(&a) && !self.feedback(a, b))
                })
                .collect();
            if row.is_empty() {
                return Err("순환 연결을 먼저 해제하세요.");
            }
            remaining.retain(|i| !row.contains(i));
            cols.push(row);
        }
        let pitch: Vec<i32> = self
            .nodes
            .iter()
            .map(|n| {
                if n.agent() || n.kind == "fanout" {
                    332
                } else {
                    242
                }
            })
            .collect();
        let h = |row: &Vec<usize>| row.iter().map(|&i| pitch[i]).sum::<i32>();
        let full = cols.iter().map(h).max().unwrap_or_default();
        for (k, row) in cols.iter().enumerate() {
            let mut y = 42 + (full - h(row)) / 2;
            for &i in row {
                self.nodes[i].x = 30 + k as i32 * 290;
                self.nodes[i].y = y;
                y += pitch[i];
            }
        }
        Ok(())
    }
    pub fn free_position(&self) -> (i32, i32) {
        let anchor = self
            .nodes
            .iter()
            .map(|n| n.y + if n.agent() { 332 } else { 242 })
            .max()
            .unwrap_or(42);
        for y in [42, 374, 706, anchor] {
            for col in 0..=self.nodes.len() {
                let x = 30 + col as i32 * 290;
                if self
                    .nodes
                    .iter()
                    .all(|n| (n.x - x).abs() >= 237 || (n.y - y).abs() >= 320)
                {
                    return (x, y);
                }
            }
        }
        (30, anchor)
    }
}
