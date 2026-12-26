// Translate UI chrome in place. Never serialize the DOM, replace an input, or send
// text to a service. Only exact, known labels and explicit patterns are translated.
import { errorText } from './ui.js'
const dictionary = new Map(
  `
작업 메뉴|Navigation
호출 구분|Call type
전체 호출|All calls
재시도에 사용한 호출|Calls during retries
회차 내 추가 호출|Follow-up calls within an attempt
목적 미기록|Unclassified
기존 설정|Previous settings
재실행 설정|Retry settings
로컬 도구 설정|Local tool settings
추가 호출과 중간 검사 설정은 유지됩니다. 이 설정을 바꾸거나 다른 종류의 모델로 전환하려면 새 실행을 만드세요.|The retry keeps the additional call limit and intermediate checks. Start a new run to change these settings or switch model types.
선택 회차 전송|Calls in selected attempt
실행 전체 전송|Calls across all attempts
호출 내역|Call history
실행 회차|Execution attempt
회차 기록을 다시 선택하세요.|Select the saved attempt again.
이전 회차 · 읽기 전용|Previous attempt · Read only
현재 회차로 복귀|Return to current attempt
현재 회차의 CLI로 복귀|Return to current CLI
현재 회차|Current attempt
현재 회차와 비교|Compare with current attempt
상세와 현재 회차 비교|Show details and compare attempts
현재 회차의 변경 · 읽기 전용|Current changes · Read only
— 표시는 미보관 또는 미보고 항목입니다.|A dash indicates an unavailable or unreported field.
실행 당시의 경로입니다. 정리된 사본은 남아 있지 않을 수 있습니다.|Recorded paths may point to workspaces that have been cleaned up.
연결된 전달 내역|Transfers for this attempt
이 회차의 호출 순서와 결과|Calls and results for this attempt
당시 훅 정의와 지문|Recorded hook definitions and fingerprints
개별 설정 열기|Open individual settings
묶음 복제|Duplicate group
모델에 전달|Sent to model
설정 출처|Settings sources
로컬 호출 한도|Local call limit
상세 검사 결과|Detailed check results
추가 지시|Additional instructions
초안과 연결 설정 기준입니다. 실행 검토에서 실제 전송 범위와 권한을 확인하세요.|Based on this draft and its linked settings. Review actual transfers and permissions before launching.
회차 기록 미보관|No retained attempt information
실행 당시의 지문|Recorded fingerprint
준비 중단 후 새 초안|Stop preparation and create a draft
중단한 후보에서 새 초안 열기|Open a draft from the stopped candidate
직접 선택한 후보|Manually selected candidate
선택한 후보의 검사와 검토만 다시 열었습니다. 담당자 재배정은 새 초안에서 지시를 수정한 뒤 진행하세요.|Only the selected candidate's checks and review were reopened. Reassign agents by editing instructions in a new draft.
현재 실행의 권한, 편집 상태 또는 파일·예산 설정 때문에 자동으로 초안을 열 수 없습니다.|The current permissions, editing state, file operations or budget prevent opening an automatic draft.
준비를 중단하고 다시 계획할까요?|Stop preparation and replan?
현재 검사와 승인 요청을 닫고 종료를 확인한 뒤 편집 가능한 새 캔버스를 엽니다. 기존 원본과 실행 기록은 유지됩니다.|The current check and approval request will close. Once stopping is confirmed, an editable canvas will open. The original files and run history are retained.
이전 승인과 실행 결과, 질문 답변을 가져오지 않습니다. 지시, 파일 범위, 예산과 검사 조건을 다시 확인하세요. 새 실행은 직접 승인해야 시작됩니다.|Previous approvals, results and answers are excluded. Review instructions, file scope, budget and checks again. Starting a new run requires explicit confirmation.
공통 지시의 수신자를 다시 선택합니다.|Choose recipients for the shared instructions again.
검사 중인 수정안을 바탕으로 지시 변경|Revise instructions using the current patch
지시 변경 검토|Review the new instruction
검사 중 지시 변경|Revise instructions during checks
재작업 범위|Rework scope
새 요구사항|New requirement
수신자와 재실행 범위 검토|Review recipients and rerun scope
검사 중단 후 재작업|Stop checks and start rework
이전 검사와 승인 만료|Earlier checks and approvals expired
이전 수정안|Previous patch
진행 중인 검사를 종료하고 기존 승인과 검사 결과를 만료합니다. 원본 파일은 그대로 두고 새 실행에서 다시 검토합니다.|Pending checks will stop and previous approvals and test results will expire. A new run will review the work without editing your original files.
다른 화면에서 처리했거나 요청이 바뀌었습니다. 창을 닫고 최신 실행을 확인하세요.|The request changed or was handled elsewhere. Close this dialog and reopen the latest run.
현재 상태를 조회할 수 없어 결정을 보류했습니다. 연결 뒤 다시 시도하세요.|Could not read the current state. Reconnect before submitting a decision.
필요한 묶음 함께 선택|Include required groups
범위 다시 조회|Refresh selection
필요한 파일을 확인하고 있습니다.|Reading required files…
한 묶음 이상 선택하세요.|Select one or more groups.
묶음 선택과 필수 파일을 다시 확인하세요.|Review the selected groups and required files again.
현재 조합으로 준비할 수 없습니다.|Cannot prepare this selection.
테스트 외에 코드 변경을 한 묶음 이상 선택하세요.|Include at least one code change alongside the tests.
묶음 목록이 바뀌었거나 중복됐습니다. 후보를 다시 여세요.|Groups changed or contain duplicates. Reopen the candidate.
담당자 열기|Open assigned role
질문 열기|Open question
업무 열기|Open task
질문 노드 열기|Open question node
답변 검토|Review answer
업무 상태가 바뀌었습니다. 현재 봇과 새 질문을 다시 확인하세요.|This task changed. Check the current bot and question again.
선택과 내부 배선 복제 · Ctrl+D|Duplicate selection and internal links · Ctrl+D
선택 추가|Add to selection
선택에 추가|Add to selection
선택에서 제외|Remove from selection
선택 복제 · Ctrl+D|Duplicate selection · Ctrl+D
선택 삭제 · Delete|Delete selection · Delete
입력과 출력 배선|Input and output links
선택과 내부 배선을 복제했습니다. 외부 연결과 새 역할의 비용 설정을 확인하세요.|Selection and internal wires copied. Review external links and prices for new roles.
고정된 하위 흐름은 하위 흐름 메뉴에서 복제하세요.|Duplicate pinned workflows from the subflow menu.
하위 흐름의 고정을 먼저 해제하세요.|Unpin the subflow first.
선택 출력 제한을 먼저 해제하세요.|Release the output restriction first.
Shift와 클릭 또는 배경 드래그로 여러 노드를 선택하세요. 선택한 노드를 함께 이동하거나 내부 배선까지 복제할 수 있습니다.|Hold Shift and click nodes or drag over the background. Move the selection together or copy it with its internal wires.
노드에서 우클릭 또는 Shift+F10으로 설정·배선·참여 CLI를 엽니다. Home·End로 처음과 마지막 노드에 이동하세요. 편집 중 Shift+Space로 선택을 바꾸거나 Shift를 누르고 배경을 드래그해 여러 노드를 선택할 수 있습니다. Ctrl+A로 모두 선택합니다. 묶음 복제는 선택 내부의 배선만 복사합니다.|Right-click or press Shift+F10 on a node for settings, links or its CLI. Home and End focus the first and last nodes. In a draft, Shift+Space toggles a node, Shift+drag selects a region, and Ctrl+A selects all. Group copies keep internal wires only.
노드와 CLI 사이 이동|Move between nodes and CLI panes
팀 실행 중 대괄호 키로 이전·다음 역할을 선택하고 F6으로 노드와 참여 CLI 사이를 이동하세요.|Use [ and ] to move between roles during a team run. F6 switches between the node and its live CLI card.
터미널에 입력하는 동안에는 단축키를 가로채지 않습니다. CLI 카드에 초점을 두고 사용하세요.|These shortcuts work on the CLI card. Inside the terminal, keystrokes go to the CLI.
출력 연결 복구 중 · 입력 대기|Reconnecting output · Input paused
출력 일부가 누락됐습니다. 응답 전체를 직접 선택하거나 붙여 넣으세요.|Some output was lost. Select or paste the complete response manually.
출력 버퍼를 초과해 최근 화면부터 표시합니다.|Output buffer exceeded. Showing the most recent screen.
참여 CLI 일괄 선택|Select live CLI roles
모두 참여|Select all eligible roles
직접 참여 해제|Clear live CLI selections
연결 입력|Linked inputs
참여 CLI 선택을 해제한 뒤 휴대폰 공유를 선택하세요.|Clear your live CLI selections before sharing with a phone.
선택한 역할은 라이브 스튜디오에서 직접 조작하는 공식 CLI로 실행합니다. 나머지 역할은 기존 방식으로 자동 실행합니다.|Control the selected roles in their official CLIs in Live Studio. Other roles follow the automatic workflow.
작업 영역으로 이동|Skip to content
실행 목록 너비|Run list width
상세 패널 너비|Inspector width
변경 패널 높이|Changes panel height
작업 패널 너비|Project panel width
CLI 입력|Focus CLI
갱신|Refresh
대체 모델 검토|Review model alternatives
이 역할을 사본에서 열기|Open this role in a copy
다른 역할에서 완료한 로컬 모델|Local model that completed another role
현재 실행을 유지합니다. 사본에서 연결 확인 후 모델 추천으로 성과와 사용량을 비교하세요.|The current run stays intact. Check connections in the copy, then compare outcomes and usage in model recommendations.
Git 버전 비교|Compare Git versions
비교할 커밋이 없습니다.|No commits to compare.
브랜치 또는 작업 트리 커밋|Branch or worktree commit
디스크 원본과 커밋을 비교합니다. 편집 중인 초안과 다른 작업 트리의 미커밋 변경은 제외합니다.|Compares the file on disk with a commit. Drafts and uncommitted worktree changes are excluded.
현재 파일과 비교|Compare with current file
편집 초안으로 가져오기|Import into edit draft
선택한 커밋에 이 파일이 없습니다.|File missing from the selected commit.
Git 기준이 바뀌었습니다. 버전 목록을 다시 여세요.|Git source changed. Reopen the version list.
128 KiB 이하의 파일만 비교할 수 있습니다.|Only files up to 128 KiB can be compared.
현재 설정 검토|Review current settings
현재 설정으로 이어가기|Resume with current settings
담당 변경|Reassign
담당 선택|Choose an owner
담당을 선택하세요.|Choose an owner.
대기 작업 삭제|Remove pending task
보류한 작업 다시 준비|Requeue held task
다음 작업 배정|Assign next task
응답 확인|Review response
대기·실행|Queued and running
실패·응답 필요|Failed or needs a reply
작업 추가|Add task
답변 보기|View answer
연결된 실행|Linked run
역할별 파일 범위 · 기본|Role file scope · Default
역할별 파일 범위 · 직접 지정|Role file scope · Custom
추론 강도|Reasoning effort
최대 출력|Output limit
필수|Required
통과 필수|Must pass
입력 후보는 예시입니다. 연결 확인으로 모델 목록을 불러오세요.|Suggestions are examples. Check connections to load available models.
연결 확인 후 지원 모델을 선택하면 추론 강도를 지정할 수 있습니다.|Check connections to choose reasoning effort for supported models.
폴더 안의 상대 경로를 한 줄에 하나씩 입력하세요. 선택한 테스트 파일도 담당 AI에 전달됩니다.|Enter one relative path per line. Selected test files are also sent to the assigned AI.
폴더 안의 상대 경로를 한 줄에 하나씩 입력하세요. 검사 파일은 로컬에서만 사용합니다.|Enter one relative path per line. Test files stay on this PC.
한 번에 한 종류만 검사합니다. Node는 *.test.js 또는 *.spec.ts 등, pytest는 test_*.py 또는 *_test.py, Vitest는 *.vitest.test.ts 등입니다. pytest와 Vitest는 PC에서 실행기 경로 등록과 실행 승인이 필요합니다.|Use one runner per run. Examples include *.test.js and *.spec.ts for Node, test_*.py and *_test.py for pytest, and *.vitest.test.ts for Vitest. Register the runner path and approve execution for pytest and Vitest.
수정할 부분과 기대하는 결과를 설명하세요.|Describe what to change and what you expect.
검토 후 직접 실행하기 전까지 모델을 호출하지 않습니다.|No model is called until you review and start the run.
실행 당시 배선 · 읽기 전용|Run graph · Read-only
토큰 미보고|Tokens unknown
논의|Discussion
결론|Decision
관련 실행 · 담당자|Linked runs and owners
미답변|Unanswered
결정됨|Decided
이 실행|This run
결정, 담당자, 질문 검색|Search decisions, owners and questions
작업으로|Create task
제목·결론·완료 조건을 MD로|Export summary as Markdown
이 폴더의 PC 기록입니다. 모델이나 휴대폰으로 자동 전송하지 않습니다.|These records stay on this PC. Sharing with models or phones is manual.
참여 CLI는 해당 노드의 실제 터미널입니다. 전송과 결과 채택은 직접 합니다. 자동 실행은 공개 진행 기록과 중단 후 재호출을 지원합니다.|Each participating CLI is a live terminal for its node. Send and accept results yourself. Automatic runs show progress and allow stop and retry.
참여 CLI · 직접 제출 · 최대 15분|Participating CLI · Submit manually within 15 minutes
봇 설정이 바뀌었습니다. 현재 작업 폴더와 모델을 다시 검토하세요.|Bot settings have changed. Review the folder and model again.
이전 폴더에서 편집을 이어가세요. 새로고침하면 확인 후 초안을 버립니다.|Return to this folder to resume editing, or refresh to discard the draft.
앞에서부터 직접 배정합니다. 순서를 바꿔도 이미 보낸 요청과 예약 일정은 그대로입니다.|Assign the first pending step manually. Reordering preserves existing requests and schedules.
배정된 업무는 봇의 기존 공유 및 기억 정책을 따릅니다. 새 호출이 발생할 수 있습니다.|Existing sharing and memory rules apply. This may trigger a new call.
기존 이력은 유지됩니다. 버전이 바뀐 규칙은 담당 변경에서 직접 다시 지정하세요.|History is kept. Use Reassign to select changed rule versions.
로컬 봇에 목표와 완료 조건을 전달합니다.|Send the goal and completion criteria to the local bot.
워크플로우는 승인된 버전과 입력 범위로 실행합니다. 단계 추가만으로 호출되지 않습니다.|This uses the approved workflow version and input scope. Adding a step makes no calls.
연결된 업무 중 공개할 수 없는 결과가 있습니다. 자동화 이력을 확인하세요.|Some linked tasks have no visible result. Check the automation history.
새 실행|New run
새 작업|New task
실행|Runs
실행 목록|Run list
전체 실행|All runs
진행 중|In progress
내 응답 필요|Needs my response
응답 필요|Needs a reply
프로젝트|Projects
프로젝트 검색|Find files
프로젝트 등록|Register project
프로젝트 선택|Select a project
기록|History
실행 기록|Run history
시작 안내|Getting started
첫 실행 안내|First run guide
이 PC와 연결됨|Connected to this PC
이 PC|This PC
연결 상태|Connections
연결 끊김|Disconnected
연결 미확인|Not checked
연결 확인|Check connections
다시 확인|Check again
모든 연결 상태|All connections
모든 CLI와 로컬 모델 확인|Check all CLIs and local models
전체 모델 및 선택형 API 확인|Check all models and optional APIs
로컬 전용|Local only
로컬 모델만 허용|Allow local models only
어떤 작업을 맡길까요?|What would you like to build?
작업 방식|Workflow
구현 + 테스트|Code + tests
후보 비교|Compare candidates
읽기 전용 리뷰|Read-only review
계획 + 구현|Plan + code
단일 실행|Single agent
구현과 테스트를 병렬로 작성하고 합친 변경을 검증합니다.|Write code and tests in parallel, then check the combined changes.
같은 기준에서 두 후보를 독립적으로 검증한 뒤 하나를 선택합니다.|Test two proposals independently against the same baseline and choose one.
로컬 계획을 바탕으로 코드와 테스트를 검토합니다. 파일은 변경하지 않습니다.|Review code and tests using a local plan. Files stay unchanged.
로컬 모델로 계획한 뒤 구현 담당에게 전달합니다.|A local model plans the task and hands it to a coding agent.
한 명에게 구현을 맡기고 선택한 로컬 테스트로 검증합니다.|One agent implements the change. Your PC runs the selected tests.
클라우드가 차단된 로컬 모델만 사용합니다.|Only verified offline models may run.
배정한 AI의 연결만 확인합니다. 코드를 보내거나 선택한 모델을 바꾸지 않습니다.|Check assigned providers without sending code or changing models.
역할 배정|Assign roles
역할 배정 열기 또는 닫기|Toggle assignments
역할 배정 닫기|Close assignments
예제 불러오기|Load example
작업 폴더|Working folder
작업 지시|Instructions
코드 파일|Source files
테스트 파일|Test files
기준|Baseline
현재 저장본|Current files
선택한 저장본|Selected version
반영 범위|Apply changes
제안만 받기|Proposal only
읽기 전용|Read only
검증 및 승인 후 적용|Check and apply after approval
승인 후 적용|Apply after approval
실행 범위|Scope
실행 한도|Run limits
최대 호출 수|Max calls
최대 동시 호출|Concurrent calls
호출당 제한 시간(초)|Timeout per call (s)
작업 설정|Task settings
요청|Request
계획|Plan
구현|Code
구현 담당|Developer
테스트|Tests
테스트 작성|Write tests
검사|Checks
검토|Review
검토 대상|Review target
검토 판정|Verdict
리뷰|Review
파일|Files
코드 리뷰|Code review
테스트 리뷰|Test review
후보 A|Candidate A
후보 B|Candidate B
폴더 확인|Check folder
폴더 선택|Choose folder
모델|Model
모델 찾기|Find model
모델 추천|Suggest model
추론 강도|Reasoning
추가 지시|Extra instructions
선택|Select
기본값|Default
설정|Settings
스킬 관리|Skills
스킬|Skills
훅|Hooks
폴더에서 설치|Install from folder
설치된 스킬|Installed skills
설치|Install
승인|Approve
적용|Apply
실행 검토|Run review
확인하고 실행|Confirm and run
재실행 검토|Review rerun
역할|Role
담당자|Assignee
자동|Automatic
수동|Manual
준비 완료|Ready
실행 중|Running
검사 중|Checking
대기|Waiting
대기 중|Waiting
준비 중|Preparing
검증 중|Checking
전송 중|Sending
재사용|Reused
성공|Success
건너뜀|Skipped
실패|Failed
처리 실패|Request failed
완료|Completed
미검증|Unverified
차단|Blocked
통과|Passed
일시정지|Pause
취소됨|Canceled
취소 중|Canceling
검사 허용 필요|Check permission needed
훅 승인 필요|Hook approval needed
직접 편집 중|Manual editing
최종 승인 필요|Awaiting final approval
검토 보류|Review paused
적용 중|Applying
적용 완료|Applied
되돌림|Undone
복구 필요|Recovery required
제안 완료|Proposal ready
질문 대기|Awaiting answer
승인 필요|Approval needed
답변 필요|Reply needed
시간 초과|Timed out
확인 필요|Needs attention
초안|Draft
새 작업을 시작하면 이곳에 실행 기록이 쌓입니다.|Start a task to see your run history here.
지금 응답할 작업이 없습니다.|No tasks need a reply.
일치하는 실행이 없습니다.|No matching runs.
밝은 테마|Light theme
어두운 테마|Dark theme
명령 팔레트 · Ctrl+K|Command palette · Ctrl+K
상세 정보|Details
닫기|Close
창 닫기|Close window
검색|Search
새로고침|Refresh
다시 불러오기|Reload
취소|Cancel
중지|Stop
복사|Copy
경로 복사|Copy path
열기|Open
저장|Save
다른 이름으로 저장|Save as
삭제|Delete
추가|Add
다시 시도|Retry
실행 취소|Undo
다시 실행|Redo
확인|Confirm
전송|Send
모두|All
전체|All
보관|Archive
복원|Restore
이전|Previous
다음|Next
기록·검사|History & checks
흐름·복구|History & recovery
사용량|Usage
사용량 대시보드|Usage dashboard
사용량 대시보드 열기|Open usage dashboard
프로젝트 결정·업무|Decisions and tasks
프로젝트 결정·업무와 실행 이력|Decisions and history
결정·업무|Tasks
누적 리뷰|Combined review
작업 공간|Workspace
프로젝트 작업 패널|Project panel
패널 닫기|Close panel
넓은 화면에서 나란히 고정|Pin on wide screens
작업 패널 너비|Project panel width
워크플로우 캔버스|Workflow canvas
캔버스|Canvas
새 흐름|New workflow
빈 캔버스|Blank canvas
집중 화면|Focus
노드 추가|Add node
고급 노드|Advanced
에이전트|Agent
하위 흐름|Subflow
자동화|Automation
정렬|Arrange
노드 설정|Node settings
배선|Wiring
실행 계획|Execution plan
선택한 노드|Selected node
노드를 선택하세요.|Select a node.
담당 에이전트|Assigned agents
한도 및 실행 계획|Limits and plan
세 AI 협업|Three AI agents
Gemma 로컬 협업|Local Gemma team
Codex 스웜|Codex swarm
Gemini 스웜|Gemini swarm
다단계 스웜|Nested swarm
스웜|Swarm
하위 에이전트 추가|Add subagent
하위 에이전트별로 업무 배정|Assign tasks to subagents
상위 계획|Parent planner
배정|Assign
자료|Data
참고 변경|Reference changes
참고 결과|Reference result
실행 조건|Condition
조건 분기|Branch
반복 정책|Loop policy
답변|Answer
변경안|Proposed edits
부분 재실행|Partial rerun
실행 내역|Run history
사람 승인|Human approval
라이브 스튜디오|Live Studio
분할 보기|Split view
캔버스 · CLI 분할|Canvas and CLI
CLI 분할|Split CLI
독립 CLI|Independent CLI
참여 CLI|Participating CLI
실행 입출력|Run I/O
실행 상세|Run details
CLI 전체|Full CLI
CLI 열기|Open CLI
작업 넣기|Insert task
입력창에 넣기|Insert into prompt
결과 채택|Accept result
의견 검토|Review feedback
검증 후 계속|Validate and continue
참여 CLI 예약|Reserve CLI
참여 CLI 취소|Cancel CLI
CLI 전환|Switch to CLI
자동 재호출|Retry automatically
보관한 CLI 다시 연결|Reconnect saved CLI
CLI 유지 · 5분|Keep CLI for 5 min
연결 종료|Disconnect
연결 대기|Waiting to connect
토큰 미보고|Tokens unknown
질문|Question
고정|Pin
분리|Float
격자|Grid
세로|Rows
가로|Columns
창 배치|Layout
협업 흐름|Collaboration
배정 재개|Resume assignments
동료에게 질문 · 추가 업무 제안|Consult a teammate
지시 초안으로 가져오기|Import instructions
지시 등록|Queue instruction
검사 내용 검토|Review checks
최종본 검토|Review final changes
최종본 검토 및 승인|Review and approve final changes
반영할 원본|Target folder
반영 파일|Files to change
브랜치|Branch
승인 세대|Approval revision
승인 지문|Approval fingerprint
승인 만료|Approval expires
현재 원본과 최종본의 차이|Final diff against current files
반영한 뒤 테스트 다시 실행|Run tests again after applying
위 변경을 확인했고 원본 반영에 동의합니다.|I reviewed the changes and agree to modify the original files.
변경|Changes
변경 사항|Changes
되돌리기|Undo
코드 되돌리기|Undo changes
선택한 변경 되돌리기|Undo selected changes
복구 검토|Review recovery
영수증|Receipt
적용 영수증|Application receipt
반려|Reject
반려 철회|Withdraw rejection
질문에 답하기|Answer question
파일 작업과 복구|Files and recovery
백업 보관 관리|Backup retention
PC 적용 정책과 기록|PC policies and history
진행률 %|Pace
타임라인 · 간트|Timeline
토큰 매트릭스|Token matrix
35일 히트맵|35-day heatmap
텔레메트리|Telemetry
분석 · 배정|Analysis & routing
계정 한도와 로컬 사용량|Account limits and local usage
DayDream 작업 기록|DayDream activity
전체 프로젝트|All projects
전체 연결|All providers
전체 모델|All models
전체 역할|All roles
총 토큰|Total tokens
입력|Input
출력|Output
비용 합계|Total cost
사용한 연결|Active providers
캐시 적중률|Cache hit rate
캐시 읽기|Cache read
호출 기록|Calls
호출 수|Calls
비용|Cost
미보고|Unreported
초기화|Reset
주간|Weekly
5시간|5 hours
직접 지정|Custom
소요 시간|Duration
휴대폰 연결|Connect phone
연결·기기|Devices
워크플로우|Workflows
원격 제어 켜기|Enable remote access
연결 끄기|Disable remote access
내부 포트|Internal port
개인 봇|Personal bots
새 봇|New bot
가져오기|Import
대화와 업무|Conversations
목표·큐|Goals & queue
봇 설정|Bot settings
기억과 파일|Memory & files
봇 중지|Pause bot
봇 재개|Resume bot
업무 추가|Add task
대화 시작|Start chat
완료 처리|Mark complete
목표|Goal
목표일 · 선택|Target date (optional)
완료 조건|Completion criteria
새 목표|New goal
장기 목표와 작업 큐|Long-term goals and queue
장기 목표 만들기|Create goal
다시 열기|Reopen
단계 추가|Add step
배정 검토|Review assignment
다시 준비|Prepare again
할 일|Task
담당|Owner
로컬 봇에게 질문|Ask local bot
자동화 관리|Manage schedules
반복 작업과 실행 이력|Recurring tasks and history
자동화 추가|Add automation
지금 실행|Run now
업데이트 확인|Check for updates
버전 정보|Version
GitHub에서 한 번 확인|Check GitHub once
최신 정식 버전입니다|You have the latest release
새 버전이 있습니다|Update available
프로젝트 도구|Project tools
컨텍스트|Context
폴더를 선택하세요|Select a folder
작업 폴더를 먼저 선택하세요.|Select a workspace first.
폴더별로 결정과 작업 이력을 구분합니다.|Each folder has its own decisions and activity history.
시작 안내 열기|Open quick start
폴더의 전체 경로|Full folder path
새 캔버스|New canvas
현재 실행과 역할 기억|Remember this run and role
폴더 기억|Remember folder
팀 구성 지정|Set default team
훅과 스킬 확인|Inspect hooks and skills
실행 이어보기|Resume viewing run
목록에서 빼기|Remove from list
기억한 폴더와 실행 위치는 이 PC의 프로필에 최대 24개까지 저장합니다.|This PC profile stores up to 24 folders and their last run positions.
이 폴더의 실행|Runs in this folder
전체 기록과 복구|All history and recovery
다른 최근 프로젝트|Other recent projects
새 초안 열기|Open new draft
저장한 워크플로우|Saved workflows
이 폴더에 저장한 버전을 지정하세요. 이후 버전은 직접 재지정해야 반영됩니다.|Choose a saved version for this folder. To upgrade, select a newer version manually.
버전 고정|Pin version
해제|Remove
저장 목록|Saved workflows
적용할 항목은 에이전트의 스킬·훅 설정에서 선택합니다.|Select items in the agent’s skill and hook settings.
파일 탐색기|File explorer
파일명 또는 경로|File name or path
예: src/ order|Example: src/ order
선택한 파일로 새 초안|New draft from selection
선택 해제|Clear selection
Git 사본|Git copy
파일을 열면 PC에서 직접 편집합니다. 함께 검사할 테스트를 먼저 체크하세요.|Open a file to edit locally. Select the tests to run first.
· 일부 목록만 표시|· Partial list
목록|List
코드 편집|Edit code
테스트가 없어 제안만 가능합니다. 원본을 바꾸려면 목록에서 테스트를 먼저 선택하세요.|Proposal only. Select tests from the list before changing original files.
등록된 정책에 따라 읽기만 허용합니다.|Read-only under the current policy.
변경 검토|Review changes
변경한 줄이 없습니다.|No changed lines.
수정 후|After
사본 제출 후 검사 검토|Submit copy and review tests
제안으로 제출|Submit as proposal
수동 실행이 이미 있습니다. 재제출 전에 이 실행의 편집 사본과 상태를 확인하세요.|A manual run already exists. Check its editable copy and status before resubmitting.
실행 열기|Open run
일반 폴더입니다. 브랜치와 작업 트리는 Git 프로젝트에서 확인할 수 있습니다.|This folder is outside Git. Branches and worktrees are available in Git projects.
사본의 기준 브랜치|Base branch for copy
이 브랜치 선택|Use this branch
연결된 Git 작업 트리는 목록에서만 조회합니다. 함께 쓰는 Git 관리 폴더에 변경을 남기지 않습니다.|Linked worktrees are listed for reference. Shared Git metadata stays untouched.
브랜치에서 독립 작업 폴더 만들기|Create independent workspace from branch
새 폴더·브랜치 이름|New folder and branch name
파일 탭에서 먼저 선택하세요.|Select files on the Files tab first.
파일 선택|Select files
사본 검토|Review copy
이름은 영문·숫자로 시작하고 영문·숫자·하이픈·밑줄을 사용하세요.|Start with a letter or digit. Use English letters, digits, hyphens and underscores.
기본 모델|Default model
호출 보기|View calls
역할 선택|Select role
세션 기록|Session history
세션을 이어 보거나 새 캔버스를 열어 역할을 확인하세요.|Resume a session or open a new canvas to see roles.
알 수 없음|Unknown
역할별 입력과 문맥|Inputs and context by role
결정 → 기억 → 허용 역할|Decision → Memory → Allowed roles
다음 실행에 전달할 결정 요약|Decision summary for the next run
압축 전후 비교|Compare before and after compression
결정 남기기|Record decision
요약할 결론을 선택하세요.|Choose a decision to summarize.
공유할 요약|Summary to share
기억 고정 검토|Review memory pin
불러오는 중…|Loading…
작업 폴더를 먼저 지정하세요.|Set a workspace first.
프로젝트 열기|Open project
초안에 담을 파일을 선택하세요.|Select files for the draft.
새 폴더|New folder
비용 계획|Cost plan
이력 부족|Insufficient history
프로젝트별 일간 · 주간 · 월간|Daily, weekly and monthly usage by project
PC 현지 시각 · 호출 수 / 토큰 / 비용|Local PC time · Calls / Tokens / Cost
작업 폴더 · 최근 실행|Workspace · Latest run
오늘|Today
프로젝트별 사용량|Project usage
이번 주와 이번 달의 호출 기록이 없습니다.|No calls recorded this week or month.
한도 소진 전망|Quota forecast
계정 전체 · 최근 한 시간 이내 관측값 기준|Account-wide · Based on samples from the last hour
한도 도달|Limit reached
먼저 초기화|Resets first
자료 부족|Insufficient data
같은 초기화 구간에서 5분 이상 관측한 사용 속도를 연장한 예상입니다. 실제 남은 시간이나 이용 가능 여부를 보장하지 않습니다.|Estimates use at least five minutes of observations in the same reset window. Remaining time and availability may vary.
캔버스 초안에서 연결 확인 후 이 화면을 열면 역할별 대체 모델을 비교할 수 있습니다.|Check connections in a canvas draft, then reopen this view to compare models by role.
캔버스 초안 · 역할별 모델 변경|Canvas draft · Change models by role
역할마다 1회 가정 · 추천 확인만으로 호출하지 않음|Assumes one call per role. Viewing suggestions makes no calls.
현재 모델|Current model
예상 토큰|Estimated tokens
산출 근거|Estimate basis
계정 상태|Account status
초안에만 반영|Apply to draft only
소진 주의|Near limit
대체 모델 추천|Suggest alternatives
모델 비교|Compare models
배정 유지|Keep assignment
먼저 연결 확인|Check connections first
초안 모델 배정|Draft model assignments
모델별 성과 · 선택한 기간|Model performance · Selected period
연결 · 모델|Provider · Model
역할 완료율|Role completion
완료 / 판정|Completed / Evaluated
평균 응답 시간|Avg. response time
평균 비용|Avg. cost
로컬 전환 상한|Potential local savings
모델 성과|Model performance
선택한 기간에 호출 기록이 없습니다.|No calls recorded in this period.
역할 완료율은 완료·실패·시간 초과가 확인된 팀 시도만 셉니다. 코드 품질이나 검사 통과율과 다릅니다. 평균 시간은 종료된 호출, 금액은 보고액과 설정 단가가 있는 호출만 반영합니다. 로컬 전환 상한은 자문을 제외한 외부 역할의 기록 금액이며 정액제 절감 보장이나 장비 비용을 포함하지 않습니다.|Completion counts completed, failed and timed-out team attempts. It does not measure code quality or test pass rates. Averages use finished calls and available costs or rates. Potential local savings are recorded external role costs excluding consultations and hardware. Subscription savings are not guaranteed.
3시간|3 hours
24시간|24 hours
7일|7 days
35일|35 days
현재 작업 폴더|Current workspace
현재 실행|Current run
시작일|Start date
종료일|End date
집계 범위|Scope
조회 필터 초기화|Clear filters
사용량 화면|Usage view
사용량 새로고침|Refresh usage
PC 기록과 진행률 탭의 연결 정보 새로고침|Refresh local records and provider status on the Pace tab
집계 기준|How usage is counted
사용량 대시보드 닫기|Close usage dashboard
계정 한도와 DayDream 실행 기록을 구분합니다.|Account limits and DayDream run history are tracked separately.
PC 기록 기준 · 30초마다 갱신 · — 미보고|Local history · Updates every 30s · — Unreported
갱신 중|Refreshing
연결 조회 중|Checking connections
PC 기록|Local history
PC 사용량 기록을 불러오지 못했습니다.|Could not load local usage records.
이전 조회 결과를 표시합니다.|Showing the previous results.
데몬 버전과 연결을 확인한 뒤 다시 시도하세요.|Check daemon version and connection, then retry.
이 PC의 실행 기록을 읽고 있습니다.|Loading run history for this PC.
최근 7일|Last 7 days
기간 확인|Check date range
최근 기록 일부만 표시|Showing part of recent history
이 PC에 기록된 호출이 없습니다.|No calls recorded on this PC.
선택한 범위에 호출이 없습니다.|No calls in this range.
필터 초기화|Reset filters
활동 출처|Activity source
전체 보기|Show all
최근 활동을 자동으로 표시합니다|Follow recent activity
전달 및 응답 기록|Handoffs and replies
다음 지시를 받을 대기 역할|Pending role for instructions
등록 취소|Unqueue
다음 호출에 전달할 지시|Instructions for the next call
다음 호출에 전달할 지시를 작성하세요|Enter instructions for the next call
선택한 모델에 전송 · 비밀 정보 제외|Sent to the selected model · Exclude secrets
PC에서 유료 API 자문을 받아 로컬 역할에 예약|Queue paid API advice for a local role on this PC
토큰 사용량에 따라 배정 보류|Pause scheduling by token usage
누적 토큰 기준|Total token threshold
누적 토큰|Total tokens
결정 보드에 기록…|Record on the decision board…
답변하고 계속|Answer and continue
이 역할의 Codex 저장 대화 재개 및 답변 전송|Resume this role’s saved Codex conversation and send reply
저장 대화 연결 해제|Unlink saved conversation
변경할 범위|Scope of changes
선택한 범위만 변경…|Change selection only…
공통 규칙으로 변경…|Make a shared rule…
사용 중|In use
정지 요청 해제|Cancel pause
정지 중 · 실행이 끝나기를 기다리는 작업|Pausing · Waiting for active work to finish
일시정지 · 재개 대기|Paused · Waiting to resume
새 모델 호출과 검사·훅 실행을 보류했습니다.|New model calls, checks and hooks are paused.
실행 중인 호출은 유지하고 다음 모델 호출부터 제어합니다.|Current calls continue. Controls apply from the next model call.
현재 추가 지시를 받을 대기 역할이 없습니다.|No pending roles can receive instructions.
지시 교체|Replace instructions
열린 CLI|Open CLIs
기본 협업 구성|Default team
공통 지시 반영 중|Applying shared instructions
정지 중|Pausing
사용자 직접 제어|Manual control
실시간 기록|Live activity
직접 전달|Direct handoff
대화와 전달|Conversations and handoffs
전달한 텍스트는 대상 CLI에서 확인 후 직접 제출하세요.|Review the text and submit it in the target CLI.
역할을 눌러 기록을 좁히고, 항목을 펼쳐 내용과 파일을 확인하세요.|Select a role to filter activity and expand entries to inspect content and files.
이 역할에 기록된 활동이 없습니다.|No activity recorded for this role.
터미널에서 동료에게 전달한 내용과 직접 입력한 기록이 여기에 표시됩니다.|Terminal handoffs and manual input history appear here.
새 활동이 기록되면 자동으로 표시됩니다.|New activity appears automatically.
캔버스에서 실행을 시작하거나 실행 목록에서 작업을 선택하세요.|Start a run on the canvas or select one from the run list.
개입 예약|Queue intervention
참여 예약|Queue participation
중단 중|Stopping
지시 전송 중|Sending instructions
현재 턴 참여|Join active turn
자동 진행|Continue automatically
Codex 연결 중|Connecting to Codex
자동 실행|Automated run
제출됨|Submitted
Enter 대기|Waiting for Enter
연결됨|Connected
연결 중|Connecting
연결 오류|Connection error
다른 탭|Another tab
이 역할은 워크플로우에 연결되어 있습니다. CLI를 열고 작업을 확인한 뒤 직접 제출하세요.|This role is linked to the workflow. Open its CLI, review the task and submit it yourself.
이 호출에 연결된 탭에서 계속하세요.|Continue in the tab connected to this call.
첫 호출이 시작되면 이곳에서 추가 지시를 보낼 수 있습니다.|Send instructions here once the first call starts.
배정을 재개하면 이 단계가 시작됩니다.|Resume scheduling to start this step.
배정되면 이곳에서 실제 CLI를 열 수 있습니다.|Open the live CLI here once the role is assigned.
호출 전에 참여 CLI로 바꿀 수 있습니다.|Switch to interactive CLI before the call starts.
이 역할의 실행 기록이 없습니다.|No runs for this role.
실제 제공자 응답 대기 중|Waiting for provider response
작업 또는 응답|Task or response
기존 호출을 정리하고 있습니다.|Finishing the previous call.
검토 의견을 선택하세요.|Select review feedback.
결과 채택으로 화면의 응답을 미리 보세요.|Select Accept result to preview the response.
터미널에서 검토 후 Enter를 누르세요.|Review in the terminal and press Enter.
일반 입력창인지 확인한 뒤 작업을 넣으세요.|Confirm that the CLI is at a regular prompt before inserting the task.
참여 CLI · 직접 제출 · 최대 15분|Interactive CLI · Manual submission · 15 min max
자동 실행 · 제공자가 공개한 진행 기록|Automated run · Provider-reported progress
참여 CLI · 예약됨|Interactive CLI · Scheduled
Codex · 현재 턴 지시|Codex · Active turn instructions
자동으로 변경|Switch to automatic
문자열 검색|Search text
발췌 요청|Request excerpt
한 번 허용|Allow once
거절|Decline
현재 턴에 전달|Send to active turn
대화 기록 시작|Start recording conversation
이 역할의 이전 대화|Previous conversations for this role
중단한 역할 대화 복원|Restore interrupted role conversation
현재 역할 대화 재개|Resume role conversation
CLI 종료 후 대화 보관 · 15분|Keep conversation for 15 minutes after closing CLI
같은 역할에 연결 · 7일|Link to same role for 7 days
직접 편집|Manual edit
셸|Shell
폴더 경로 복사|Copy folder path
저장한 변경 제출|Submit saved changes
중단·수정|Interrupt and edit
워크플로우에 참여하는 터미널|Workflow terminals
캔버스 또는 팀 실행 검토에서 직접 조작할 역할을 선택하세요.|Choose interactive roles on the canvas or in team run review.
캔버스로 이동|Go to canvas
이 역할의 사용량과 한도|Role usage and limits
실행 중인 Codex에 추가 지시|Send instructions to active Codex
작업 내용 확인|Review task
현재 자동 호출 중단|Interrupt current automatic call
중단하고 CLI로 전환|Interrupt and switch to CLI
진행 중인 응답을 버리고 새 시도와 호출 1회를 추가합니다. 이미 사용한 호출은 환급되지 않습니다.|Discard the current response and start a new attempt with one extra call. Previous calls are not refunded.
현재 호출 중단 후 자동 재호출|Interrupt and retry automatically
중단 후 재호출|Interrupt and retry
독립 검토에 의견 전달|Send feedback for independent review
자동 검토 요청|Request automatic review
응답을 이 역할의 결과로 채택|Accept response for this role
현재 터미널 화면에서 찾은 후보입니다. 실제 응답과 파일을 대조하세요.|Review this candidate from the current terminal against the actual response and files.
완전한 JSON 응답 하나를 선택하거나 붙여넣으세요.|Select or paste one complete JSON response.
채택하면 후속 역할에 전달될 수 있습니다. 원본 적용은 별도 승인합니다.|Accepted results may pass to downstream roles. Applying changes requires separate approval.
이 터미널 종료|Close this terminal
터미널 대화는 복구되지 않습니다. 이 역할은 대기하고 새 창에서 다시 연결할 수 있습니다.|Terminal history cannot be restored. The role will wait and can reconnect in a new window.
검토할 의견을 입력하세요.|Enter review feedback.
CLI에서 선택한 JSON 응답을 붙여넣으세요.|Paste the JSON response selected in the CLI.
이번 시도에 추가할 지시 (선택)|Additional instructions for this attempt (optional)
현재 턴에 전달할 지시를 입력하세요.|Enter instructions for the active turn.
전달할 지시를 입력하세요.|Enter instructions to send.
코딩|Coding
시작 중|Starting
종료|End
시작 전|Not started
종료 중|Closing
Claude Code · 도구 끔|Claude Code · Tools off
Codex · 읽기 전용|Codex · Read only
시작|Start
CLI 시작|Start CLI
다시 연결|Reconnect
유지한 세션 이어가기|Resume retained session
Claude Code 전용 대화 기록 시작|Start recording a Claude Code conversation
이전 대화|Previous conversation
가장 최근에 기록한 Claude Code 대화 열기|Open latest recorded Claude Code conversation
연결 해제|Disconnect
이 브라우저의 대화 참조 지우기|Clear conversation reference in this browser
기록 목록|History
직접 CLI 대화 선택|Choose a manual CLI conversation
역할 기록 관리|Manage role history
워크플로우에 저장한 연결 관리|Manage saved workflow connections
전달|Forward
선택 영역 또는 직접 작성한 내용 전달|Forward selection or custom text
워크플로우 실행 선택|Select workflow run
질문·변경 검토·승인 열기|Open questions, change review and approvals
캔버스와 참여 CLI 경계|Canvas and interactive CLI divider
명령 팔레트|Command palette
모두 시작|Start all
모두 종료|End all
협업 흐름 너비|Collaboration panel width
실시간 협업|Live collaboration
내용 전달|Forward content
대상|Target
보낼 내용|Message
선택한 내용이나 추가 지시를 검토하세요.|Review the selection or additional instructions.
초안 놓기|Insert draft
실행 선택|Choose run
워크플로우 실행 없음|No workflow runs
검사 허용 검토|Review check permissions
훅 검토|Review hooks
변경 검토·승인|Review and approve changes
후보 선택|Choose candidate
변경·Undo|Changes and undo
받은 지시|Received instructions
응답|Response
진행|Progress
오류|Error
지시 예약|Queue instructions
배정 대기|Awaiting assignment
예약 취소|Cancel queued request
시도|Attempt
기록된 입출력이 없습니다.|No recorded input or output.
캔버스에서 워크플로우를 시작하세요|Start a workflow on the canvas
실행을 선택하면 에이전트별 지시, 응답, 검사와 전달 파일이 여기에 표시됩니다.|Select a run to see instructions, responses, checks and transferred files by agent.
재시작|Restart
직접 입력|Manual input
활동|Activity
집중|Focus
흐름|Flow
분할|Split
상세 정보 열기 또는 닫기|Toggle details
실행 배선|Run graph
새 작업 배정 일시정지|Pause new assignments
재개|Resume
이 PC의 적용 정책|Apply policy on this PC
결정으로 이동|Go to decisions
담당과 실행|Roles and runs
검토 근거|Review evidence
작성자별 수정 요청|Changes by author
이전 실행에서 메모 관리|Manage notes in the previous run
해결|Resolve
다시 열기|Reopen
해결됨|Resolved
미해결|Open
통합 후보|Combined candidate
메모와 리뷰로 수정 요청|Request revisions from notes and reviews
수정 담당자|Author to revise
직접 선택하세요|Select an author
수정을 요청할 작성자 한 명을 선택하세요.|Choose one author for this revision.
이 줄과 일치하는 작성자가 없습니다. 담당 변경 탭에서 원래 패치를 확인하세요.|No contributing author matches this line. Review the original patch under Role changes.
현재 회차로 돌아가세요.|Return to the current attempt.
후보가 바뀌었습니다. 변경 내용을 다시 여세요.|The candidate changed. Reopen the diff.
메모를 다시 열었습니다.|Reopened the note.
해결한 메모는 전송에서 제외합니다.|Resolved notes are excluded from requests.
메모 저장|Save note
메모를 저장했습니다.|Note saved.
줄 메모 작성|Add a line note
지금은 기록에만 저장합니다. 수정 요청에서 선택한 뒤 전송합니다.|This note stays in the log until you select it in a revision request.
지금은 기록에만 저장합니다. 같은 역할을 다시 실행할 때 미해결 메모만 전송됩니다.|This note stays in the log. Only open notes go to the same role when you retry it.
실행 찾기|Find run
작업, 폴더, 실행 ID|Task, folder, run ID
미확인 요청|Unconfirmed requests
답변하기|Reply
변경 보기|View changes
유료 API 전송 검토|Review paid API request
최종본 전달 검토|Review final handoff
훅 실행 검토|Review hook execution
직접 편집 요청|Request manual editing
편집 폴더와 제출|Editing folder and submission
최종본 준비|Prepare final version
실행 배선 보기|View run graph
실행 단계|Run steps
작업|Task
검토 보고서|Review report
승인과 적용|Approval and application
제안 기록|Proposal history
이전 지시 첨부|Attach previous instructions
읽을 줄 지정|Select lines to read
새 실행 시작|Start new run
다음 턴 예약|Queue next turn
전송 검토|Review request
재시도|Retry
최근 프로젝트|Recent projects
실행한 프로젝트가 없습니다.|No projects run yet.
별도 과금 API 키 연결|Connect separately billed API key
변경 적용|Apply changes
제공자 연결 상태|Provider status
작업본 격리 · 독립 사본|Isolated working copy
사용 가능|Available
모델과 연결 정보|Models and connections
전송 전 검토|Review before sending
과금에 동의하고 1회 실행|Accept charges and run once
실행을 시작했습니다.|Run started.
폴더 및 실행 비용|Workspace and run costs
PC 편집 사본 열기|Open editable copy on PC
VS Code 열기|Open VS Code
PowerShell 열기|Open PowerShell
경로를 복사했습니다.|Path copied.
폴더를 확인했습니다.|Folder verified.
확인하는 중…|Checking…
연결할 수 없습니다. 데몬을 확인한 뒤 새로고침하세요.|Connection failed. Check the daemon and refresh.
`
    .trim()
    .split('\n')
    .map((l) => l.split('|')),
)

