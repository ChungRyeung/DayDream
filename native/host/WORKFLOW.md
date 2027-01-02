# DayDream 1.19 · Rust 워크플로우 / Native workflows

## 화면에서 시작하기

1. **폴더 열기 → 새 캔버스**에서 요청과 템플릿을 지정합니다. 빈 흐름부터 시작하려면 **요청과 작업 폴더**를 고릅니다. **파일 선택**에서 구현 파일과 테스트 파일을 구분합니다.
2. **고급 노드**에서 질문이나 조건을 추가합니다. 노드를 두 번 눌러 설정합니다. 질문의 답변 출력을 조건의 비교 대상에 연결합니다. 조건의 참과 거짓을 서로 다른 역할의 실행 조건에 연결합니다. 포트가 겹치면 **포트 연결**에서 출발·도착 노드를 고르고 포트 이름으로 연결합니다.
3. 반복은 역할에서 횟수와 종료 문구를 설정합니다. 실패 후 재시도는 **검사 실패 → 원인 분석 → 보완**에서 시작합니다. 재시도 정책과 임의의 무한 순환은 구분됩니다. **고급 구성**에서 전체 호출 수, 동시 작업 수, 시간과 허용 범위를 조절합니다.
4. 여러 역할의 독립 계획을 합칠 때는 **병렬 계획 → 결과 병합 → 구현**을 선택합니다. 서로 다른 코드 후보 중 하나를 쓸 때는 **두 구현 후보 → 개별 검사 → 선택**을 씁니다. 검사에서 결과를 비교하고 채택한 사본을 다시 검사합니다.
5. Ctrl을 누른 채 노드를 선택하고 **하위 워크플로우 → 선택 노드 저장**을 누릅니다. 외부로 연결된 포트와 버전을 확인하고 **저장 후 접기**를 선택합니다. 다시 쓸 때는 **하위 흐름 → 버전 확인 → 캔버스에 추가**로 불러옵니다. 캔버스 실행 전에 고정된 버전을 확인합니다.
6. **실행 계획 확인**에서 구성을 확인한 뒤 **실행 준비 → 실행 시작**을 누릅니다. **분기 응답**으로 진행 경로를 선택합니다. 진행 중인 흐름은 **실행 목록**에서 다시 열 수 있습니다. 실행 중 작업 사본은 편집 중인 초안과 독립적입니다.

### 비정상 종료 후 중단된 노드 찾기

1. **실행 목록 → 중단 지점 복구**에서 서비스 종료 시 실행 중이던 역할을 찾습니다. 생성 시각, 실행 ID 앞부분, 역할 및 완료 단계 수를 비교합니다.
2. **중단 지점 보기**로 들어가 기존 작업 사본과 비용을 확인합니다. 비용을 확정할 수 없다면 제공사의 사용 내역을 먼저 확인하세요.
3. **재개 준비**를 확인하거나 해당 노드에서 **재시도**를 누르면 선택한 단계에 새 시도 ID가 생깁니다. 완료한 단계와 기존 작업 사본은 유지됩니다. 이전 터미널이나 유료 요청을 자동으로 다시 실행하지 않습니다. 참여 CLI 열기와 검사 시작은 사용자가 직접 선택합니다.

### 실행별 비용 계획과 내역

