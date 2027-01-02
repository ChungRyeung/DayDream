use super::*;
fn choices(items: &[(&str, &str)]) -> Vec<(String, String)> {
    items
        .iter()
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .collect()
}
fn val<'a>(v: &'a Value, k: &str) -> &'a str {
    v[k].as_str().unwrap_or_default()
}
fn strings(value: &Value) -> String {
    value
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>()
        .join("\n")
}
fn lines(v: &str) -> Vec<&str> {
    v.lines().map(str::trim).filter(|s| !s.is_empty()).collect()
}
fn entries<'a>(v: &'a [String]) -> impl Fn(usize) -> Result<&'a str> {
    |i| v.get(i).map(String::as_str).ok_or(BAD)
}
pub(super) fn providers(local: bool) -> Vec<(String, String)> {
    graph::PROVIDERS
        .iter()
        .chain(graph::PAID.iter())
        .filter(|&&s| !local || matches!(s, "ollama" | "lmstudio"))
        .map(|&s| (s.into(), s.into()))
        .collect()
}
impl Node {
    pub(in crate::standalone) fn extra_fields(&self, q: &mut Page) {
        let d = &self.detail;
        match self.kind.as_str(){
      "human"=>{
         q.body="응답을 조건 분기의 입력으로 연결하세요. 미리 정한 응답이 없으면 실행 중에 답변을 기다립니다.".into();
         q.entry("질문",'e',val(d,"question"));
         q.entry("선택지 · 한 줄에 하나, 빈칸이면 자유 입력",'m',&strings(&d["choices"]));
         q.entry("미리 정할 응답 · 선택 사항",'e',val(d,"answer"));
         q.choice("실행 중 자문 · 전송마다 PC 승인",d["advisor"].as_str().unwrap_or("off"),&choices(&[
            ("사용 안 함","off"),("Antigravity ACP","antigravity"),("Gemini CLI · 조직용","gemini"),("전용 API · 별도 과금","panel")]));
      }
      "condition"=>{
         q.body="판정할 입력 하나를 source에 연결하고, 결과에 따라 실행할 노드에 yes 또는 no를 이으세요. 검사 결과에는 통과나 실패만 선택합니다.".into();
         q.choice("판정",val(d,"op"),&choices(&[
            ("문구와 일치","equals"),("문구 포함","contains"),("문구 없음","not_contains"),
            ("비어 있지 않음","nonempty"),("검사 통과","passed"),("검사 실패","failed")]));
         q.entry("비교 문구 · 문구 판정 시에만",'e',val(d,"value"));
      }
      "retry"=>{
         q.body="policy를 검사 노드의 retry로 연결하세요. 검사 실패 조건으로만 되돌릴 수 있습니다. 분석·재계획 역할은 각각 전용 로컬 계획 노드를 이용합니다.".into();
         q.choice("최대 재시도",&d["limit"].to_string(),&choices(&[("사용 안 함","0"),("1회","1"),("2회","2"),("3회","3")]));
         q.choice("보완할 역할",val(d,"role"),&choices(&[("자동","auto"),("구현","code"),("테스트","test")]));
         q.entry("시간 제한 · 초",'e',&d["timeoutSec"].to_string());
      }
      "merge"=>q.body="입력, 질문, 계획 또는 리뷰 결과를 items에 모아 다음 노드로 보냅니다. 실행하지 않은 분기는 제외합니다.".into(),
      "settings"=>{
         q.body="연결된 노드의 설정 상속 규칙에 따라 공통 지시와 자료를 적용합니다. 전송 범위는 실행 준비에서 확인하세요.".into();
         q.entry("공통 지시",'m',val(d,"context"));
      }
      "fanout"=>{
         let roles=choices(&[("계획","plan"),("구현","code"),("테스트","test"),("리뷰","review")]);
         let agents=d["agents"].as_array().expect("validated team");
         q.body=format!("같은 역할을 서로 다른 모델에 배정합니다. 계획과 리뷰는 결과 병합으로 모으고, 구현 대안은 후보 검사로 연결하세요.\n{}",agents.iter().map(|a|a["label"].as_str().unwrap_or("")).collect::<Vec<_>>().join("  /  "));
         q.choice("공통 역할",val(&agents[0]["config"],"role"),&roles);
         q.choice("팀원 선택","0",&agents.iter().enumerate().map(|(i,a)|(format!("{} · {}",i+1,val(a,"label")),i.to_string())).collect::<Vec<_>>());
      }
      "subflow"=>{
         let (inputs,outputs)=self.ports();
         q.body=format!("고정 버전  {}\n입력  {inputs}\n출력  {outputs}\n\n버전을 교체하려면 기존 연결을 확인하고 저장 버전에서 새 노드를 추가하세요.",self.summary());
      }
      "check"=>{
         q.body.push_str("\n후보 모드는 한 그룹에 구현 노드 하나 이상을 두세요. 에이전트 속성에서 그룹을 지정할 수 있습니다. 후보별 검사와 최종 검사가 필요합니다.");
         q.choice("결과 수집",if d["mode"]=="compete"{val(d,"join")}else{"integrate"},&choices(&[
           ("한 작업 사본에 통합","integrate"),("후보 · 모두 성공","all_succeeded"),("후보 · 모두 종료","all_settled"),("후보 · 처음 성공","first_succeeded")]));
         q.entry("통과해야 할 후보 수",'e',&d["minSuccess"].as_u64().unwrap_or(1).to_string());
         q.choice("테스트 작성자",if d["requireTest"]==false{"optional"}else{"required"},&choices(&[("지정 시 성공 필수 · 후보는 그룹마다 배치","required"),("선택 사항","optional")]));
         q.choice("회귀 증명",if d["redGreen"]==true{d["proofRunner"].as_str().unwrap_or("on")}else{"off"},&choices(&[("일반 검사","off"),("파일 형식으로 선택","on"),("Node 내장 검사","node"),("Python unittest","python"),("Python pytest","pytest"),("Vitest · 설치 경로 필요","vitest")]));
         q.entry("새 테스트 이름",'e',val(d,"testId"));
         q.entry("검증문 · assert.equal 등",'e',val(d,"assertion"));
         q.entry("기대값",'e',val(d,"expected"));
         q.entry("파일별 사례 · 한 줄에 한 건",'m',val(d,"proofRows"));
         q.body.push_str("\n회귀 증명에는 기존 테스트와 테스트 담당자가 필요합니다. 사례 목록을 입력하면 위의 단일 사례를 대체합니다. 형식은 경로 | 이름 | 검증문 | 기대값입니다.\n예) test_calc.py | test_add | assert.equal(add(2, 3), 5) | 5\n새 파일에 한해 끝에 | calc.py 처럼 선택한 구현 모듈을 덧붙입니다. Python은 test_로 시작하는 이름을 쓰세요.");
      }
      "plan"=>{
         q.choice("계획 역할",if d["orchestrator"]==true{"lead"}else{"plan"},&choices(&[("일반 계획","plan"),("작업 배정 · 오케스트레이터","lead")]));
         q.entry("위임받은 작업 · 선택 사항",'e',val(d,"task"));
      }
      "code"|"test"=>{
         q.entry("후보 그룹 · 비우면 노드별 분리",'e',val(d,"groupId"));
         q.entry("위임받은 작업 · 선택 사항",'e',val(d,"task"));
      }
      "review"=>q.entry("위임받은 작업 · 선택 사항",'e',val(d,"task")),
      _=>{}
    }
    }
    pub(in crate::standalone) fn edit_extra(&mut self, fields: &[String]) -> Result<()> {
        let f = entries(fields);
        let number = |i| {
            f(i)?
                .trim()
                .parse::<u64>()
                .map_err(|_| "숫자로 입력하세요.")
        };
        let d = &mut self.detail;
        match self.kind.as_str() {
            "human" => {
                let answer = f(3)?.trim();
                let advisor = fields.get(4).map(String::as_str).unwrap_or("off");
                if advisor != "off"
                    && (!matches!(advisor, "antigravity" | "gemini" | "panel")
                        || !answer.is_empty())
                {
                    return Err("자문을 사용하려면 미리 정할 응답을 비워 주세요.");
                }
                *d = json!({"question":f(1)?.trim(),"choices":lines(f(2)?),"duringRun":answer.is_empty()});
                if advisor != "off" {
                    d["advisor"] = advisor.into();
                }
                if !answer.is_empty() {
                    d["answer"] = answer.into()
                }
            }
            "condition" => {
                let op = f(1)?;
                *d = json!({"op":op});
                if !matches!(op, "passed" | "failed" | "nonempty") {
                    d["value"] = f(2)?.into()
                }
            }
            "settings" => {
                if d["context"] != f(1)? {
                    if d.get("settingPin").is_some() {
                        return Err(
                            "고정된 공통 설정은 세부 사항에서 고정을 해제한 뒤 편집하세요.",
                        );
                    }
                    d["context"] = f(1)?.into();
                    for k in ["snapshot", "settingPin", "autoDefault", "autoTargets"] {
                        d.as_object_mut().ok_or(BAD)?.remove(k);
                    }
                }
            }
            "retry" => *d = json!({"limit":number(1)?,"role":f(2)?,"timeoutSec":number(3)?}),
            "fanout" => {
                for agent in d["agents"].as_array_mut().ok_or(BAD)? {
                    agent["config"]["role"] = f(1)?.into()
                }
            }
            "check" if fields.len() >= 5 => {
                let join = f(2)?;
                let required = f(4)? == "required";
                if fields.len() >= 9 && f(5)? != "off" {
                    let runner = f(5)?;
                    if !required
                        || !matches!(runner, "on" | "python" | "node" | "pytest" | "vitest")
                    {
                        return Err("회귀 증명에는 테스트 담당자를 필수로 지정하세요.");
                    }
                    let min = if join == "integrate" { 1 } else { number(3)? };
                    if join == "first_succeeded" && min != 1 {
                        return Err("첫 성공 기준은 통과 수를 1로 설정하세요.");
                    }
                    self.require_tool = true;
                    let rows = fields.get(9).map(String::as_str).unwrap_or_default().trim();
                    let mut info = json!({"mode":if join=="integrate"{"integrate"}else{"compete"},"join":if join=="integrate"{"all_succeeded"}else{join},"minSuccess":min,"requireTest":true,"redGreen":true});
                    if runner != "on" {
                        info["proofRunner"] = runner.into()
                    }
                    if rows.is_empty() || !f(6)?.trim().is_empty() {
                        info["testId"] = f(6)?.trim().into();
                        info["assertion"] = f(7)?.trim().into();
                        info["expected"] = f(8)?.trim().into();
                    }
                    if !rows.is_empty() {
                        info["proofRows"] = rows.into()
                    }
                    *d = info;
                } else if join == "integrate" {
                    *d = if required {
                        Value::Null
                    } else {
                        json!({"mode":"integrate","minSuccess":1,"requireTest":false,"join":"all_succeeded"})
                    }
                } else {
                    let min = number(3)?;
                    if join == "first_succeeded" && min != 1 {
                        return Err("첫 성공 기준은 통과 수를 1로 설정하세요.");
                    }
                    self.require_tool = true;
                    *d = json!({"mode":"compete","minSuccess":min,"requireTest":required,"join":join})
                }
            }
            "plan" | "code" | "test" | "review" if fields.len() > 7 => {
                if d.is_null() {
                    *d = json!({})
                }
                let cfg = d.as_object_mut().ok_or(BAD)?;
                for field in ["task", "orchestrator", "groupId"] {
                    cfg.remove(field);
                }
                let task = match self.kind.as_str() {
                    "plan" => {
                        if f(7)? == "lead" {
                            cfg.insert("orchestrator".into(), true.into());
                        }
                        f(8)?
                    }
                    "code" | "test" => {
                        let group = f(7)?.trim();
                        if !group.is_empty() {
                            cfg.insert("groupId".into(), group.into());
                        }
                        f(8)?
                    }
                    _ => f(7)?,
                };
                if !task.trim().is_empty() {
                    cfg.insert("task".into(), task.trim().into());
                }
                if cfg.is_empty() {
                    *d = Value::Null
                }
            }
            _ => {}
        }
        Ok(())
    }
    pub(super) fn access_page(&self, draft: &Draft) -> Page {
        let mut files = draft.files.clone();
        files.extend(draft.tests.clone());
        let mut q = Page::new(
            "노드 작업 범위",
            format!(
                "{}\n빈칸은 선택한 파일 전체입니다. 경로를 한 줄에 하나씩 입력하세요. 전달 대상은 읽기 범위와 전송 범위가 겹치는 파일입니다.\n\n{}",
                self.name,
                files.join("\n")
            ),
        );
        for (label, k) in [
            ("읽기 허용", "readPaths"),
            ("전송 허용", "sendPaths"),
            ("편집 허용", "paths"),
        ] {
            q.entry(label, 'm', &strings(&self.detail[k]));
        }
        q.choice(
            "편집 권한",
            if self.detail["readOnly"] == true {
                "read"
            } else {
                "role"
            },
            &choices(&[("역할에 따름", "role"), ("읽기 전용", "read")]),
        );
        q.btn("범위 저장", "au.save_access");
        q.btn("취소", "node");
        q
    }
    pub(super) fn save_access(&mut self, fields: &[String], available: &[String]) -> Result<()> {
        if !self.agent() {
            return Err(BAD);
        }
        let f = entries(fields);
        if self.detail.is_null() {
            self.detail = json!({})
        }
        let cfg = self.detail.as_object_mut().ok_or(BAD)?;
        for (i, key) in ["readPaths", "sendPaths", "paths"].into_iter().enumerate() {
            let entries = lines(f(i)?);
            cfg.remove(key);
            if entries.is_empty() {
                continue;
            }
            if entries
                .iter()
                .any(|p| !available.iter().any(|src| src == p))
            {
                return Err("작업 파일에 지정된 경로만 입력하세요.");
            }
            cfg.insert(key.into(), json!(entries));
        }
        if f(3)? == "read" {
            cfg.insert("readOnly".into(), true.into());
        } else {
            cfg.remove("readOnly");
        }
        if cfg.is_empty() {
            self.detail = Value::Null
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn proof_table_roundtrips_through_visible_editor_and_host() {
        let mut state = State::default();
        state.draft.files.push("calc.py".into());
        state.draft.tests.push("test_calc.py".into());
        let index = state
            .draft
            .nodes
            .iter()
            .position(|n| n.kind == "check")
            .unwrap();
        state.selection = vec![index];
        state.screen = Screen::Edit;
        let form = state.page().frame(91);
        let parsed = crate::work::Form::parse(form.strip_prefix("FORM\t").unwrap()).unwrap();
        assert_eq!(parsed.fields.len(), 10);
        let mut inputs = parsed
            .fields
            .iter()
            .map(|f| f.value.clone())
            .collect::<Vec<_>>();
        inputs[5] = "pytest".into();
        inputs[9]="test_calc.py | test_add | assert.equal(add(2,3),5) | 5\ntest_more.py | test_total | assert.equal(add(2,4),6) | 6 | calc.py".into();
        let node = &mut state.draft.nodes[index];
        node.edit_extra(&inputs).unwrap();
        assert!(node.require_tool);
        assert_eq!(state.draft.new_tests(), ["test_more.py"]);
        let doc = state.draft.json(r"C:\example").unwrap();
        dd_host::validate_canvas(&doc).unwrap();
        let (_, draft) = Draft::from_document(&doc, |_| Err(BAD)).unwrap();
        assert_eq!(draft.nodes[index].detail["proofRows"], inputs[9]);
        assert_eq!(draft.nodes[index].detail["proofRunner"], "pytest");
    }
}
