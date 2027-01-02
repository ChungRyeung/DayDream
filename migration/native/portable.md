# DayDream 1.19.0 · Windows x64 네이티브 전환판

프로젝트를 지정하지 않고 열면 **새 실행** 화면이 나옵니다. 왼쪽에서 최근 실행을 찾고, 가운데에서 작업 폴더와 파일, 지시를 입력하세요. 오른쪽 역할 카드에서 모델을 바꿀 수 있습니다. **캔버스**를 선택하면 같은 초안의 노드와 연결을 편집합니다. **실행 검토**에서 요청·파일·권한을 확인한 뒤 실행하세요. **Ctrl+K**로 화면을 검색할 수 있습니다.

Start without a project to open **New run**. Find previous runs on the left, enter the folder, files and instructions in the center, and use the role cards on the right to choose models. **Canvas** opens the same draft for wiring. Review the request, files and permissions before starting. Press **Ctrl+K** to search for a screen.

## 웹판에서 이어서 작업하기

- **Ctrl+K**에서 한국어와 영어를 섞어서 검색합니다. **Alt+1** 작업 공간, **Alt+2** 캔버스, **Alt+3** 라이브 스튜디오, **Alt+4** 사용량, **Alt+5** 집중 화면, **Alt+6** 분석 순서입니다. 직접 입력 중에는 입력란이 키를 받습니다.
- **프로젝트 권한**에서 폴더의 읽기·쓰기·외부 전송과 검사 환경을 확인하세요. **실행 준비 → 역할별 실행 방식**에서 역할마다 연결과 제한을 검토합니다. 유료 API에는 별도의 설정과 호출 승인이 필요합니다. 로컬 역할에 연결한 자료의 외부 전송은 제한됩니다.
- **스웜 설계**에서 하위 팀을 구성하고 편집 범위를 검토합니다. **선택 비교**에서 여러 노드의 차이를 확인하세요. **참여 CLI**는 실행과 역할에 연결됩니다. 별도 **독립 CLI**에서 작업한 결과는 전달하기 전 검토하고 대상 터미널에서 직접 제출합니다.
- **여기까지 실행**은 선택한 출력의 선행 단계만 진행합니다. **비교용 새 실행**은 기존 검토를 보존합니다. **변경 검토**에서 목표 검사 결과, 줄 의견과 승인 기한을 확인합니다. 적용 승인은 15분 동안 유효합니다. 반려는 10초 안에 철회할 수 있습니다.
- **요청 기록**에서 응답이 끊긴 작업의 상태를 확인하세요. 미확인 요청을 반복해서 보내지 마세요. **화면 배치**로 분할과 패널 폭을 최대 9개 저장합니다.
- 터미널의 `tui`에서 Tab과 방향키로 실행·역할을 고르고 A로 답변, C로 검사, T로 검사 근거를 엽니다. Enter로 검토하고 Y로 승인하며 Esc로 돌아갑니다. 명령행에서는 `watch RUN`, `context RUN`, `request KEY`를 사용합니다.

### Provider access