1. 에이전트마다 모델 ID를 정하고 **고급 구성 → 역할별 비용 계획 → 역할별 입력**을 엽니다. 예를 들어 실행 한도에 0.05를 입력하고 예상 입력 10,000토큰과 출력 2,000토큰에 각각 백만 토큰당 1.25달러와 5달러를 적용하면 1회 0.0225달러를 예약합니다. **다음 역할**로 이동해 모두 입력한 뒤 **비용 계획 반영 → 실행 계획 확인**으로 검토하세요. 여러 역할을 일괄 입력하려면 이전 화면에서 역할마다 `code,10000,2000,1.25,5`와 같은 형식으로 한 줄씩 작성합니다.
2. 실행 중 **비용 내역 → 갱신**에서 역할과 팀 질의별 예약액, 보고 토큰, 정산액을 확인합니다. 기존 캔버스의 `costPlan`도 가져오기와 버전 저장에서 유지합니다. 역할·제공사·모델이 바뀌면 다시 지정합니다. 새 실행에는 별도 한도가 생깁니다. 직접 API의 프로젝트 누적 예산과 PC 호출 승인도 계속 적용됩니다.
3. 로컬 생성·팀 질의와 직접 API 호출마다 한도를 확인합니다. 직접 API는 양쪽 단가가 모두 양수여야 하며 예상 출력 256~4096토큰을 실제 응답 상한으로 사용합니다. 사용량을 확정할 수 없는 대화형 CLI는 계획이 켜진 실행에서 열 수 없습니다. 기존 실행은 유지하고 새 초안에서만 계획을 명시적으로 해제할 수 있습니다.
4. 모델 불일치, 사용량 누락, 호출 중 재시작 시 예약을 유지하고 후속 호출을 보류합니다. 보고량이 예상보다 많거나 이미 시작된 병렬 호출이 있으면 한도를 초과할 수 있습니다. 단가와 예상량은 사용자가 정하며 실제 청구액은 달라질 수 있습니다.

5. 모든 호출이 멈춘 뒤 **비용 내역 → 미확정 호출**에서 해당 건을 고르고 확인된 금액을 USD로 입력합니다. **실행별 정산**으로 확정하면 그 호출의 예약이 직접 입력한 금액으로 바뀝니다. 금액이 0임을 확인했을 때만 0을 입력합니다. 이 작업은 토큰 통계를 추가하지 않습니다. 직접 API의 **프로젝트 예산**에서 미확정 청구를 별도로 확인합니다. 한도를 넘거나 미확정 예약이 더 있으면 후속 호출은 계속 보류됩니다.

### 선택한 파일을 다른 폴더로 옮기기

1. **파일 선택**에서 원본 파일을 고릅니다. **새 경로**에 기존 폴더 안의 빈 상대 경로를 한 줄씩 넣고 **새 경로 반영**을 누릅니다. 예를 들어 `src/a.py`와 `src/util/b.py`를 고르면 `lib/a.py`와 `lib/util/b.py`를 입력합니다. `lib`, `lib/util` 폴더가 먼저 있어야 합니다.
2. 실행을 시작한 뒤 쓰기 역할에서 **사본 편집 → 파일 이동 · 삭제**를 엽니다. 원본 폴더에 `src`, 대상 폴더에 `lib`를 입력합니다. **폴더 이동 검토**로 전체 경로 목록을 확인하고 **일괄 이동**을 누릅니다.
3. 작업 사본의 선택 파일만 한 번에 이동합니다. 비어 있지 않은 대상, 누락된 경로, 겹치는 폴더, 대소문자만 다른 이름과 역할 범위 밖 이동은 차단합니다. 실제 디렉터리와 선택하지 않은 파일은 유지합니다. 원본 반영 시 검사와 승인을 거칩니다. 1.6부터 이 화면에서 이동한 경로는 **파일별 검토**에서 출발·도착을 함께 선택하고 해제합니다. 부분 적용과 부분 Undo에서 한쪽만 지정하면 거부됩니다. 이전 버전 기록이나 직접 작성한 삭제·추가 쌍은 자동으로 묶이지 않습니다.

#### PC에서 폴더 전체·바이너리 작업하기

