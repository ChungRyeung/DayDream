use super::*;

fn describe(block: &Value) -> String {
    let mut lines = vec![];
    for n in block["nodes"].as_array().into_iter().flatten() {
        let c = &n["config"];
        let parts = [&n["label"], &n["kind"], &c["provider"], &c["model"]]
            .into_iter()
            .filter_map(Value::as_str)
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        lines.push(parts.join(" · "));
    }
    for (k, label) in [("inputs", "입력"), ("outputs", "출력")] {
        let ports = block[k]
            .as_object()
            .into_iter()
            .flat_map(|o| o.keys())
            .map(String::as_str)
            .collect::<Vec<_>>();
        lines.push(format!(
            "{label}  {}",
            if ports.is_empty() {
                "없음".into()
            } else {
                ports.join(" · ")
            }
        ))
    }
    lines.join("\n")
}

impl State {
    pub(in crate::standalone) fn author_page(&self) -> Page {
        let ed = &self.editor;
        let d = &self.draft;
        let node = self.selection.first().and_then(|&i| d.nodes.get(i));
        let mut q = match ed.mode {
            "policy" | "policy_env" | "policy_review" | "policy_refs" => return self.policy_page(),
            "agent_options" | "inherit" | "memory_links" => return self.web_options_page(),
            "prices" => self.price_page(),
            "rate_form" => self.rate_form_page(),
            "defaults" | "publish" | "setting" | "review_setting" => return self.pref_page(),
            "import" => {
                let mut q = Page::new(
                    "워크플로우 가져오기",
                    "저장한 그래프 파일을 수정하지 않고 캔버스용 사본을 엽니다. 작업 폴더와 파일은 다음 화면에서 확인하세요.",
                );
                q.entry("워크플로우 파일 · .json 절대 경로", 'e', "");
                q.btn("구성 확인", "au.from_file");
                q.btn("저장 버전", "rt.desk_archive");
                q
            }
            "copy" => {
                let mut q = Page::new("캔버스 사본 열기", &ed.preview);
                q.entry("사용할 작업 폴더", 'f', &self.project.dir);
                q.confirm("사본 열기","au.copy","현재 캔버스를 교체하고 지정한 폴더의 파일로 편집할까요? 저장하지 않은 현재 변경은 사라집니다.");
                q
            }
            "ports" => {
                let mut q = Page::new(
                    "포트 연결",
                    "두 노드를 선택해 호환되는 포트를 확인하세요. 기존 연결을 바꾸거나 끊을 수도 있습니다.",
                );
                let cards = d
                    .nodes
                    .iter()
                    .enumerate()
                    .map(|(i, n)| (format!("{} · {}", d.node_id(i), n.name), i.to_string()))
                    .collect::<Vec<_>>();
                if cards.len() > 1 {
                    q.choice(
                        "출력 노드",
                        &self.selection.first().unwrap_or(&0).to_string(),
                        &cards,
                    );
                    q.choice(
                        "입력 노드",
                        &self.selection.get(1).unwrap_or(&1).to_string(),
                        &cards,
                    );
                    q.btn("포트 선택", "au.choose");
                    if !d.edges.is_empty() {
                        q.choice("기존 연결", "", &d.route_names());
                        q.btn("연결 편집", "au.route");
                    }
                } else {
                    q.btn("노드 추가", "n9")
                }
                q
            }
            "pick" => {
                let (i, j) = ed.pair;
                let names = |k| d.nodes.get(k).map(|n: &Node| n.name.as_str()).unwrap_or("");
                let mut q = Page::new(
                    "포트 선택",
                    format!(
                        "{} → {}\n입력에 전달할 데이터를 선택하세요.",
                        names(i),
                        names(j)
                    ),
                );
                let active = d.edges.contains(&(i, j));
                q.choice("출력 → 입력", &ed.preview, &ed.choices);
                q.btn("연결", "au.connect");
                if active {
                    q.btn("연결 해제", "au.unlink")
                }
                q.btn("다른 노드", "au.ports");
                q
            }
            "access" if node.is_some() => return node.unwrap().access_page(d),
            "member" if node.is_some() => {
                let agents = &node.unwrap().detail["agents"];
                let member = &agents[ed.member];
                let cfg = &member["config"];
                let count = agents.as_array().map_or(0, Vec::len);
                let mut q = Page::new(
                    "병렬 팀원",
                    format!(
                        "팀원 {} / {} · {}\n제공사와 모델을 지정하고 각 팀원에게 보낼 지시를 입력하세요.",
                        ed.member + 1,
                        count,
                        cfg["role"].as_str().unwrap_or("")
                    ),
                );
                q.entry(
                    "이름",
                    'e',
                    member["label"]
                        .as_str()
                        .or_else(|| member["id"].as_str())
                        .unwrap_or(""),
                );
                q.choice(
                    "제공사",
                    cfg["provider"].as_str().unwrap_or(""),
                    &node::providers(d.local_only),
                );
                q.entry("모델", 'e', cfg["model"].as_str().unwrap_or(""));
                q.entry("지시", 'm', cfg["instruction"].as_str().unwrap_or(""));
                q.entry(
                    "후보 그룹 · 선택 사항",
                    'e',
                    cfg["groupId"].as_str().unwrap_or(""),
                );
                q.btn("팀원 저장", "au.member_save");
                if count < 16 {
                    q.btn("저장 후 추가", "au.member_add")
                }
                if count > 2 {
                    q.confirm(
                        "팀원 삭제",
                        "au.member_remove",
                        "이 팀원을 병렬 실행에서 제외할까요?",
                    )
                }
                q.btn("팀으로", "node");
                q
            }
            "inspect" => {
                let mut q = Page::new("실행 계획", &ed.preview);
                q.btn("실행 준비", "full");
                q
            }
            "bank" => {
                let mut q = Page::new(
                    "하위 워크플로우",
                    "저장한 버전을 선택하거나 Ctrl + 클릭으로 노드를 함께 선택해 저장하세요. 선택 영역을 오가는 연결이 입출력 포트가 됩니다. 하위 흐름은 다른 이름으로 최대 3단계까지 묶을 수 있습니다.",
                );
                if !ed.choices.is_empty() {
                    q.choice("이름 · 고정 버전", "", &ed.choices);
                    q.btn("버전 확인", "au.preview_block")
                } else {
                    q.body.push_str("\n아직 저장된 버전이 없습니다.")
                }
                q.btn("선택 노드 저장", "au.capture");
                q
            }
            "block" => {
                let mut q = Page::new(
                    "버전 확인",
                    format!(
                        "{} · v{}\n{}",
                        ed.pin["name"].as_str().unwrap_or(""),
                        ed.pin["version"],
                        describe(&ed.body)
                    ),
                );
                q.btn("캔버스에 추가", "au.insert");
                q.btn("다른 버전", "au.bank");
                q
            }
            "capture" => {
                let mut q = Page::new("하위 워크플로우 저장", describe(&ed.body));
                q.entry("이름", 'e', "");
                q.confirm(
                    "버전 저장",
                    "au.store",
                    "입출력과 함께 새 버전으로 저장할까요?",
                );
                q.confirm(
                    "저장 후 접기",
                    "au.collapse",
                    "저장한 버전으로 선택한 노드를 묶고 외부 연결을 유지할까요?",
                );
                q
            }
            _ => {
                let mut q = Page::new(
                    "고급 구성",
                    "모든 노드에 적용할 실행 범위와 예산을 지정한 뒤 설정 반영을 누르세요.",
                );
                q.choice(
                    "실행 범위",
                    &d.scope,
                    &[
                        ("승인 후 적용".into(), "applicable".into()),
                        ("변경 제안만".into(), "proposal_only".into()),
                        ("읽기 전용".into(), "read_only".into()),
                    ],
                );
                q.entry("최대 동시 작업 · 1~16", 'e', &d.parallel.to_string());
                q.entry("전체 시간 제한 · 초", 'e', &d.timeout.to_string());
                q.entry("최대 호출 수", 'e', &d.max_calls.to_string());
                q.btn("설정 반영", "au.settings");
                if let Ok(line) = dd_client::cost::summary(&d.cost_plan) {
                    q.body.push_str(&format!("\n{line}"));
                }
                q.btn("역할별 비용 계획", "au.prices");
                if d.execution_version == Some(1) {
                    q.body.push_str(
                        "\n실행 규칙 v1 · 정적 분기는 질문 노드에서 답을 미리 지정합니다.",
                    );
                    q.confirm("실행 규칙 v2로 전환", "au.upgrade", "실행 중 분기와 질문을 사용하도록 전환할까요? 변경 전 배선과 사전 답변은 유지합니다. 실행 경로를 다시 확인하세요.");
                }
                q.btn("공유 설정 버전", "au.pref.open");
                q.btn("포트 연결", "au.ports");
                q.btn("하위 워크플로우", "au.bank");
                q.btn("선택 노드 저장", "au.capture");
                q.btn("자동 정렬", "au.arrange");
                q.btn("가져오기", "au.import");
                q.btn("실행 계획 확인", "au.inspect");
                q
            }
        };
        q.btn("캔버스", "home");
        q
    }
}