Use your own unchanged, separately installed official CLI and authenticate directly with its provider. Confirm any terms required to run Claude Code in your environment, including [Anthropic’s product integration conditions](https://code.claude.com/docs/en/legal-and-compliance). If you do not have that authorization, select manual handoff and work in the official client. DayDream does not supply credentials, resell subscriptions or automatically use a paid API as a fallback. Use local models for unattended runs.

## 1.7부터 1.11까지 달라진 조작

- **⋯**에서 언어·테마·버전을 선택합니다. 설정은 PC의 현재 프로필에 보관합니다. 영어 메뉴를 선택해도 사용자 입력, 터미널, 승인 대상과 일부 안내는 원문을 유지합니다. GitHub 버전 확인은 PC에서 동의할 때만 실행하며 로컬 전용 작업에서는 꺼집니다.
- **실행 검토 → 실행 시작** 후 **캔버스**로 돌아오면 해당 역할이 선택됩니다. 참여 노드를 Ctrl+더블클릭하거나 오른쪽 아래 **CLI**를 누르세요. 현재 창에서 만든 실행과 동일한 초안에서 동작합니다. 다른 초안에서는 기록을 골라야 합니다. 카드 배치 변경은 허용됩니다.
- 라이브 화면 아래에서 격자·행·열 배치, 선택 역할 고정, 글꼴과 분리 창을 조절합니다. **F9** 팀 구조에서 하위 역할을 접고 공급자·상태·개입 대상별로 살펴봅니다. 실제 입력은 **직접 입력**에서 보냅니다.
- **실행 목록 → 중단 지점 복구**에서 재시도할 작업을 검토합니다. **비용 내역 → 실행별 정산**으로 미확정 금액을 정산합니다. **원본 파일 작업**에서 승인 후 폴더 생성, 이동 후 **초안 경로 연결**을 선택할 수 있습니다.
- **휴대폰 연결**에서 기기마다 공유 범위를 지정합니다. 기기 8대까지, 각 기기에 실행과 봇을 각각 16개까지 공유할 수 있습니다. 이전한 예약은 **자동화 → 예약 재개 → 확인 후 재개**로 재검토합니다.

- **타임라인 · 간트**에서 호출 기록을 250건씩 탐색합니다. 새로 측정한 호출은 Ctrl+클릭으로 종료 직전 노드 상태와 회차를 확인합니다. 더블클릭으로 해당 실행의 현재 상태와 참여 노드를 열 수 있습니다. 이전 통계만 있는 기록은 제외됩니다. **분석 · 배정 → 역할 배정 → 모델 비교 및 배정**에서 초안의 에이전트를 선택해 최근 작업 기록과 모델을 비교합니다. 실행 중인 역할에는 영향을 주지 않습니다.
- **사용량**에서 진행률, 타임라인, 토큰 매트릭스, 35일 히트맵, 텔레메트리, 분석 · 배정, PC 자원 탭을 누릅니다. 셀이나 점을 클릭하면 상세값이 고정됩니다. 다시 클릭하거나 Esc로 해제합니다. 주요 통계 그래프는 화면을 연 동안 5초마다, PC 자원은 2초마다 갱신합니다. 상세 내역과 기간 필터는 직접 갱신합니다. **한도 조회 → 지금 조회**는 PC에서 직접 확인해야 합니다. 조회 전이거나 이전 구간인 값은 대시로 표시합니다.
- 편집기에서 포트와 연결선을 가리키면 경로가 강조됩니다. 미니맵을 끌어서 이동합니다. 작은 창에서는 노드 목록의 좌우 버튼으로 페이지를 바꿉니다. **집중 화면**에서도 편집 도구를 사용할 수 있습니다.
- 실제 실행을 열고 그래프 위에서 휠로 확대하고 빈 공간을 드래그합니다. 더블 클릭으로 맞춤 배율로 돌아옵니다. 선택한 노드의 연결 이름과 실제 CLI를 함께 확인합니다. 터미널 영역의 휠은 계속 터미널 기록을 이동합니다.
- **한도 및 고급 구성 → 역할별 비용 계획**에서 실행별 단가와 한도를 편집합니다. 이 계획을 적용하면 사용량을 확인할 수 없는 대화형 CLI는 제한됩니다. 직접 입력이 필요한 워크플로우는 이 계획을 끈 별도 초안으로 실행하세요.
- **작업 폴더 → 원본 파일 작업**의 대소문자 변경과 바이너리 작업은 PC 승인 및 Undo를 지원합니다. [대상 및 용량 조건](../../native/host/WORKFLOW.md)과 [로컬 HTTP 제어 조건](../../native/host/REMOTE.md)을 먼저 읽어 주세요.

## 캔버스와 라이브 스튜디오

- 상단 **새 흐름**에서 시작 템플릿을 선택합니다. **열기**는 작업 폴더, **보관함**은 저장한 초안과 가져오기, **라이브 스튜디오**는 실행 목록으로 연결됩니다. **실행 검토**에서 실행 계획을 읽은 뒤 시작합니다.
- **노드 설정 · 배선 · 실행 계획**을 사용합니다. 입력 포트에서도 선을 끌 수 있습니다. 연결선을 누르면 해당 경로의 편집 창이 열립니다. 빈 곳에서 Shift를 누르고 여러 노드를 둘러싼 뒤 Ctrl+D로 내부 연결과 함께 복제합니다. Shift+휠로 좌우 이동, F로 화면 맞춤, **집중 화면**으로 패널을 접고 **패널 열기**로 복원합니다.
- 참여 터미널과 대기 카드를 한 격자에 표시합니다. 창이 좁거나 역할이 너무 많으면 터미널을 우선하고 F9로 전체 역할을 봅니다. **선택 확대**로 한 역할을 넓게 봅니다. 역할 전환만으로 CLI가 실행되거나 자료가 전송되지는 않습니다.
- **스킬 관리 → 설치된 자료 찾기**에서 Codex·Claude 플러그인 캐시, Gemini 확장, 프로젝트와 개인 폴더의 `.daydream/plugins/이름/`을 살펴봅니다. `skills/이름/SKILL.md`는 스킬로, `agents/*.md`와 `commands/*.md`는 참조 문서로 등록합니다. 검토한 자료를 로컬 전용 노드에 연결하세요. 원본이 바뀌면 재등록합니다.
- `hooks/` 안의 스크립트는 별도로 검토해 등록하고 **개입 · 관리 → 세션 · Git · 훅**에서 실행할 때 다시 승인합니다. 신뢰하는 스크립트만 사용하세요. 훅 설정 JSON은 열람 전용입니다. 검색만으로 플러그인을 로드하거나 명령을 실행하지 않습니다.
- **검사 → 회귀 증명**에서 검사기를 고르고 파일별 사례를 입력합니다. 기존 테스트를 포함해 파일 8개, 사례 32개까지 한 종류의 검사기로 증명할 수 있습니다. 지원하는 검증문 형식은 [워크플로우 안내](../../native/host/WORKFLOW.md)를 참고하세요.
- 직접 API 역할의 **프로젝트 예산**에서 모델 단가와 누적 한도를 설정할 수 있습니다. 계산한 비용을 호출 전에 예약합니다. 사용량이 누락되면 직접 정산할 때까지 다음 호출을 보류합니다. 적용 전 지출, 외부 앱, CLI 구독 및 로컬 추론은 합산하지 않습니다. 제공사의 실제 청구액과 다를 수 있습니다.
- **파일 선택 → 새 경로 반영**에서 빈 대상 경로를 지정합니다. **사본 편집 → 파일 이동 · 삭제 → 폴더 이동 검토**에서 작업 사본의 일괄 이동을 확인합니다. 대상 디렉터리가 없다면 원본 파일 작업에서 먼저 생성합니다. 일부 파일만 Undo할 때는 원래 경로와 새 경로를 함께 선택합니다.

## 시작하기

ZIP 전체를 새 폴더에 풀고 **DayDream.exe**를 실행하세요. 실행 파일 5개를 함께 보관하세요. Windows 11 x64와 로컬 NTFS 폴더를 권장합니다. 앱은 Windows API와 Rust로 실행합니다. Node.js, Electron, WebView, Python, Rust 개발 도구를 설치할 필요가 없습니다. 선택한 외부 AI와 테스트 도구는 직접 준비한 환경을 사용합니다.

1. 이전 버전의 서비스를 종료합니다. 같은 프로필을 동시에 열 수 없습니다. 새 프로필은 자동 초기화됩니다. 기존 전환이 끝나지 않은 경우 `DayDream.exe workbench`에서 이전 안내를 확인하세요.
2. 작업 폴더를 열고 캔버스의 입력, 작업 파일, 역할, 모델과 연결을 검토합니다. 새 프로젝트에서 테스트하려면 작업 폴더 아래에 작은 텍스트 파일을 하나 준비하세요. **파일 선택**으로 파일을 지정하고 **실행 시작**을 누릅니다.
3. **실행 · 참여 CLI**에서 노드를 선택합니다. 계획이나 코드의 결과를 직접 전달하거나 선택한 모델을 실행합니다. 참여자 창과 그래프가 같은 실행과 시도를 표시합니다. **개입 · 관리**에서 질문, 재시도, 파일 편집, 자료 관리 등을 사용할 수 있습니다.
4. 체크 단계에서는 작업 사본을 직접 검토해 결과를 적거나 **검사 실행**으로 외부 도구를 선택합니다. 테스트를 실행하지 않았다면 결과에 그 사실을 기록하세요. 자동 실행은 체크 또는 승인 앞에서 멈춥니다.
5. 검토자 결과와 전체 변경을 확인하고 승인합니다. 승인 후 **Undo**를 누르면 보관한 원래 바이트로 복구합니다. 원본이나 저장소 상태가 바뀌면 진행을 멈춥니다. 실행 중 서비스가 중단되면 재시작한 뒤 **실행 목록**을 열어 복구 상태를 확인하세요.

## 실제로 실행되는 도구

- Codex, Claude Code, Ollama의 대화형 세션은 사용자가 선택한 노드에 연결됩니다. 설치 및 실행 조건이 맞을 때만 ConPTY를 엽니다. 빈 전용 디렉터리에서 직접 입력하세요. 클라우드 CLI의 자동 프롬프트 전송과 셸 자동 조작은 제공하지 않습니다. 제안 JSON을 검토해 작업 사본에 넣거나 편집 화면을 사용합니다.
- 로컬 Ollama 및 LM Studio는 PC의 검증된 로컬 서비스와 설치된 모델을 사용합니다. 로컬 전용 그래프에서 **자동 · 재실행**을 선택하면 준비된 로컬 역할들을 순서대로 실행하고, 구조가 맞는 코드·테스트 제안을 작업 사본에 반영합니다. 자동으로 원본을 변경하거나 스크립트를 실행하지 않습니다. 파일과 입력을 합친 로컬 추론 요청은 최대 16 KiB입니다.
- Gemini CLI, Antigravity와 수동 역할은 작업 내용을 확인하고 외부 결과를 직접 가져오는 경로입니다. 외부 CLI 자체가 Node.js를 요구할 수 있습니다. 별도 API는 아래의 PC 승인 경로를 사용합니다.
- `python`, `pytest`, `cargo`, `node`, `vitest` 체크는 각각 설치된 검사기를 명시적으로 선택했을 때만 사용합니다. 임시 사본에서 현재 Windows 사용자 권한으로 실행합니다. **작업 사본은 보안 샌드박스가 아닙니다.** 신뢰하는 코드에만 사용하세요.
- 변경 범위는 최대 48개 선택 파일, 파일당 128 KiB, 합계 2 MiB입니다. 보호된 파일, 링크, 프로젝트 바깥 경로는 제외합니다. 트랜잭션을 사용할 수 없으면 쓰기를 거부합니다. 수동 확인, 자동 검사 및 적용 후 별도 재검사를 구분하세요. 적용 노드에서 사후 검사를 켜고 PC에서 외부 검사를 마친 경우에만 승인·적용 후 새 사본에서 같은 검사기를 다시 실행합니다. 결과가 나올 때까지 Undo가 잠깁니다. 사후 검사 실패 시 원본을 자동 복구하지 않습니다.

## 명령과 상태

PowerShell에서 압축을 푼 폴더로 이동합니다.

```powershell
.\DayDream.exe doctor
.\DayDream.exe help
.\DayDream.exe workbench
.\DayDream.exe preview .\workflow.json
.\DayDream.exe run .\workflow.json
.\DayDream.exe list
.\DayDream.exe tui
.\DayDream.exe down
```

`preview`로 선택된 실행 그래프를 확인합니다. `status RUN`은 상태, 검토 키, 메시지, 로컬 전용 여부와 노드별 행을 반환합니다. 노드 ID는 1열, 시도 ID는 9열입니다. `task RUN NODE ATTEMPT`로 입력을 검토하고 `launch` 또는 `generate`를 실행한 뒤 갱신된 시도를 사용하세요. `terminal`, `input`, `resize`, `stop`, `complete`, `retry`는 그 시도에만 작동합니다. `rewind`는 선택 노드와 후속 단계를 무효화하고 작업 사본을 유지합니다. `diff RUN`의 첫 줄은 검토 키입니다. 전체 변경을 확인한 뒤 `apply RUN DIGEST`로 적용합니다. 복구가 필요한 실행은 `recover RUN`, 적용된 실행은 `undo RUN`을 사용합니다.

### 자료와 자동화

- `resource inspect PATH`에서 내용을 확인한 뒤 `resource add skill NAME PATH SHA256`으로 등록합니다. `context`와 `hook`도 등록 가능합니다. 로컬 전용 Agent의 `skills`, `contexts`, `hooks` 배열에 승인한 이름을 넣습니다. 설정 JSON은 열람 전용입니다. 스크립트는 PC에서 검토한 뒤 한 번씩 실행할 수 있습니다. 내용이 바뀌면 재검토가 필요합니다.
- `bot create NAME FILE`로 템플릿을 저장합니다. `bot memory NAME -`는 표준 입력으로 기억을 받습니다. `bot every NAME 60`, `bot cron NAME "0 9 * * 1-5" Asia/Seoul`, `bot event NAME EVENT_ID`로 일정이나 PC 이벤트를 지정합니다. 한 봇에서 이전 실행이 진행 중이면 중복 시작하지 않습니다. 기본값은 실행 준비입니다. `bot mode NAME local`은 로컬 전용 봇의 모델 실행을 허용합니다. `bot mode NAME manual`로 해제하고 `bot pause NAME`으로 예약을 멈춥니다. 서비스가 실행되는 동안만 일정이 동작합니다.
- `mobile enable https://HOST`는 루프백 8766 포트를 엽니다. 사용자가 관리하는 HTTPS 프록시가 원래 Host와 X-Forwarded-Proto https를 전달해야 합니다. PC 제어 포트를 프록시에 연결하지 마세요. `mobile pair`로 휴대폰을 연결하고 2분 안에 PC에서 6자리 숫자를 확인합니다. `mobile share RUN view`로 개별 실행 하나만 공유하며 권한은 answer, review, approve, undo, control, full 중에서 따로 선택할 수 있습니다. 로컬 전용 그래프, 개인 봇, 직접 API 실행의 원문은 공유할 수 없습니다. 봇 관리는 별도로 허용합니다. 공유 해제는 `mobile unshare`, 완전 중지는 `mobile disable`입니다.
- 유료 API는 서비스 시작 전에 `AC_DIRECT_API=1`과 `DAYDREAM_CANVAS_API=1`, 공급자별 전용 환경 변수 `AC_OPENAI_API_KEY`와 `AC_OPENAI_API_MODELS` 등을 설정한 경우만 지원합니다. 공급자 접두사는 OPENAI, ANTHROPIC, XAI, GEMINI입니다. Gemini는 직업적 사용 자격과 `DAYDREAM_GEMINI_PROFESSIONAL=1`이 필요합니다. 개인 로그인 토큰을 넣지 마세요. `quote`로 전송할 정확한 요청을 확인하고 2분 내에 한 번만 승인합니다. 전송 뒤 취소해도 비용이 발생할 수 있습니다.

## 고급 캔버스

**새 캔버스**에는 기본 구성 10개와 웹판에서 옮긴 15개가 있습니다. 기존 예제의 폴더와 파일은 자동 선택되지 않습니다. 오른쪽 위의 해 모양으로 편집 배경을 전환합니다. 실제 터미널의 출력 색은 유지됩니다.

처음에는 **새 캔버스 → 질문 → 조건 분기 → 구현 경로 선택** 템플릿을 권장합니다. 노드를 두 번 눌러 질문과 조건, 역할을 바꾸고 출력 포트를 입력 포트에 연결합니다. **포트 연결**에서 선의 시작과 끝을 이름으로 지정할 수 있습니다. **실행 준비 → 실행 시작 → 분기 응답**으로 한쪽 경로를 진행합니다. [화면별 사용법과 예제](../../native/host/WORKFLOW.md)에 병렬 실행, 검사와 재시도, 후보 비교, 하위 흐름 구성 방법이 있습니다.

- **고급 구성 → 공유 설정 버전**에서 공통 설정을 저장합니다. 폴더 또는 레시피에 버전을 지정한 뒤 적용 대상을 미리 봅니다. 모델 덮어쓰기는 별도로 선택합니다.
- **노드 편집 → 반영 · 모델 비교**는 같은 폴더와 역할의 최근 35일 기록을 사용합니다. 로컬 모델 목록은 연결된 서버에서, 선택형 API 모델은 사용자가 설정한 허용 목록에서 읽습니다. CLI의 모델 ID는 직접 지정할 수 있습니다. 단가를 입력하면 측정된 토큰으로 해당 역할의 반복 비용을 추산합니다. 이 계산은 결제나 지출 차단 기능을 수행하지 않습니다.
- **프로젝트**에서 폴더, 저장한 버전, 열어 둔 실행과 역할을 고정할 수 있습니다. 프로젝트를 다시 열어도 CLI 입력이나 원본 적용은 자동 실행되지 않습니다.
- **팀 협업**에서 배정, 결과 인계와 이력을 확인합니다. 로컬 자문은 Ollama와 LM Studio 사이에서 최대 여섯 단계까지 지원합니다. 참여 CLI 전달은 사용자가 PC에서 대상과 내용을 검토한 뒤에만 가능합니다. Claude 대화 재개는 지원되는 설치본에서 명시적으로 기록한 동일 계정과 실행, 역할 및 작업에만 허용됩니다. 표시는 최대 두 시간 동안 유지되며 서비스 종료 시 사라집니다.
- **변경 검토 → 파일별 검토**로 적용할 변경을 선택합니다. 선택하지 않은 작업은 이전 체크포인트에 남습니다. 선택 또는 수정 요청 뒤에는 검사와 승인을 다시 진행합니다. **누적 리뷰**의 의견과 승인 동작은 별개입니다. 적용 후 원본이 달라졌다면 Undo를 중지합니다.
- **백업 · 검사**에서 원본 사본을 새 폴더로 내보낼 수 있습니다. 백업 보관 관리에서는 용량과 기한을 확인하고 보호를 고정합니다. 보관 기간이 지나도 자동 삭제하지 않습니다. 만료 확정은 Undo와 복구에 필요하지 않은 선택 체크포인트에 한정됩니다.

## 버전과 워크플로우

- **실행 목록 → 버전 · 이전 실행**에서 저장 버전을 열거나 JSON을 입력하고 실행 계획을 확인합니다. **분기 예제**를 열면 두 계획 노드가 병렬로 준비되고, 사용자의 답변에 따라 한 경로가 실행됩니다. 예제의 작업 폴더와 파일명을 먼저 바꾸세요. **하위 워크플로우**에서 이름과 정의 파일을 등록하면 버전과 해시가 표시됩니다.
- 캔버스의 **노드 편집**에서 에이전트별 최대 실행 횟수와 종료 조건, 요청의 전체 호출 한도, 검사의 도구 필수 여부, 적용 후 재검사를 설정합니다. 고급 분기와 병합, 복구 경로와 후보 경쟁은 새 캔버스에서 직접 편집합니다. 고급 구성의 가져오기는 기존 JSON 파일을 캔버스 사본으로 엽니다. 문서 [WORKFLOW.md](../../native/host/WORKFLOW.md)에 전체 예제가 있습니다.
- 경쟁 모드에서는 각 후보가 다른 파일 사본을 사용합니다. 검사 노드에서 **후보별 변경**을 열고 검사와 비교를 마친 뒤 한 후보를 선택합니다. 선택한 사본도 최종 검사를 거쳐야 합니다. 승인 전에는 원본에 반영되지 않습니다.
- 실행 중인 노드에서 **개입 · 관리 → 세션 · Git · 훅 → 실행 이력**을 열면 순번, 시각, 노드, 상태, 시도, 반복 횟수와 이벤트를 확인할 수 있습니다. **실행 그래프 → 복사 편집**으로 기존 구성을 수정해 새 실행을 만듭니다.

## 세션과 작업 파일

**개입 · 관리 → 세션 · Git · 훅**에서 작업을 이어갑니다.

| 메뉴 | 사용 방법 |
|---|---|
| 작업 이어가기 | 다음 지시를 입력하고 이전 요약과 기억을 검토합니다. 현재 원본에서 시작하거나 작업 사본을 분기합니다. 저장 지점을 선택하면 지정된 파일만 새 사본으로 복원합니다. |
| 기억 · 제외 | 기억을 1~8,760시간 고정하거나 ID로 해제합니다. 파일 경로, 자료 이름, 에이전트 ID 또는 `history`로 다음 실행의 문맥을 제한합니다. |
| 지시 대기열 | 적용 가능하고 직접 결제하지 않는 일반 실행에 최대 12개를 저장합니다. 적용과 설정된 사후 검사가 성공하면 다음 사본 하나를 준비합니다. 문맥 설정이 바뀌면 대기 항목을 검토해 다시 등록하세요. |
| Git 비교 | 프로젝트 루트에서 로컬 브랜치와 작업 트리의 HEAD 커밋을 비교합니다. 코드·테스트 노드에서 선택한 파일을 초안에 가져옵니다. 다른 작업 트리의 미커밋 파일, 브랜치, 인덱스는 변경하지 않습니다. |
| 노드 훅 | 로컬 전용 실행에 연결한 스크립트의 원문을 확인하고 120초 안에 한 번 승인합니다. 노드 시도, 작업 사본, 스크립트가 달라지면 승인이 만료됩니다. 설정 JSON이나 봇 훅은 실행하지 않습니다. |
| 사후 검사 | 실행 중지를 요청하거나 결과를 새로고침합니다. 적용 후 PC에서 수동으로 검사를 다시 실행할 수도 있습니다. 검사 실패 시 변경 내역을 확인하고 필요하면 Undo를 사용하세요. |

검사기와 훅은 별도 폴더에서 **현재 Windows 계정 권한**으로 실행됩니다. 파일 시스템과 네트워크 접근을 차단하지 않습니다. 신뢰하는 프로젝트와 코드에만 사용하세요. 검사기가 선택 파일을 바꾼 경우 성공으로 인정하지 않습니다. 훅이 임시 폴더에 만든 파일은 프로젝트로 복사하지 않습니다.

## 사용량, 봇과 휴대폰

**실행 목록 → 사용량**에서 기간, 제공자, 모델, 역할과 프로젝트를 선택합니다. 시간대별 추이, 35일 히트맵, 매트릭스, 호출 기록과 텔레메트리를 제공합니다. 직접 조작한 터미널의 개별 토큰은 추정하지 않습니다. 비용과 캐시는 제공된 수치만 표시합니다. **지금 조회**는 선택한 Codex·Claude Code의 공식 CLI 조회 또는 Ollama의 로컬 모델 조회를 시작합니다. 잠시 후 새로고침하세요. 조회 결과는 서비스 종료 시 사라집니다. 한도 조회를 위해 로그인 정보나 키를 입력하지 마세요.

원격 실행과 봇 관리 권한은 개별 부여합니다. 푸시 알림은 기기에서 명시적으로 설정합니다. 웹훅 등록 방법, 권한별 동작과 이전 봇 가져오기는 [REMOTE.md](../../native/host/REMOTE.md)를 참조하세요.

## 이전 버전에서 전환

이전 서비스를 종료한 뒤 새 폴더의 실행기를 엽니다. v1.2, v1.3, v1.4의 정상적인 실행과 작업 사본은 같은 프로필에서 열 수 있습니다. 기존 SQLite 이력은 읽기 전용입니다. **버전 · 이전 실행 → 이전 실행**에서 지원하는 과거 그래프와 작업을 불러올 때 새 실행을 만듭니다. 이전 승인, 비밀 키, 프로세스, 기기 권한은 승계하지 않습니다. 기존 자동화는 검토 후 수동으로 활성화합니다. 이전 방식의 유료 정책, 일부 자료·도구 범위, 지원되지 않는 버전 참조는 가져오기가 제한됩니다.

새 실행 기록과 백업은 프로필의 `.native-v1`에 저장됩니다. 보관한 사본이나 백업을 외부에 공유하지 마세요. 예전 HTTP 주소나 모든 웹 플러그인과의 호환을 보장하지 않습니다. 이전 배포본을 별도로 보존하고 새 기능을 사용한 프로필을 구버전으로 덮어쓰지 마세요.

## English

Open the entire extracted Windows x64 folder and start **DayDream.exe**. Pick a folder and choose source and test files. Review and start a run. Use Canvas to return to the same role, then Ctrl+double-click an agent or press CLI to open its participating terminal. A changed workflow requires selecting a run again. F9 shows the collapsible team view. Use the footer to switch grids, pin a role or adjust type size. The overflow menu stores your theme and language and offers a consent-based release check.

Inspect interrupted work in Runs. Reconcile unresolved costs before a retry. Folder creation, relinking moved paths and file changes require review. Each of eight devices can have separate grants for up to 16 runs and 16 bots. Inspect imported schedules before explicitly reactivating them.

In **스킬 관리 → 설치된 자료 찾기**, review local skills, Markdown references and hook scripts from Codex and Claude plugin caches, Gemini extensions and `.daydream/plugins/<name>/` in your home or project. Markdown commands supply text only. JSON hook settings are for inspection. Scripts need a separate PC approval for each execution. The [PC control guide](../../native/host/REMOTE.md) lists the opt-in HTTP operations.

Switch between seven usage tabs. Click a cell or a plan reading to pin the details. Account probes require confirmation. Scroll on the live graph to zoom, drag its background to pan, and double-click to fit. The editor minimap supports dragging. Optional run-level cost plans limit metered work and exclude unmetered interactive CLIs. See WORKFLOW.md for approved original file operations and REMOTE.md for authenticated PC-only controls.

Drag a connection from either endpoint. Click the wire to edit it. Shift-drag selects a group and Ctrl+D copies its internal wiring. The live grid keeps waiting roles beside bound terminals when space allows. Direct API roles support optional, persistent project budgets based on user-defined rates. Review installed skill documents before binding them to local agents. Multiple regression cases can use Node, Python unittest, pytest or a separately configured Vitest. See WORKFLOW.md for runner and file restrictions.

Extract the entire ZIP into a new directory and start **DayDream.exe** on Windows x64. Stop any older service first. The desktop, local HTTP service, workflow coordinator, transactions and ConPTY transport run without Node.js. External agents, test tools and the optional HTTPS proxy are managed separately.

Start from a template, double-click nodes and connect the ports directly on the canvas. No JSON is needed for branching, bounded repeats, parallel roles, retry policies or capturing a versioned subflow. Compare models by project and role, then inspect the plan before starting. Select a team member to open the corresponding live role. Local consultation is bounded. A human must review and send any interactive CLI handoff. File selection and corrections require a fresh review. Inspect the original backup before a full or per-file Undo.

Select your project and files, configure the nodes and start a workflow. Use the run list to import a graph, try the branching example or open a saved version. [WORKFLOW.md](../../native/host/WORKFLOW.md) covers conditions, bounded loops, versioned subflows and isolated candidates. Inspect each candidate, run the final check, review the diff, approve it and use Undo if needed. Tools and hooks run with your Windows account privileges. Only approve trusted code.

The run inspector links session memory, checkpoints, Git comparisons, one-time script approvals and post-apply reports. Use Ctrl+click to see a newly recorded call’s historical state. Double-click a native call in the Gantt timeline to open its run and select the corresponding node when its provider and role match uniquely. Historical counters without an associated run are read-only. The usage dashboard shows recorded counters, with explicit CLI probes for supported plan limits. Interactive terminals may not report token totals. [REMOTE.md](../../native/host/REMOTE.md) covers signing, pairing, Web Push and scoped bot access. Migrated automations start paused. Legacy history stays read-only and supported tasks start as fresh runs. Previous approvals, tokens and running processes do not transfer. Keep older packages for unsupported plugins and legacy HTTP routes. Use `DayDream.exe help` and `DayDream.exe doctor` for commands and package verification.