1. 프로젝트를 열고 **작업 폴더 → 원본 파일 작업**으로 이동합니다. 상대 경로의 대소문자까지 확인합니다. 이동 대상의 상위 폴더는 이미 있어야 합니다. 예를 들어 `assets/Icons`를 `assets/icons`로 바꾸거나, 폴더 전체를 `archive/Icons`로 이동할 수 있습니다. 대상은 비어 있어야 합니다. 폴더와 파일을 합해 256개, 전체 32 MiB까지 허용합니다.
2. **바이너리 복사·교체**는 같은 확장자의 후보를 유지하면서 대상을 작성합니다. **바이너리 삭제**는 원본 경로만 입력합니다. PNG, JPEG, GIF, ICO, BMP, WebP, WAV, WOFF, WOFF2 및 제한된 BIN을 파일당 8 MiB까지 처리합니다.
3. **변경 미리보기**에서 경로·크기·해시를 확인한 뒤 **승인·적용**을 누릅니다. 모델이나 봇으로 내용을 보내지 않습니다. 선택한 원본과 작업 기록을 NTFS 트랜잭션으로 함께 반영합니다. **작업 기록 → 상세 보기 → 원본 되돌리기**에서 변경 후 상태를 재확인한 뒤 복원합니다. 충돌하면 강제로 덮어쓰지 않습니다.
4. 상위 폴더가 필요하면 **폴더 생성**에서 원본을 비우고 대상만 입력하세요. 예를 들어 `archive/2026/assets`에서 누락된 상위 폴더를 포함해 최대 16단계까지 한 번에 생성합니다. 폴더 생성 Undo는 새로 만든 폴더의 식별 정보가 일치하고 다른 항목이 없을 때만 가능합니다.
5. 이동하거나 이동을 되돌린 직후 **초안 경로 연결**을 선택합니다. 변경된 파일과 역할별 읽기·쓰기·전송 경로를 검토한 뒤 **경로 반영**을 누릅니다. 현재 캔버스는 편집 후 직접 저장합니다. 같은 프로젝트의 보관함 초안을 선택하면 원본을 유지한 채 새 버전으로 저장합니다. 기존 실행, 고정한 하위 흐름, 지시문에 들어 있는 자유 형식의 문자열은 변경하지 않습니다. 이동 영수증과 실제 파일이 다르면 자동 연결을 중단하므로 파일을 새로 선택하세요.
6. CLI에서는 `DayDream.exe review fileset DIR plan move FROM TO`로 확인한 뒤 `review fileset DIR apply move FROM TO TICKET`을 실행합니다. `list`, `inspect ID`, `mapping ID`, `undo ID STAMP`도 같은 `review fileset DIR` 아래에 있습니다.

### 프로젝트 예산

직접 API를 쓰는 실행에서 **API 노드 → 프로젝트 예산** 또는 **사용량 → 프로젝트 예산**으로 엽니다. 이 기능은 선택 사항입니다. 누적 한도와 100만 토큰당 입출력 단가를 USD로 입력한 뒤 저장합니다. 다른 API 모델에도 각각 단가를 지정하세요. 활성화 후 단가가 없는 모델은 전송이 차단됩니다. 누적 한도를 0으로 저장하면 추가 전송을 중단합니다.

저장 시점부터 같은 프로필과 같은 NTFS 폴더의 모든 실행이 하나의 누적 예산을 공유합니다. 이전 실행의 과거 청구액, 로그인 CLI와 로컬 모델, 다른 앱의 비용은 포함하지 않습니다. 단가를 바꿔도 이전 사용액과 진행 중인 호출의 예약 단가는 유지됩니다.

유료 호출을 승인할 때 직렬화한 요청 크기에 1,024를 더한 입력 추정치와 4,096개 출력 토큰 상한으로 비용을 예약합니다. 남은 예산이 부족하거나 견적이 달라지면 전송하지 않습니다. 응답에 포함된 토큰 수로 정산하고 사용량 화면에 추정 비용을 표시합니다. 제공사 청구 내역과는 차이가 생길 수 있습니다. 중단되거나 사용량을 알 수 없는 호출의 예약은 재시작 후에도 유지됩니다. 이 경우 새 호출을 하기 전에 제공사 사용 내역을 확인한 다음 **미확정 정산**에서 금액을 입력합니다.

### 예시

**질문 → 조건 분기 → 구현 경로 선택** 템플릿에서 “최소 변경”은 Codex, “구조 개선”은 Claude Code 역할을 준비합니다. 담당 역할을 선택한 다음 사용자가 CLI를 엽니다. 계정 로그인이 필요한 CLI의 호출과 응답 전송은 별도 동작입니다.