const dynamicLabels = [
  [/^선택 비교 · (\d+)개$/,n=>'Compare selection · '+n],
  [/^선택 중 실행 차단 · (\d+)개 노드$/,n=>'Blocked nodes in selection · '+n],
  [/^그 외 실행 차단 · (\d+)$/,n=>'Other blockers · '+n],
  [/^서로 다른 설정 · (\d+)$/,n=>'Differences · '+n],
  [/^공통 설정 · (\d+)$/,n=>'Shared settings · '+n],
  [/^#(\d+) · (현재|이전) · ([a-z_]+) · ([a-zA-Z0-9-]+)$/, (n,state,status,key)=>'#'+n+' · '+(state==='현재'?'Current':'Previous')+' · '+status+' · '+key],
  [/^(현재|이전) · ([a-zA-Z0-9-]+)$/, (state,key)=>(state==='현재'?'Current':'Previous')+' · '+key],
  [/^줄을 선택해 해당 변경의 작성자에게 메모하세요\. · 미해결 (\d+)건$/,n=>'Select a line to leave a note for its author · '+n+' open'],
  [/^통합 후보 ([A-Za-z0-9_+-]+) · 줄 메모$/,id=>'Combined candidate '+id+' · Line note'],
  [/^(\d+)번 줄에 메모 추가$/,n=>'Add a note on line '+n],
  [/^스킬 (\d+) · 훅 (\d+)$/, (n, h) => n + ' skills · ' + h + ' hooks'],
  [/^확인 (\d+)$/, (n) => 'Check ' + n],
  [/^전체 파일 · (\d+)$/, n => 'All files · '+n],
  [/^연결된 요청 · (\d+)$/, n => 'Linked requests · '+n],
  [/^후보 변경 파일 · (\d+)$/, n => 'Changed files · '+n],
  [/^기준에서 누락된 검사 · (\d+)$/, n => 'Missing tests from baseline · '+n],
  [/^건너뛴 검사 · (\d+)$/, n => 'Skipped tests · '+n],
  [/^포함 · (\d+)$/, n => 'Included · '+n],
  [/^제외 · (\d+)$/, n => 'Excluded · '+n],
  [/^필수 · (\d+)$/, n => 'Required · '+n],
  [/^(\d+)개 복제$/, n => 'Duplicate '+n+' nodes'],
  [/^(\d+)개 삭제$/, n => 'Delete '+n+' nodes'],
  [
    /^(이번 호출|팀) ([\d,.]+[KMBT]?) 토큰$/,
    (kind, n) => (kind === '팀' ? 'Team' : 'Call') + ' · ' + n + ' tokens',
  ],
  [
    /^진행 (\d+) · 실행 질문 (\d+) · 카드 질문 (\d+)$/,
    (a, b, c) => a + ' active · ' + b + ' run questions · ' + c + ' card questions',
  ],
  [
    /^PID (\d+) · 결과 채택으로 화면의 응답을 미리 보세요\.$/,
    (id) => 'PID ' + id + ' · Select Accept result to preview the response.',
  ],
  [
    /^PID (\d+) · 터미널에서 검토 후 Enter를 누르세요\.$/,
    (id) => 'PID ' + id + ' · Review in the terminal, then press Enter.',
  ],
  [
    /^PID (\d+) · 일반 입력창인지 확인한 뒤 작업을 넣으세요\.$/,
    (id) => 'PID ' + id + ' · Check the CLI prompt before inserting the task.',
  ],
  [
    /^최근 (\d+)개 표시 · 일일 한도와 승인 조건은 규칙별로 적용됩니다\.$/,
    (n) => 'Latest ' + n + ' entries · Limits and approvals apply per rule.',
  ],
  [/^백업 후 (\d+)개 파일에 적용$/, (n) => 'Back up and apply to ' + n + (n === '1' ? ' file' : ' files')],
  [/^기억한 폴더 · (\d+)$/, (n) => 'Saved folders · ' + n],
  [/^기본 팀 열기 · v(\d+)$/, (n) => 'Open default team · v' + n],
  [/^팀 v(\d+)$/, (n) => 'Team v' + n],
  [/^로컬 브랜치 · (\d+)$/, (n) => 'Local branches · ' + n],
  [/^작업 트리 · (\d+)$/, (n) => 'Worktrees · ' + n],
  [/^고정한 기억 · (\d+)$/, (n) => 'Pinned memories · ' + n],
  [/^수정 전 · (\d+)행부터$/, (n) => 'Before · From line ' + n],
  [/^원본 · (\d+) B$/, (n) => 'Original · ' + n + ' B'],
  [/^완료 (\d+)건 평균$/, (n) => 'Average of ' + n + ' completed calls'],
  [/^월요일부터 (\d{4}-\d\d-\d\d)$/, (date) => 'Since Monday ' + date],
  [/^이번 달 (\d{4}-\d\d-\d\d)$/, (date) => 'This month from ' + date],
  [/^(\d\d\.\d\d \d\d:\d\d) 예상$/, (date) => 'Estimated ' + date],
  [
    /^(?:([\d.]+)%p\/시간 · )?초기화 (\d\d\.\d\d \d\d:\d\d)$/,
    (rate, date) => (rate ? rate + ' pp/h · ' : '') + 'Resets ' + date,
  ],
  [/^(\$[\d,.]+|—) · 금액 확인 ([\d,]+\/[\d,]+)$/, (cost, n) => cost + ' · Reported ' + n],
  [/^([\d,]+)건 · ([\d,.]+[KMBT]?|—)$/, (calls, tokens) => calls + ' calls · ' + tokens],
  [/^([\d.]+)초 · ([\d,]+)건$/, (s, n) => s + 's · ' + n + ' calls'],
  [/^([\d,]+\/[\d,]+)건$/, (n) => n + ' calls'],
  [
    /^외부 역할을 전부 로컬로 바꿀 때의 비용 차이 상한 (\$[\d,.]+)$/,
    (n) => 'Potential savings if all external roles switch to local · ' + n,
  ],
]
function localizedError(text, from, to) {
  const key = text.match(/  ·  ([A-Z][A-Z_0-9]*)$/)?.[1]
  return key && errorText(key, from) === text ? errorText(key, to) : undefined
}
export function translateLabel(raw) {
  const key = raw.trim()
  let result = dictionary.get(key) ?? localizedError(key, 'ko', 'en')
  if (!result && /[가-힣]/.test(key)) {
    for (const [pattern, format] of dynamicLabels) {
      const match = key.match(pattern)
      if (match) {
        result = format(...match.slice(1))
        break
      }
    }
  }
  return result ? raw.replace(key, result) : raw
}
const skip = [
  'pre',
  'code',
  '.xterm',
  '.st-tty',
  '.delta',
  '.path',
  '.run-title',
  '.goal',
  '.prose',
  '.agent-title',
  '.diff',
  '.mono',
  '[contenteditable]',
  '#dd-commands',
  '[data-no-translate]',
  '.orch-row',
  '.orch-node',
  '.part-log',
  '.ws-link',
  '.ws-box strong',
  '.ws-box b',
  '.ws-box small',
  '.ws-body label:has([data-ws-include])',
  '.desk-head strong[title]:not([title=""])',
  '[data-ws-team] option',
  '[data-ws-branch] option',
  '.ud-plan-table th[scope="row"]',
  '[data-ud-model]',
  '.st-head strong',
  '.st-managed .st-head span',
].join(',')
const labelTags =
  'button,option[value],label,h1,h2,h3,h4,strong,b,summary,th,small,.note,.badge,.tag,.micro,.empty p,.cv-port,.cv-type,.eyebrow,.meta-chip,.counter,.muted,.bt-status,.kv>span:first-child,#notice,#failure,.desk-head span,.ws-message,.ud-hint,.ud-plan-table td,.orch-empty,.orch-hint,.orch-note,.st-hint,.st-blank p,.st-none p,.part-empty,.part-hint,.part-dialog p'
export function installLocale(doc) {
  let en = localStorage.getItem('daydream.language') === 'en'
  const original = new WeakMap()
  const update = (node, attr, raw) => {
    if (!raw) return
    const values = original.get(node) ?? new Map()
    let saved = values.get(attr)
    if (!saved || saved.after !== raw) {
      if (!en) {
        // Errors emitted while English was active have no saved Korean label.
        const ko = localizedError(raw, 'en', 'ko')
        if (ko && !attr) node.data = ko
        return
      }
      const after = translateLabel(raw)
      if (after === raw) return
      saved = { before: raw, after }
      values.set(attr, saved)
      original.set(node, values)
    }
    const next = en ? saved.after : saved.before
    if (next !== raw) {
      if (attr) node.setAttribute(attr, next)
      else node.data = next
    }
  }
  const attrs = ['placeholder', 'aria-label', 'title']
  function visit(node) {
    if (node.nodeType === 3) {
      if (
        node.parentElement?.matches(
          labelTags +
            ',.draft-link span,.disclaimer,.sw-toggle span,.part-active,.part-detail,.desk-head small,[data-pb-count],.bt-note,#cv-head .inline,.cv-toolbar .inline',
        ) &&
        !node.parentElement.closest(skip)
      )
        update(node, '', node.data)
      return
    }
    if (node.nodeType !== 1 || node.closest(skip)) return
    if (node.hasAttribute('data-dd-language')) {
      const label = en ? 'KO' : 'EN'
      if (node.textContent !== label) node.textContent = label
      return
    }
    for (const attr of attrs) if (node.hasAttribute(attr)) update(node, attr, node.getAttribute(attr))
    for (const child of node.childNodes) visit(child)
  }
  const observer = new MutationObserver((mutations) => {
    if (!en) {
      for (const b of doc.querySelectorAll('[data-dd-language]'))
        if (b.textContent !== 'EN') b.textContent = 'EN'
      return
    }
    for (const m of mutations) {
      if (m.type === 'childList') for (const n of m.addedNodes) visit(n)
      else if (m.type === 'attributes' && !m.target.closest(skip))
        update(m.target, m.attributeName, m.target.getAttribute(m.attributeName))
      else if (m.type === 'characterData') visit(m.target)
    }
  })
  function sync() {
    doc.documentElement.lang = en ? 'en' : 'ko'
    visit(doc.body)
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      characterData: true,
      attributes: true,
      attributeFilter: attrs,
    })
  }
  function toggle() {
    observer.disconnect()
    en = !en
    localStorage.setItem('daydream.language', en ? 'en' : 'ko')
    sync()
    return en
  }
  sync()
  doc.addEventListener(
    'click',
    (ev) => {
      if (ev.target.closest?.('[data-dd-language]')) {
        ev.stopPropagation()
        toggle()
      }
    },
    true,
  )
  return toggle
}
