//! Compare the actual routing policy, pins and overrides, without resolving
//! private resource contents or starting providers.
use super::{
    Result, Screen, State,
    graph::{BAD, Draft, Node},
    ui::Page,
};
use crate::prefs::english;
use std::collections::BTreeSet;

fn tr(ko: &'static str, en: &'static str) -> &'static str {
    if english() { en } else { ko }
}
fn field<'a>(n: &'a Node, k: &str, default: &'a str) -> &'a str {
    n.detail[k]
        .as_str()
        .filter(|s| !s.is_empty() && *s != "default")
        .unwrap_or(default)
}
fn list(n: &Node, key: &str) -> Vec<String> {
    n.detail[key]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| s.as_str().map(str::to_owned))
        .collect()
}
fn unique(items: impl IntoIterator<Item = String>) -> String {
    let mut seen = BTreeSet::new();
    let text = items
        .into_iter()
        .filter(|s| !s.is_empty() && seen.insert(s.clone()))
        .collect::<Vec<_>>()
        .join(", ");
    if text.is_empty() { "—".into() } else { text }
}
impl Draft {
    fn comparison(&self, i: usize) -> Vec<(&'static str, String)> {
        let n = &self.nodes[i];
        let mut settings = self
            .edges
            .iter()
            .filter_map(|&(a, b)| (b == i && self.nodes[a].kind == "settings").then_some(a))
            .collect::<Vec<_>>();
        settings.sort_by_key(|&a| {
            (
                match field(&self.nodes[a], "settingsLayer", "linked") {
                    "project" => 0,
                    "recipe" => 1,
                    _ => 2,
                },
                self.node_id(a),
            )
        });
        let inherit = field(n, "inheritance", "inherit");
        let default_model = settings.iter().rev().find_map(|&a| {
            field(&self.nodes[a], "modelDefault", "")
                .split_once('=')
                .and_then(|(provider, m)| (provider == n.provider).then_some(m))
        });
        let mut issues = Vec::new();
        let mut rows = vec![
            (tr("역할", "Role"), n.kind.clone()),
            (tr("제공사", "Provider"), n.provider.clone()),
            (
                tr("모델", "Model"),
                if n.model.is_empty() {
                    tr("기본값", "Default").into()
                } else {
                    n.model.clone()
                },
            ),
            (
                tr("호출", "Route"),
                field(n, "executionMode", tr("실행 전 선택", "Choose at launch")).into(),
            ),
            (
                tr("기본 모델", "Model default"),
                format!(
                    "{} · {}",
                    field(n, "modelMode", "replace"),
                    default_model.unwrap_or("—")
                ),
            ),
        ];
        if field(n, "modelMode", "") == "inherit" && default_model != Some(n.model.as_str()) {
            issues.push(tr("상속 모델 불일치", "Stale inherited model").into());
        }
        if !n.agent() {
            rows.push((tr("세부 설정", "Configuration"), n.summary()));
            return rows;
        }
        if !self.edges.iter().any(|&(_, target)| target == i) {
            issues.push(tr("선행 연결 없음", "No incoming edges").into())
        }
        if self.scope == "read_only" && matches!(n.kind.as_str(), "code" | "test") {
            issues.push(tr("읽기 전용 범위", "Read-only scope").into())
        }
        if n.provider == "gemini" {
            issues.push(tr("Gemini CLI 수동 인계", "Gemini CLI manual handoff").into());
        }
        if self.local_only && !matches!(n.provider.as_str(), "manual" | "ollama" | "lmstudio") {
            issues.push(
                tr(
                    "로컬 전용 · 외부 역할 차단",
                    "Local-only · external role blocked",
                )
                .into(),
            );
        }
        let incoming = self
            .edges
            .iter()
            .copied()
            .filter(|&(_, b)| b == i)
            .flat_map(|(a, b)| {
                self.expanded_wire(a, b)
                    .unwrap_or_default()
                    .into_iter()
                    .map(move |(out, input)| (self.node_id(a), out, input))
            })
            .collect::<Vec<_>>();
        rows.push((
            tr("입력 연결", "Inputs"),
            unique(
                incoming
                    .iter()
                    .map(|(id, out, input)| format!("{id}.{out} → {input}")),
            ),
        ));
        let mut config = vec![
            (tr("추론 강도", "Effort"), "effort"),
            (tr("출력 상한", "Output limit"), "outputTokens"),
            (tr("로컬 호출 한도", "Local turn limit"), "localSteps"),
            (tr("중간 검사", "Intermediate checks"), "localCheck"),
            (tr("상세 검사 결과", "Detailed results"), "localDetail"),
        ];
        if n.kind == "review" {
            config.push((tr("필수 리뷰", "Required review"), "required"));
        }
        for (name, key) in config {
            let default = match key {
                "required" => "true",
                "localCheck" | "localDetail" => "false",
                _ => "—",
            };
            rows.push((
                name,
                n.detail
                    .get(key)
                    .map(|v| v.as_str().map_or_else(|| v.to_string(), str::to_owned))
                    .unwrap_or_else(|| default.into()),
            ));
        }
        rows.push((tr("추가 지시", "Instructions"), n.task.clone()));
        let all = self
            .files
            .iter()
            .chain(&self.tests)
            .chain(&self.targets)
            .map(|s| s.replace('\\', "/"))
            .chain(self.new_tests())
            .collect::<Vec<_>>();
        let allowed = |field| {
            let paths = list(n, field)
                .iter()
                .map(|s| s.replace('\\', "/"))
                .collect::<Vec<_>>();
            if paths.is_empty() { all.clone() } else { paths }
        };
        let read = allowed("readPaths");
        let send = allowed("sendPaths");
        let sent = send
            .iter()
            .filter(|p| read.contains(p) && all.contains(p))
            .cloned()
            .collect::<Vec<_>>();
        if sent.is_empty() {
            issues.push(tr("전송 경로 없음", "No deliverable paths").into())
        }
        if n.kind == "review" {
            let targets = incoming
                .iter()
                .filter(|(_, _, input)| input == "target")
                .map(|(id, out, _)| format!("{id}.{out}"))
                .collect::<Vec<_>>();
            if targets.is_empty() {
                issues.push(tr("검토 대상 미연결", "Missing review target").into());
            }
            rows.push((tr("검토 대상", "Review target"), unique(targets)));
        }
        rows.push((tr("읽기", "Read"), unique(read)));
        rows.push((tr("전송", "Send"), unique(sent)));
        let writable = if n.kind == "code" {
            self.files
                .iter()
                .chain(&self.targets)
                .map(|s| s.replace('\\', "/"))
                .collect::<Vec<_>>()
        } else {
            self.tests
                .iter()
                .map(|s| s.replace('\\', "/"))
                .chain(self.new_tests())
                .collect::<Vec<_>>()
        };
        rows.push((
            tr("쓰기", "Write"),
            if matches!(n.kind.as_str(), "code" | "test") && n.detail["readOnly"] != true {
                let permitted = allowed("paths");
                unique(writable.into_iter().filter(|p| permitted.contains(p)))
            } else {
                "—".into()
            },
        ));
        rows.push((
            tr("상속 순서", "Layer order"),
            unique(settings.iter().map(|&a| {
                let settings = &self.nodes[a];
                let version = settings.detail["settingPin"]["version"]
                    .as_u64()
                    .map(|v| format!(" v{v}"))
                    .unwrap_or_default();
                format!("{} · {}{version}", settings.name, self.node_id(a))
            })),
        ));
        for (j, (name, mode)) in [
            (tr("스킬", "Skills"), "skillsMode"),
            (tr("컨텍스트", "Context"), "contextMode"),
            (tr("훅", "Hooks"), "hooksMode"),
            (tr("기억", "Memory"), "memoryIdsMode"),
        ]
        .into_iter()
        .enumerate()
        {
            let m = field(
                n,
                mode,
                if j == 2 && inherit == "empty" {
                    "replace"
                } else {
                    inherit
                },
            );
            let mut tokens = vec![];
            let mut inline = vec![];
            for source in settings
                .iter()
                .map(|&a| &self.nodes[a])
                .filter(|s| m == "inherit" || j == 2 && s.detail["optionalHooks"] != true)
                .chain((m != "empty").then_some(n))
            {
                if j == 3 {
                    tokens.extend(list(source, "memoryIds"))
                } else {
                    tokens.extend(source.refs[j].clone())
                }
                if j == 1 && !field(source, "context", "").is_empty() {
                    inline.push(field(source, "context", ""))
                }
            }
            if !tokens.is_empty() && !self.can_bind_material(i, j) {
                issues.push(format!("{name} · {}", tr("로컬 전용", "Local only")));
            }
            if tokens.iter().collect::<BTreeSet<_>>().len() > 16
                || inline.join("\n").encode_utf16().count() > 16384
            {
                issues.push(format!(
                    "{name} · {}",
                    tr("공유 설정 한도 초과", "Shared settings limit exceeded")
                ));
            }
            let mut text = unique(tokens);
            if !inline.is_empty() {
                text.push_str(&format!(
                    " · {} {}",
                    inline.join("\n").chars().count(),
                    tr("자", "characters")
                ));
            }
            rows.push((name, format!("{m} · {text}")));
        }
        rows.push((tr("연결 상태", "Routing notes"), unique(issues)));
        rows
    }
}
impl State {
    pub(super) fn show_comparison(&mut self) {
        if self.selection.len() < 2 {
            let agents = self
                .draft
                .nodes
                .iter()
                .enumerate()
                .filter_map(|(i, n)| n.agent().then_some(i))
                .collect::<Vec<_>>();
            if !agents.is_empty() {
                self.selection = agents
            }
        }
        self.screen = Screen::Compare
    }
    pub(super) fn comparison_action(&mut self, cmd: &str, args: &[String]) -> Result<()> {
        match cmd {
            "compare.edit" | "compare.role" => {
                let i = args
                    .first()
                    .and_then(|s| s.parse::<usize>().ok())
                    .filter(|i| self.selection.contains(i))
                    .ok_or(BAD)?;
                self.selection = vec![i];
                self.screen = Screen::Edit;
                if cmd == "compare.role" {
                    self.press("plan.open", &[])?;
                }
            }
            "compare.add" => self.screen = Screen::Add,
            "compare.clone" | "compare.delete" | "compare.left" | "compare.top" | "compare.all" => {
                self.gesture(&[cmd.trim_start_matches("compare."), "0", "0", "0", "0"])?;
            }
            "compare.output" => {
                self.press("rt.output", &[])?;
            }
            _ => return Err(BAD),
        }
        Ok(())
    }
    pub(super) fn context_page(&self) -> Page {
        let title = tr("캔버스 바로가기", "Canvas actions");
        let mut q = Page::new(
            title,
            self.selection
                .iter()
                .map(|&i| self.draft.nodes[i].name.clone())
                .collect::<Vec<_>>()
                .join(" · "),
        );
        if !self.selection.is_empty() {
            q.btn(tr("편집", "Edit"), "n8");
            q.btn(tr("선택 비교", "Compare"), "n36");
            q.btn(tr("복제", "Duplicate"), "compare.clone");
            if self.selection.len() > 1 {
                q.btn(tr("왼쪽 맞춤", "Align left"), "compare.left");
                q.btn(tr("위쪽 맞춤", "Align top"), "compare.top");
            }
            if super::native_core() {
                q.btn(tr("참여 CLI", "Participant"), "n21");
                if !self.project.dir.is_empty() {
                    q.btn(tr("여기까지 실행", "Run through node"), "compare.output");
                }
            }
            q.confirm(
                tr("삭제", "Delete"),
                "compare.delete",
                tr(
                    "선택한 노드와 연결을 지울까요?",
                    "Delete selected nodes and connections?",
                ),
            );
        } else {
            q.btn(tr("여기에 추가", "Add here"), "compare.add");
            q.btn(tr("전체 선택", "Select all"), "compare.all");
            q.btn(tr("선택 비교", "Compare"), "n36");
        }
        q.btn(tr("캔버스", "Canvas"), "home");
        q
    }
    pub(super) fn comparison_page(&self) -> Page {
        let chosen = self
            .selection
            .iter()
            .map(|&i| (&self.draft.nodes[i], self.draft.comparison(i)))
            .collect::<Vec<_>>();
        let mut common = vec![];
        let mut differences = vec![];
        let mut keys = BTreeSet::new();
        for (_, rows) in &chosen {
            for (k, val) in rows {
                if !keys.insert(*k) {
                    continue;
                }
                let group = chosen
                    .iter()
                    .map(|(n, fields)| {
                        (
                            *n,
                            fields
                                .iter()
                                .find(|(key, _)| key == k)
                                .map_or("—", |(_, v)| v.as_str()),
                        )
                    })
                    .collect::<Vec<_>>();
                if group.iter().all(|(_, v)| *v == val) {
                    common.push(format!("{k}   {val}"))
                } else {
                    differences.push(format!(
                        "{k}\n{}",
                        group
                            .iter()
                            .map(|(n, v)| format!("   {}   {v}", n.name))
                            .collect::<Vec<_>>()
                            .join("\n")
                    ))
                }
            }
        }
        let mut page = Page::new(
            tr("선택 비교", "Compare selection"),
            format!(
                "{} · {}\n{}\n\n{}\n{}\n\n{}\n{}",
                self.selection.len(),
                tr("선택", "selected"),
                chosen
                    .iter()
                    .map(|(n, _)| n.name.as_str())
                    .collect::<Vec<_>>()
                    .join("  /  "),
                tr("다른 값", "Differences"),
                differences.join("\n\n"),
                tr("공통값", "Shared values"),
                common.join("\n")
            ),
        );
        let roles = self
            .selection
            .iter()
            .map(|&i| {
                (
                    format!("{} · {}", self.draft.nodes[i].name, self.draft.node_id(i)),
                    i.to_string(),
                )
            })
            .collect::<Vec<_>>();
        page.body.insert_str(
            0,
            &format!(
                "{}\n{} · {}\n\n",
                self.project.dir,
                self.draft.scope,
                if self.draft.local_only {
                    tr("로컬 전용", "Local only")
                } else {
                    tr("역할별 전송 검토", "Review each route")
                }
            ),
        );
        if page.body.len() > 750_000 {
            page.body.truncate(page.body.floor_char_boundary(750_000));
            page.body.push_str(tr(
                "\n나머지는 개별 편집에서 확인하세요.",
                "\nOpen each node to see remaining details.",
            ));
        }
        if let Some((_, id)) = roles.first() {
            page.choice(tr("개별 편집", "Edit node"), id, &roles);
            page.btn(tr("선택 노드 편집", "Edit selected"), "compare.edit");
            if super::native_core() {
                page.btn(tr("실행 계획 확인", "Review plan"), "au.inspect");
            }
        }
        page.btn(tr("캔버스", "Canvas"), "home");
        page
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn comparison_never_gives_test_files_to_code_or_code_files_to_tests() {
        let mut draft = Draft {
            files: vec![r"src\a.rs".into()],
            tests: vec!["tests/b.rs".into()],
            ..Default::default()
        };
        for (kind, expected) in [("code", "src/a.rs"), ("test", "tests/b.rs")] {
            draft.nodes.push(Node::new(kind, 0, 0).unwrap());
            let fields = draft.comparison(draft.nodes.len() - 1);
            assert_eq!(
                fields
                    .iter()
                    .find(|x| x.0 == tr("쓰기", "Write"))
                    .unwrap()
                    .1,
                expected
            );
        }
    }
}