### Visual editor

**새 캔버스 → 웹판 · 실패한 구현 다시 수정 · 회귀 증명**을 선택합니다. 기존 테스트를 통과하는지 확인하고, 새 사례만 추가한 상태에서 해당 단언이 실패하는지 확인합니다. 이어 수정본에서 대상 테스트와 전체 회귀 검사를 각각 수행합니다. 네 단계 모두 독립된 작업 사본을 만들며, 원본 적용에는 별도 승인이 필요합니다.

1. 구현 파일과 기존 테스트를 선택합니다. 검사 노드의 **회귀 증명**에서 Node, Python unittest, pytest 또는 Vitest를 고릅니다. 실행 단계에서도 같은 검사기를 직접 선택하세요. 앱을 실행하는 데 Node는 필요하지 않습니다.
2. 기존 테스트가 하나이면 이름, 검증문, 기대값을 입력할 수 있습니다. 여러 사례를 등록하려면 **파일별 사례**에 한 줄씩 입력하세요. 이 목록이 단일 사례 입력보다 우선합니다. 다음은 이미 `total`을 가져오는 기존 Python 테스트 하나와 새 테스트 파일 하나를 사용하는 예입니다.

```text
test_base.py | test_first | assert.equal(total(20, 4, 5), 85) | 85
test_more.py | test_second | assert.equal(total(4, 2, 5), 13) | 13 | total.py
test_more.py | test_third | assert.equal(total(2, 3, 5), 11) | 11 | total.py
```

3. 새 테스트 파일에만 다섯 번째 열로 선택한 구현 모듈을 지정합니다. 같은 경로에 기존 파일이 있으면 실행을 거부합니다. 기존 파일의 내용은 보존하고 담당자에게 전달된 검증 블록을 그대로 추가하세요. 통합 검사와 후보 경쟁에서 쓸 수 있으며 모든 후보에 같은 사례를 적용합니다. 한 파일에는 그룹마다 테스트 작성자 한 명이 필요합니다.
4. 하나의 검사기에 기존 파일을 포함해 테스트 최대 8개, 사례 최대 32개를 지정합니다. 경로는 영문자, 숫자와 `/._-`를 쓰고 Python 테스트 함수 이름은 `test_`로 시작합니다. 검증문은 `assert.equal`, `assert.strictEqual`, `assert.deepStrictEqual`의 단순 함수 호출과 JSON 리터럴 인자 및 기대값을 지원합니다. Python 및 Vitest 구문은 담당자에게 자동 안내됩니다. 실행 결과에서 실패한 사례를 특정할 수 없거나 기존 사례가 누락되면 증명이 성립하지 않습니다.
5. Vitest는 별도 설치된 도구만 사용합니다. 서비스 시작 전에 `DAYDREAM_VITEST` 환경 변수에 신뢰하는 `vitest.mjs` 절대 경로를 지정하고 Node를 사용할 수 있게 하세요. 패키지 설치나 다운로드는 수행하지 않습니다.

In the Check node, select one installed test runner. Use one proof per line in the order `test file | unique case ID | assertion | expected value`. Add a fifth column containing the selected implementation module only for a new test file. Each candidate and the final selection must pass the same baseline, expected failure, repaired cases and regression checks.

Open a folder and create a canvas. Pick a template, assign files, double-click nodes, then drag output sockets to inputs. The port picker resolves ambiguous pairs. Use advanced settings for concurrency, scope, duration, shared settings and call limits. Select a connected group with Ctrl-click to save a versioned subflow. Review the plan, start a run and answer branching questions from the live inspector. The JSON examples below are optional for CLI users.

## 먼저 확인할 것

