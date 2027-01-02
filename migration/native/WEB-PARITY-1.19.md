# DayDream 1.19.0 · 웹판 기준 네이티브 이관표

기준은 [공개 웹판 984cd3f](https://github.com/ChungRyeung/DayDream/tree/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5)이다. [v1.12.0](https://github.com/ChungRyeung/DayDream/tree/v1.12.0)에서 비교한 26개 항목을 아래 개발 순서로 묶었다. 버전 열은 개발 구간을 가리키며, 배포용 빌드는 누적된 v1.19.0이다. 웹판은 독립적으로 사용할 수 있다.

Windows는 Win32·ConPTY, Linux 프리뷰는 egui·PTY를 사용한다. 같은 실행 ID와 역할, 시도 및 공통 화면 정의를 사용하지만, 글꼴, 파일 대화상자, IME, 축소 시 배치와 터미널의 키 처리는 운영체제에 따라 다르다. 아래 표는 구현과 사용 경로를 보여 준다. 실제 서비스 계정이나 모든 장치에서의 동작을 보증하지 않는다.

## 자주 쓰는 동작

**Ctrl+K**에서 한국어와 영어를 함께 검색할 수 있다. Windows는 페이지 이동 버튼과 Page Up / Page Down, Linux는 스크롤로 명령을 더 본다. 키 입력이 터미널이나 편집기에 집중되어 있으면 먼저 입력을 끝낸다.

| 키 | 화면 | 사용 목적 |
|---|---|---|
| Alt+1 | 작업 공간 | 파일 편집과 Git 변경 범위 |
| Alt+2 | 워크플로우 캔버스 | 연결, 선택 비교, 실행 계획 |
| Alt+3 | 라이브 스튜디오 | 실행에 참여한 역할과 CLI, 개입 |
| Alt+4 | 사용량 | 모델·기간·회차별 조회 |
| Alt+5 | 집중 화면 | 대기 질문, 검토, 프로젝트 |
| Alt+6 | 분석 | 모델 배정과 예측 |
| Alt+7 | 현황 · 기록 | 서비스와 자원 |
| F7 / F9 / F10 / F11 | 라이브 화면 | 선택한 참여자 확대 / 팀 구조 / 패널 확대 / CLI 창 |

## 26개 항목의 사용 경로와 소스

웹 열에서 실제 기준 파일로, 구현 열에서 이 소스 트리의 대응 파일로 이동한다.

| 구간 | 항목 | 조작 경로 | 웹 | 구현 |
|---|---|---|---|---|
| 1.13.0 | 01. 웹 그래프의 고급 설정 보존 | 그래프 가져오기 → 설정 상속 → 저장 전 비교 | [canvas-view.js:404-414](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/canvas-view.js#L404-L414) | [import.rs](../../native/desktop/src/standalone/graph/import.rs) · [settings.rs](../../native/host/src/expand/settings.rs) |
| 1.13.0 | 02. 프로젝트별 권한과 실행 환경 | 실행 준비 → 프로젝트 권한 → 허용 목록과 검사 환경 검토 | [project-index.js:100-134](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/project-index.js#L100-L134) | [policy.rs](../../native/desktop/src/standalone/advanced/policy.rs) · [project_policy.rs](../../native/host/src/project_policy.rs) |
| 1.13.0 | 03. 혼합 팀에서 역할별 자료 연결 | 역할별 자료 연결 → 외부 전송 차단 사유 확인 | [team-plan.ts:73-85](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/daemon/team-plan.ts#L73-L85) | [materials.rs](../../native/desktop/src/standalone/materials.rs) · [resources.rs](../../native/host/src/resources.rs) |
| 1.13.0 | 04. 역할별 자동 호출·참여 CLI·수동 인계 | 실행 준비 → 역할별 실행 방식 → 연결 다시 확인 | [launch.js:68-96](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/launch.js#L68-L96) | [routes.rs](../../native/desktop/src/standalone/runner/routes.rs) · [routes.rs](../../native/host/src/run/routes.rs) |
| 1.14.0 | 05. 목표 테스트와 승인 근거 | 요청 노드 → 목표 테스트 → 변경 검토 → 승인 기한 확인 | [canvas-view.js:469](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/canvas-view.js#L469) | [targets.rs](../../native/host/src/run/targets.rs) · [decision.rs](../../native/host/src/run/decision.rs) |
| 1.14.0 | 06. 선택 지점 실행·검토를 보존하는 재실행 | 실행 준비 → 여기까지 실행 또는 선택 재실행 → 영향 미리 보기 | [graph.js:687-714](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/graph.js#L687-L714) | [output.rs](../../native/host/src/expand/output.rs) · [replay.rs](../../native/host/src/run/replay.rs) |
| 1.14.0 | 07. 참여 CLI의 실제 전달 상태와 결과 채택 | 참여 CLI → 전달 기록 → 응답 또는 파일 후보 검토 → 사본에 채택 | [studio.js:176-189](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/studio.js#L176-L189) | [handoff.rs](../../native/desktop/src/standalone/runner/handoff.rs) · [handoff.rs](../../native/host/src/run/handoff.rs) |
| 1.15.0 | 08. 통합 집중 화면과 프로젝트 패널 | Alt+5 → 프로젝트 패널 · 미답변 질문 · 변경 검토 → 분할 | [views.js:516-551](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/views.js#L516-L551) | [focus.rs](../../native/desktop/src/standalone/runner/focus.rs) · [live.rs](../../native/desktop/src/standalone/live.rs) |
| 1.15.0 | 09. 단축키와 명령 팔레트 연결 | Ctrl+K → 한영 검색 또는 Alt+1~6 | [desktop-tools.js:111-180](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/desktop-tools.js#L111-L180) | [compose.rs](../../native/desktop/src/standalone/compose.rs) · [input.rs](../../native/desktop/src/shell/input.rs) · [linux.rs](../../native/desktop/src/linux.rs) |
| 1.15.0 | 10. 스웜 설계와 하위 팀 관리 | 스웜 설계 → 하위 팀 배정 → 범위 중복 확인 → 변경 미리 보기 | [swarm-controls.js:13-55](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/swarm-controls.js#L13-L55) | [swarm.rs](../../native/desktop/src/standalone/swarm.rs) |
| 1.15.0 | 11. 캔버스 직접 조작과 선택 비교 | 캔버스 팔레트와 메뉴 → 다중 선택 → 선택 비교 | [canvas-stage.js:359-368](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/canvas-stage.js#L359-L368) | [compare.rs](../../native/desktop/src/standalone/compare.rs) · [wiring.rs](../../native/desktop/src/wiring.rs) · [board.rs](../../native/desktop/src/linux/board.rs) |
| 1.15.0 | 12. 프로젝트 결정·업무 보드 | 프로젝트 결정·업무 → 관계 추가 → 결론 고정 → 후속 작업 | [project-board.js:3-48](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/project-board.js#L3-L48) | [decisions.rs](../../native/desktop/src/standalone/decisions.rs) · [decisions.rs](../../native/host/src/decisions.rs) |
| 1.16.0 | 13. 프로젝트 파일 편집과 Git 비교 | Alt+1 → 작업 파일 편집 → 사본으로 제출 → Git 비교 | [project-workspace.js:298-399](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/project-workspace.js#L298-L399) | [workspace.rs](../../native/desktop/src/standalone/workspace.rs) · [project.rs](../../native/host/src/project.rs) |
| 1.16.0 | 14. 경쟁 후보와 줄별 코드 리뷰 | 후보 비교 → 부분 선택 · 의존성 → 재검사 → 줄 의견 처리 | [actions.js:549-578](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/actions.js#L549-L578) | [dependencies.rs](../../native/host/src/run/dependencies.rs) · [candidates.rs](../../native/host/src/run/candidates.rs) · [lines.rs](../../native/host/src/review/lines.rs) |
| 1.16.0 | 15. 혼합 파일 작업의 중단 복구 | 원본 파일 작업 → 묶음 검토 → 남은 단계 또는 역순 복구 | [actions.js:645-681](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/actions.js#L645-L681) | [batch.rs](../../native/host/src/review/batch.rs) · [batch.rs](../../native/desktop/src/standalone/runner/review/batch.rs) |
| 1.16.0 | 16. 로컬 역할의 추가 읽기·검사·수정 | 로컬 역할 → 로컬 도구 → 요청 검토 → 결과 전달 · 계속 | [graph.js:502-536](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/graph.js#L502-L536) | [local_tools.rs](../../native/host/src/run/local_tools.rs) · [local_tools.rs](../../native/desktop/src/standalone/runner/local_tools.rs) |
| 1.17.0 | 17. 스킬 버전과 이벤트별 훅 | 스킬 관리 → 원본과 관리본 비교 · 복원 → 이벤트별 훅 승인 | [skills.js:147-189](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/skills.js#L147-L189) | [versions.rs](../../native/host/src/resources/versions.rs) · [operations.rs](../../native/host/src/operations.rs) |
| 1.17.0 | 18. 컨텍스트·기억과 세션 이어가기 | 연속 작업 → 역할별 자료와 압축 비교 → 다음 턴 또는 분기 | [context-timeline.js:116-189](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/context-timeline.js#L116-L189) | [turn.rs](../../native/desktop/src/standalone/runner/turn.rs) · [sessions.rs](../../native/host/src/sessions.rs) · [memory.rs](../../native/host/src/resources/memory.rs) |
| 1.17.0 | 19. 사용량에서 병목·한도·회차 추적 | Alt+4 → 기간과 호출 구분 → 회차 추적 · 한도 예측 | [usage-dashboard.js:172-181](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/usage-dashboard.js#L172-L181) | [usage.rs](../../native/desktop/src/standalone/usage.rs) · [chart.rs](../../native/host/src/usage/chart.rs) |
| 1.17.0 | 20. 개인 봇 업무함과 자동화 규칙 | 개인 봇 → 업무함 · 목표 · 규칙 → 설정 비교 → 활성화 | [bots.js:443-496](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/bots.js#L443-L496) | [inbox.rs](../../native/host/src/bots/inbox.rs) · [poll.rs](../../native/host/src/bots/poll.rs) · [inbox.rs](../../native/desktop/src/standalone/runner/bots/inbox.rs) |
| 1.18.0 | 21. 모바일 새 실행·검토·봇 원격 관리 | 휴대폰 연결 → 기기별 공유 → 워크플로우 · 검토 · 봇 권한 | [pc-remote.js:6](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/pc-remote.js#L6) | [workflow.rs](../../native/host/src/mobile/workflow.rs) · [controls.rs](../../native/host/src/mobile/controls.rs) · [mobile.js](../../native/host/src/mobile/mobile.js) |
| 1.18.0 | 22. 독립 CLI와 보관 세션 | 독립 CLI → 역할 선택 → 세션 보관 · 전달 전 확인 | [studio.js:61-108](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/studio.js#L61-L108) | [console.rs](../../native/host/src/console.rs) · [studio.rs](../../native/desktop/src/standalone/runner/studio.rs) |
| 1.18.0 | 23. 레이아웃 저장·입력·관리 화면 일관성 | 화면 배치 → 순서와 폭 설정 → 이름으로 저장 · 불러오기 | [desktop-tools.js:3-107](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/desktop-tools.js#L3-L107) | [layouts.rs](../../native/desktop/src/layouts.rs) · [arrangement.rs](../../native/desktop/src/standalone/arrangement.rs) |
| 1.18.0 | 24. PC 요청 복구와 외부 도구 호환 | 요청 기록 → 접수 확인 → 연결된 실행 · 외부 도구의 지원 경로 | [pc-outbox.js:16-47](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/web/pc-outbox.js#L16-L47) | [lib.rs](../../native/client/src/lib.rs) · [outbox.rs](../../native/host/src/outbox.rs) · [control.rs](../../native/host/src/compat/control.rs) |
| 1.19.0 | 25. 배포판 CLI와 TUI 조작 | tui → Tab과 방향키 → A 답변 · C 검사 · T 근거 · R 갱신 | [tui.ts:116-125](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/cli/tui.ts#L116-L125) | [terminal.rs](../../native/control/src/portable/terminal.rs) · [tty.rs](../../native/control/src/portable/tty.rs) · [portable.rs](../../native/control/src/portable.rs) |
| 1.19.0 | 26. 오프라인 격리 실행과 질문 노드의 외부 자문 | 오프라인 검사 또는 질문 → 외부 자문 · PC → 전송 내용과 비용 | [isolate.ts:77-134](https://github.com/ChungRyeung/DayDream/blob/984cd3f8515ffe190d9ea1b75eb9160b2f98bec5/cli/isolate.ts#L77-L134) | [offline.rs](../../native/host/src/jobs/offline.rs) · [advice.rs](../../native/host/src/run/advice.rs) · [advice.rs](../../native/desktop/src/standalone/runner/advice.rs) |

## 작업을 이어 갈 때

1. **검토를 보존하려면** 부분 재실행에서 비교용 새 실행을 고른다. 현재 사본에서 다시 진행하거나 기존 실행을 대체하면 이전 승인에 미치는 영향이 다르다. 대상 목록과 재사용할 결과를 보고 결정한다. 기존 CLI·유료 호출 동의·원본 적용권은 새 실행으로 복사되지 않는다.
2. **역할을 바꿀 때**는 전달 기록을 확인한다. 그래프의 선은 가능한 연결이고, 실제 전달 표시는 해당 회차에서 발생한 이벤트다. 직접 입력, 대화 내용 전달, 변경 후보 채택과 원본 적용은 서로 다른 동작이다. 독립 CLI 보관은 최대 30분, 참여 CLI는 실행 제한 시간 안에서 최대 5분이다. 프로세스를 보관하려면 PC 서비스가 실행 중이어야 한다.
3. **코드를 검토할 때**는 필수 테스트 ID와 실제 실행 목록을 대조한다. 기준본에 있던 실패는 별도로 확인한다. 승인 유효 시간은 15분이고 반려 철회는 10초 안에 한다. 코드와 파일 이동을 묶은 작업이 중단되면 완료·대기·충돌을 먼저 확인한다. 사용자 편집이 있는 파일은 자동으로 덮어쓰지 않는다.
4. **응답이 끊겼을 때**는 [요청 접수 기록](http.md)을 먼저 확인한다. 확인되지 않은 동작을 자동 재전송하지 않는다. 저장된 배치에는 패널 순서·분할 비율·터미널 배열·폭과 사용자가 지정한 이름만 들어간다.
5. **휴대폰에서** 새 사본을 만들려면 PC에서 해당 실행의 버전을 기기별로 공유한다. 검토·반려와 실행, 승인, Undo 권한을 나눠 부여한다. [원격 권한과 봇](../../native/host/REMOTE.md)에서 범위를 확인한다. 연결 등록은 최대 30일이며 서비스 종료 시 권한이 사라진다.
6. **배포판의 터미널**에서 `tui`로 실행과 역할을 선택한다. A는 질문 응답, C는 검사, T는 검사 근거, R은 새로고침이다. 선택 대상이나 회차가 바뀌면 작성 중인 답변을 다른 역할로 보내지 않는다. 입력 리디렉션 때는 한 줄 명령으로 동작한다. `ls --watch`, `watch RUN`, `context RUN`, `request KEY`, `outbox list`를 지원한다.

## 권한과 환경 경계

- [Codex 인증](https://developers.openai.com/codex/auth/)과 [Claude Code 사용 조건](https://code.claude.com/docs/en/legal-and-compliance)을 확인한다. 공식 CLI는 사용자가 따로 설치한 원본을 직접 조작하고 본인 계정으로 인증한다. 제품 내 실행에 필요한 권한과 계약은 배포자와 사용자가 확인한다. 사용할 수 없는 환경에서는 공식 클라이언트에서 작업한 결과를 직접 인계한다.
- 기존 로그인 자격 증명을 추출하거나 PC 밖으로 전송하지 않는다. 구독형 CLI로 자동 작업을 대신 실행하지 않는다. 전용 유료 API는 별도 키와 모델, 예산 및 호출 승인을 확인한다. 일반 Gemini CLI 역할은 수동 인계이며 질문 자문은 [별도 권한과 동의](consultation.md)를 거친다. 격리 검사 설정이 불완전하면 해당 검사를 중지한다.
- 자동 호출은 허용된 로컬 모델에 한정한다. 봇과 원격 기기에 CLI 입력이나 외부 결제 권한을 넘기지 않는다. 외부 공유가 제한된 자료를 로컬 역할에 연결하면 후속 전달을 제한한다. 사용자가 직접 다시 쓴 내용의 의미까지 식별하는 기능은 제공하지 않는다.
- 사용량은 제공사나 실행기가 보고한 범위에서만 확인한다. 미보고 값은 사용량 0과 구분한다. 소진 예측은 같은 구간의 유효한 표본이 있어야 표시된다. GitHub 이벤트 조회는 공개 이벤트를 대상으로 하며, 오프라인 화면과 주기적 알림은 모바일 브라우저 지원에 따라 달라진다.

## v1.19.0 로컬 빌드에서 확인한 범위

| 대상 | 확인한 동작 | 남은 확인 범위 |
|---|---|---|
| 공통 Rust 코드 | 워크스페이스 기본 시험과 별도 실행한 7개 시험, Clippy 통과. Node, Vitest, Python 검사에는 기존 시험 환경을 사용했다. | 사용자의 실제 저장소마다 다른 검사 도구와 권한 |
| Windows x64 | [배포본 시험](../../native/desktop/tests/service-smoke.py)에서 임시 프로젝트로 초안 보존, 시각적 분기, 노드와 참여 화면의 양방향 선택, 질문 응답, 리뷰 재실행, 승인·적용 후 Undo로 원본 복원, 세션 이어가기, 사용량 7개 탭, 자료 변경 시 재검토를 확인했다. | 역할 결과는 시험용으로 직접 입력했다. 실제 계정의 모델 응답과 구독 한도 갱신은 확인하지 않았다. |
| 명령줄 | Windows ConPTY에서 Tab·방향키로 질문을 선택해 답변을 작성하고 갱신 후 확인·제출했다. 입력 리디렉션, 서비스 재시작 후 접수 조회, 미접수 요청의 자동 재전송 방지도 확인했다. | Linux 장치에서의 PTY와 입력기 동작 |
| Linux x86-64 프리뷰 | 교차 빌드한 ELF 실행 파일 5개를 패키징했다. 별도로 Windows에서 Linux용 egui 화면 17개를 예제 데이터로 렌더링했다. | 실제 Linux 세션에서의 실행, 창 배치, 글꼴과 입력기. 교차 링크 시 라이브러리 검색 경로 접근과 최적화 옵션에 관한 경고가 있었다. |
| 배포 파일 | Windows ZIP과 Linux tar.gz의 SHA-256 파일 및 압축 내부에 기재된 파일별 해시를 다시 계산해 대조했다. | 배포 서명과 공개 릴리스는 별도 절차다. |

실제 휴대폰 페어링, Docker 컨테이너 실행, 조직 계정 자문 및 유료 API 전송은 이번 시험에 포함하지 않았다. 각 기능의 사용 조건은 [원격 제어](../../native/host/REMOTE.md)와 [격리 검사·외부 자문](consultation.md)에서 확인할 수 있다.