1. 아래 예시에서 `dir`과 `files`를 실제 작업 폴더와 파일로 바꾼 뒤 UTF-8 JSON으로 저장합니다. `DayDream.exe preview graph.json`으로 노드와 연결을 먼저 확인합니다.
2. `DayDream.exe run graph.json`이 반환한 ID를 `RUN`에 넣습니다. `DayDream.exe status RUN`의 각 노드 행에서 9번째 탭 필드가 현재 `ATTEMPT`입니다. 응답, 재시도, 반복, 재실행 전후에는 상태를 다시 읽습니다.
3. 예시의 제공자는 모두 `manual`입니다. 실제 CLI나 모델 호출 없이 흐름을 따라갈 수 있습니다. `answer RUN pick docs ATTEMPT`로 선택하고, 준비된 `panel__first`, `panel__second`에 각각 `complete RUN NODE "계획 내용" ATTEMPT`를 전달합니다.
4. `task RUN docs ATTEMPT`로 병합한 계획을 읽고 `edit RUN docs example.txt "변경 내용" ATTEMPT`로 사본을 편집합니다. `complete RUN docs done ATTEMPT`로 반복을 끝냅니다. `code` 경로를 골랐다면 `docs` 대신 `code`를 사용합니다.
5. 수동 확인이 허용되는 이 예시에서는 사본을 확인한 뒤 `complete RUN check "확인 내용" ATTEMPT`를 입력합니다. `diff RUN`에서 변경 내용과 승인 키를 읽습니다. `apply RUN DIGEST`를 명시적으로 호출해야 원본이 바뀝니다. 적용 후 `undo RUN`으로 복구할 수 있습니다.

```json
{
  "schema": 1, "executionVersion": 2,
  "name": "Review and route", "scope": "applicable",
  "localOnly": false, "maxCalls": 8, "maxParallel": 2, "timeoutSec": 300,
  "nodes": [
    {"id":"start","kind":"Input","config":{"goal":"Update the selected file"}},
    {"id":"ws","kind":"Workspace","config":{"dir":"C:\\demo","files":["example.txt"]}},
    {"id":"pick","kind":"Human","config":{"question":"Which route?","choices":["docs","code"],"duringRun":true}},
    {"id":"branch","kind":"Condition","config":{"op":"equals","value":"docs"}},
    {"id":"panel","kind":"FanOut","config":{"agents":[
      {"id":"first","kind":"Agent","config":{"role":"plan","provider":"manual"}},
      {"id":"second","kind":"Agent","config":{"role":"plan","provider":"manual"}}
    ]}},
    {"id":"plans","kind":"Merge","config":{}},
    {"id":"docs","kind":"Agent","config":{"role":"code","provider":"manual","repeat":{"limit":2,"until":{"op":"equals","value":"done"}}}},
    {"id":"code","kind":"Agent","config":{"role":"code","provider":"manual"}},
    {"id":"check","kind":"Check","config":{"mode":"integrate"}},
    {"id":"ok","kind":"Approval","config":{}},
    {"id":"apply","kind":"Apply","config":{}}
  ],
  "edges": [
    {"from":"pick.answer","to":"branch.source"},
    {"from":"branch.yes","to":"docs.when"},
    {"from":"branch.no","to":"code.when"},
    {"from":"start.request","to":"panel.request"},
    {"from":"panel.plan","to":"plans.items"},
    {"from":"plans.results","to":"docs.results"},
    {"from":"plans.results","to":"code.results"},
    {"from":"ws.workspace","to":"docs.workspace"},
    {"from":"ws.workspace","to":"code.workspace"},
    {"from":"docs.patch","to":"check.patches"},
    {"from":"code.patch","to":"check.patches"},
    {"from":"check.final","to":"ok.final"},
    {"from":"ok.approval","to":"apply.approval"}
  ]
}
```

## 분기, 반복, 재실행

- `executionVersion: 2`는 실행 시점에 분기를 판단합니다. v1의 입력 기반 로컬 템플릿은 기존처럼 저장 전에 가지를 정리할 수 있습니다. `graph RUN`은 실행에 고정된 그래프를, `events RUN`은 최근 2,048개 전환의 순서·시각·노드·상태·시도 키·반복 횟수·사유를 보여줍니다. 로그에는 답변 본문이 들어가지 않습니다.
- `Condition.source`는 요청, 사람 답변, 계획, 작성자의 완료 설명, 병합 결과를 받습니다. `equals`, `contains`, `not_contains`, `nonempty`만 지원합니다. 검사 결과는 `passed`, `failed`로 분기합니다. 실패한 검사는 승인으로 넘어갈 수 없습니다. `Merge.items`는 선택된 입력을 모두 기다립니다.
- `repeat.limit`는 첫 회 포함 1~8회입니다. 이전 결과는 다음 작업에 포함됩니다. 새 시도마다 실행 권한을 다시 확인합니다. `auto`는 허용된 로컬 모델만 순차 진행하며 질문·검사·승인에서 멈춥니다. 수동 시작한 독립 노드는 `maxParallel` 한도에서 동시 실행할 수 있습니다.
- 통합 검사 재시도는 `{"kind":"Retry","id":"repair","config":{"role":"auto","limit":2,"timeoutSec":300}}`을 추가하고 `repair.policy → check.retry`로 연결합니다. 선택적으로 `check.checks → failed.source`, `failed.yes → repair.when`을 연결합니다. 이때 `failed`는 `{"op":"failed"}` 조건입니다. 전용 로컬 계획 노드를 `repair.analysis`와 `repair.replan`에 연결하면 실패 원인 분석 후 재계획합니다. 최대 3회이며 실패가 확인된 경우에만 작업을 다시 준비합니다. 도구 재실행, 유료 호출, 원본 적용은 자동 승인하지 않습니다.
- `rewind RUN NODE ATTEMPT`는 해당 노드와 후속 단계만 다시 준비하고 기존 승인 키를 폐기합니다. 사람 답변 등 분기 입력을 다시 선택할 때는 이전 경로의 편집 내역을 되돌립니다. 변경이 겹치면 `BRANCH_DRAFT_CONFLICT`로 중단합니다.
- `read_only`에서는 계획·리뷰만 허용하고 파일 편집, CLI 실행과 외부 검사를 막습니다. `proposal_only`는 사본까지 허용합니다. 두 모드에서 승인·적용 노드는 제거하세요. `requireTool:true` 또는 재시도 정책이 활성화된 검사는 수동 완료할 수 없습니다. v1의 `requireTest`는 테스트 담당자가 있을 때 활성 테스트 담당자를 요구합니다.

## 후보 비교

`Check.config`를 `{"mode":"compete","join":"all_settled","minSuccess":1}`로 지정하고 두 개 이상의 작성자 그룹을 모두 `check.patches`에 연결합니다. 같은 `groupId`의 코드·테스트 작성자는 한 사본을 공유합니다. 미지정 시 각 작성자의 노드 ID가 그룹 이름입니다. 서로 다른 그룹의 변경안 참조는 차단됩니다. 경쟁 모드는 통합 검사 재시도 정책과 함께 쓰지 않습니다.

| 명령 | 동작 |
| --- | --- |
| `candidates RUN` | 그룹, 상태, 통과한 자료의 해시, 선택 여부, 작성자, 요약 |
| `candidate RUN GROUP [PATH]` | 해당 사본의 차이와 해시 또는 파일 본문 |
| `check RUN check python GROUP ATTEMPT` | 지정한 후보의 별도 복사본에서 검사 |
| `choose RUN GROUP DIGEST` | 결과를 다시 확인하고 통과한 후보를 공통 사본에 복사 |
| `check RUN check python ATTEMPT` | 선택 후 공통 사본을 최종 검사. 선택 전에는 준비된 다음 후보를 검사 |

`all_succeeded`는 활성 후보 전원이 통과해야 합니다. `all_settled`는 모든 활성 후보의 성공 또는 실패가 확정되고 최소 성공 수를 충족해야 합니다. `first_succeeded`는 한 후보가 통과하면 유휴 상태에서 선택할 수 있습니다. 선택 전에는 다른 작업을 완료하거나 중지하세요. 검사는 Windows 사용자 권한으로 프로젝트 코드를 실행하므로 신뢰한 프로젝트에서만 시작하세요. 검사 도구는 이미 설치된 `python`, `pytest`, `cargo`, `node`, `vitest` 중 하나를 직접 지정합니다.

## 하위 워크플로우

캔버스에서 Ctrl을 누르고 노드를 선택한 뒤 **하위 워크플로우 → 선택 노드 저장 → 저장 후 접기**를 누릅니다. 바깥으로 이어지는 연결이 하나 이상 있어야 합니다. 접은 노드를 다른 노드와 함께 선택해 다른 이름으로 저장하면 최대 3단계로 묶을 수 있습니다. **버전 확인 → 캔버스에 추가**로 다시 사용합니다. 안쪽 버전은 고정되므로 이후 새 버전을 만들어도 기존 배선이 유지됩니다. 같은 이름을 포함하는 순환 참조와 4단계 저장은 거부됩니다.

CLI에서 `subflow inspect 이름 버전`은 중첩된 내부 연결을 펼쳐 보여 줍니다. `subflow show 이름 버전`은 저장된 버전 참조를 보존합니다. 다음은 CLI로 직접 정의할 때의 예시입니다.

아래 정의를 `planner.json`에 저장합니다. `subflow save plan planner.json`은 이름, 새 버전, SHA-256을 탭으로 구분해 반환합니다. `subflow list`, `subflow show plan 1`로 확인할 수 있습니다.

```json
{
  "nodes":[{"id":"draft","kind":"Agent","config":{"role":"plan","provider":"manual"}}],
  "edges":[],
  "inputs":{"request":["draft.request"]},
  "outputs":{"plan":["draft.plan"]}
}
```

`Subflow` 노드의 `config`에 `{"name":"plan","version":1,"digest":"<저장 시 반환된 64자 해시>"}`를 넣고 외부 포트를 연결합니다. 하위 정의를 직접 넣어도 됩니다. 최대 3단계이며 순환, 버전 변경, 연결되지 않은 포트를 거부합니다. 실행은 펼쳐진 노드와 확정된 버전을 보관하므로 새 버전을 저장해도 기존 실행에는 영향을 주지 않습니다. 이전 저장소의 `fragments`는 기존 버전 기록과 구성·연결·파일 범위·예산이 일치하는 경우에만 가져옵니다. `legacy/` 항목은 이전 그래프를 복구할 때 쓰는 참조입니다.

## English quick reference

After a service interruption, open the run list and review interrupted roles. Preparing a retry issues a fresh attempt ID and preserves the working copy. A terminal or paid request must be started explicitly. Edit forecasts one role at a time, then review the total. Confirm unresolved amounts using verified billing information. Project budgets have their own reconciliation step.

Use the PC project file tools to create up to 16 missing directory levels per transaction. Folder undo refuses unrelated contents. After a move or its reversal, use the receipt to review and rebind structured draft paths. Updating a saved draft creates a new version. Instructions and existing runs stay unchanged.

Replace the folder and file in the example, then run `DayDream.exe preview graph.json` and `DayDream.exe run graph.json`. These manual agents make no model requests. Get the latest node attempt from column nine of each node row in `status RUN`. Answer the question, complete both planners, edit and complete the selected writer, then inspect the check evidence and `diff RUN`. Only an explicit `apply RUN DIGEST` commits to the project.

Version 2 preserves runtime decisions across restarts. Fan-out creates independently runnable nodes. Merge waits for active inputs. Rewind replaces downstream attempts and invalidates approval. A failed external test can prepare a bounded repair without authorizing new processes or paid requests. Competing teams use distinct workspaces. Use `candidates`, `candidate`, `check` and `choose` as listed above. Selection requires a passing, unchanged candidate and a final check before review. A test copy is separate from the working draft. Test code still runs under your Windows account.

Named subflows are pinned to an exact version and digest. Imports reject missing or mutated fragments, incompatible permissions and recursive references. Unsupported graph settings must be reviewed before import. Keep exported graph files private because they can include project paths and answers.
