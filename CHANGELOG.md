# DayDream 변경 기록

## 1.19.0 · 웹과 네이티브에서 같은 워크플로우 사용 / Shared workflows across editions

[v1.19.0](https://github.com/ChungRyeung/DayDream/releases/tag/v1.19.0) · [한국어](README.md) · [English](README.en.md) · [26개 이관 항목 / Feature map](migration/native/WEB-PARITY-1.19.md)

### 한국어

Windows 네이티브, Linux 프리뷰, Windows 웹판을 **v1.19.0**으로 맞췄습니다. 웹에서 만들던 팀과 그래프를 네이티브에서 이어갈 수 있도록 15종의 기본 워크플로우를 대조했습니다. 새 PC에서는 프로젝트 경로와 권한을 다시 지정하세요.

- **작업 준비** · 웹 그래프의 설정 상속, 역할별 자료와 실행 방식을 검토합니다. 스웜에서 하위 팀을 옮기거나 여러 노드를 골라 모델과 작업 범위를 비교할 수 있습니다.
- **라이브 협업** · 노드와 참여 CLI를 양방향으로 선택합니다. 집중 화면에서 전달 기록과 대기 질문, 검토할 변경을 함께 보고 응답이나 파일 후보를 채택합니다. 프로젝트 보드의 결정은 후속 작업으로 연결됩니다.
- **검토와 복구** · 목표 테스트 결과, 후보 의존성과 줄별 의견을 확인합니다. 기존 리뷰를 남기고 일부 단계만 다시 실행하거나, 승인 후 적용한 변경을 Undo로 복원할 수 있습니다. 중단된 파일 작업은 단계별로 복구합니다.
- **다음 작업** · 스킬 버전, 훅, 역할별 기억과 컨텍스트를 관리합니다. 사용량 화면에서 모델과 회차를 추적하고, 개인 봇의 업무함과 일정 및 휴대폰에 공유할 실행을 선택합니다.
- **터미널과 도구** · 레이아웃을 이름별로 저장하고 독립 세션과 참여 세션을 구분합니다. 네이티브 TUI에서 방향키로 실행과 질문을 선택하고 접수 기록으로 중복 전송을 방지합니다. 격리 검사와 외부 자문은 필요한 환경과 권한이 있을 때 사용합니다.
- **웹판** · 라이브 화면에서 F7, F9, F10, F11로 참여자 확대, 팀 구조, 상세 패널과 CLI 분리를 제어합니다. 명령 검색에 CLI와 요청 복구 경로를 추가했습니다. Claude Code 대화형 세션을 시작할 때마다 사용 권한을 확인합니다.

**실행 환경** · Windows 네이티브와 Linux는 Rust 앱입니다. 웹 ZIP은 Windows용 소스 패키지이며 Node.js 26.13 이상 26.x x64와 pnpm 11.25.0이 필요합니다. 웹의 분리 창은 브라우저 내부에 표시됩니다. 계정별 사용 조건과 OS에 따라 사용할 수 있는 연결이 다릅니다. 이전 서비스를 종료하고 새 폴더에 압축을 푸세요. 기존 승인, 인증 정보, 터미널 세션은 다른 환경으로 복사하지 않습니다.

### English

Windows Native, Linux Preview and Web for Windows now ship together as **v1.19.0**. We compared 15 built-in workflows from the Web editor with the versions embedded in both native desktops. Rebind project paths and review permissions on each machine.

- **Plan work** · Inspect inherited settings, materials and execution modes by role. Reorganize a swarm, move subteams and compare model choices and file scopes across selected nodes.
- **Follow a run** · Select a node to find its participating terminal or select the terminal to find its node. Focus view groups handoffs, questions and changes for review. Adopt a response or candidate file and turn project decisions into follow-up tasks.
- **Review and recover** · Check target test results, candidate dependencies and inline comments. Rerun selected steps while keeping an existing review, undo an approved change or recover an interrupted batch of file operations.
- **Continue a project** · Manage skill versions, hooks, memory and context by role. Trace usage to a model and attempt. Manage bot inboxes and schedules and choose which runs to share with a phone.
- **Terminals and tools** · Save named layouts and distinguish independent sessions from participants. Navigate the native TUI with arrow keys and inspect receipts before retrying a request. Isolated checks and external advice require a configured environment and permission.
- **Web** · F7, F9, F10 and F11 control participant zoom, the swarm, the inspector and the floating CLI in the live workspace. The command palette now includes terminal and request recovery actions. Opening an interactive Claude Code session requires a fresh permission check.

**Requirements** · Windows Native and Linux use Rust. The Web ZIP is a Windows source package requiring Node.js x64 26.13 or later in the 26.x series and pnpm 11.25.0. Web floats terminals inside the browser. Available connections depend on the operating system and account permissions. Stop the previous service and extract to a new folder. Approvals, credentials and active terminals do not move between environments.

## 1.12.0 · 네이티브 작업 화면 개편 / Native workspace refresh

[v1.12.0](https://github.com/ChungRyeung/DayDream/releases/tag/v1.12.0) · [한국어 화면 안내](README.md) · [English walkthrough](README.en.md)

### 한국어

- **새 실행에서 캔버스까지** · 최근 실행을 검색하고 작업 폴더, 파일, 목표와 테스트를 지정합니다. 역할별로 모델을 고른 뒤 같은 초안을 캔버스에서 열어 노드와 연결을 조정하고 실행 전에 권한을 검토할 수 있습니다.
- **캔버스와 참여 CLI** · 노드, 연결선, 미니맵과 팀 구성을 더 쉽게 구분하도록 정리했습니다. 라이브 스튜디오에서 캔버스와 해당 실행의 CLI를 함께 보고 관심 있는 역할로 이동할 수 있습니다.
- **입력과 관리** · 검색, 선택 목록, 확인 창과 좁은 창의 배치를 다듬었습니다. Ctrl+K로 화면을 찾고 스킬, 프로젝트, 개인 봇과 자동화를 관리할 수 있습니다. 환경 설정에 언어, 테마와 분할 배치를 모았습니다.
- **사용량** · 한도와 추이, 타임라인, 역할별 토큰, 35일 히트맵, 비용과 시스템 자원 보기를 정리했습니다. 제공사에서 보내지 않은 사용량은 미상으로 표시합니다.

### English

- **From a new run to the canvas** · Search recent runs, choose a folder and files, describe the task and tests, then assign models by role. Open the same draft on the canvas to edit connections and review permissions before starting.
- **Canvas and participating CLIs** · Updated nodes, links, the minimap and team view make it easier to follow the workflow. Use Live Studio to view the graph alongside the CLIs for that run and focus on a role.
- **Controls and management** · Improved search, selection, confirmation dialogs and compact layouts. Use Ctrl+K to find screens, manage skills, projects, bots and automations, and choose language, theme and pane layout in preferences.
- **Usage** · Updated the views for limits, trends, timelines, tokens by role, the 35-day heatmap, costs and system resources. Missing provider data stays unknown.

Windows x64와 Linux x86-64 프리뷰를 제공합니다. Linux는 Windows에서 교차 빌드와 UI 렌더링을 확인했습니다. 실제 Linux 환경 실행은 확인하지 않았습니다.

Available for Windows x64 and as a Linux x86-64 preview. The Linux build was cross-compiled and its UI rendered on Windows. Live Linux testing is pending.

## 1.11.0 · Linux x86-64 프리뷰 / Linux x86-64 Preview

[Linux tar.gz](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-linux-preview-x86_64.tar.gz) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-linux-preview-x86_64.tar.gz.sha256) · [한국어](README.md#linux-설치-및-사용) · [English](README.en.md#linux-installation-and-usage)

- v1.11.0의 Rust 엔진에 Linux용 egui 화면, PTY, 프로세스 그룹, SQLite, 파일 적용과 복구 경로를 연결했습니다. [실행 안내와 격리 시험](migration/linux/README.md)을 포함합니다. Linux 실기 확인은 남아 있습니다.
- Added an x86-64 GNU/Linux preview with an egui desktop, Linux PTYs, process groups, SQLite and file recovery using the shared v1.11.0 engine. See the [build guide and isolated smoke test](migration/linux/README.md). Live Linux testing is pending.

## 1.11.0 · Windows x64 네이티브 / Windows x64 Native

공개판 v1.0.0 이후 데스크톱 화면과 실행 엔진을 Rust로 전환했습니다. [네이티브 ZIP](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-native-windows-x64.zip)은 Node.js 없이 실행되며 이번 빌드는 코드 서명이 없습니다. 기존 브라우저 사용자는 [웹 브랜치](https://github.com/ChungRyeung/DayDream/tree/web)와 [웹 v1.0.0](https://github.com/ChungRyeung/DayDream/releases/tag/v1.0.0)을 계속 사용할 수 있습니다. 설치 폴더를 분리하고, 같은 프로필의 서비스를 전환하기 전에 종료하세요.

Since public v1.0.0, the Windows desktop and execution engine have moved to Rust. The [native ZIP](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-native-windows-x64.zip) runs without Node.js. This build is unsigned. Browser users can keep the [web branch](https://github.com/ChungRyeung/DayDream/tree/web) and [Web v1.0.0](https://github.com/ChungRyeung/DayDream/releases/tag/v1.0.0). Use separate folders and stop the service before switching a shared profile.

[18개 항목과 시험 범위](migration/native/PARITY-1.11.md) · [배포 안내](migration/native/RELEASE.md) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.11.0/DayDream-1.11.0-native-windows-x64.zip.sha256)

- 변경된 그래프의 연결 정보를 재사용하고 화면 밖 배선을 건너뜁니다. 서명 옵션, 체크섬을 확인하는 버전 전환·복귀 도구와 한영 사용 안내를 추가했습니다.
- The renderer reuses connection indexes and skips off-screen wires. Packaging adds optional signing, checksum-verified version switching and rollback. Both guides now show the native UI.

### 1.10.0 · 기기와 자동화 / Devices and automations

- 기기별로 실행과 봇을 선택하고 권한을 철회할 수 있습니다. 이전한 규칙의 조건을 검토하고 다시 승인합니다.
- Share selected runs and bots with each device, revoke one device independently, and review imported schedules before enabling them.

### 1.9.0 · 확장과 연동 / Extensions and integrations

- 공개 릴리스 수동 조회, 확장별 활성화와 매니페스트 확인, 인증된 PC에서의 HTTP 이벤트 이어받기와 실행 제어를 추가했습니다.
- Check public releases on demand, review and toggle extensions, resume event streams and control runs through authenticated local routes.

### 1.8.0 · 복구와 사용량 / Recovery and usage

- 중단 지점을 검토하고 재시도를 준비합니다. 폴더 생성과 초안 경로 갱신, 역할별 단가와 정산, 통계 자동 갱신과 간트 이력 탐색을 지원합니다.
- Inspect interrupted steps before retrying, create folders, relink draft paths, reconcile costs by run, and navigate paged usage history with automatic refresh.

### 1.7.0 · 캔버스와 참여 CLI / Canvas and participating terminals

- HTML판에 맞춰 카드와 배선, 속성 패널을 조정했습니다. 캔버스와 실제 실행 간 역할 선택, 터미널 배치, 스웜 필터와 접기, 언어·테마 저장을 지원합니다.
- Cards, wires and the inspector follow the HTML layout. Return to the same participating terminal from its node, arrange terminals, filter or collapse teams, and save language and theme preferences.

## 1.6.0 · 로컬 Windows 빌드

- 라이브 실행 그래프 확대·이동, 배선의 입출력 표시, 접은 도구 모음과 역할 목록 페이지 이동을 지원합니다.
- 사용량, 계정 한도, PC 자원과 역할별 비용 계획을 네이티브 화면에서 확인합니다.
- 원본 파일 작업과 이동 경로의 승인·Undo를 보완했습니다. PC 전용 HTTP 제어와 플러그인 문서·훅 등록을 추가했습니다.
- Added zoom and port labels in live workflows, dashboard tabs, Windows metrics, run budgets, paired move review and Undo, and limited PC controls. [Scope and compatibility](migration/native/PARITY-1.6.md)

## 1.5.0 · 로컬 Windows 빌드

- 기존 HTML 편집기의 도구 모음, 테마와 설정 패널에 맞춰 화면을 조정하고, 양방향 포트 연결과 연결선 편집, 다중 선택 복제, 패널 접기를 추가했습니다.
- 실제 참여 CLI와 실행 전 역할을 같은 화면에 표시합니다. 기존 분기·내장 흐름 가져오기와 로컬 PC의 일부 읽기 전용 조회 경로를 지원합니다.
- 설치된 스킬 문서 탐색과 승인, 프로젝트별 직접 API 누적 예산, 파일 일괄 이동, 다중 회귀 검사를 추가했습니다.
- Updated the Windows editor and live terminal grid. Added two-way wiring, multi-select copy, legacy branch imports, skill discovery, optional project API budgets, batch moves and multi-case regression checks. [Scope and limitations](migration/native/PARITY-1.5.md)

## 1.4.0 · 로컬 Windows 빌드

- 웹판의 노드 색상과 포트, 곡선 배선, 미니맵, 상단 도구 모음과 노드 카드 배치를 네이티브 화면에 반영했습니다.
- 고급 조건, 반복, 병렬 팀, 검사 재시도, 후보 비교와 하위 흐름을 캔버스에서 구성하고 실행할 수 있습니다.
- 팀 배정과 인계, 같은 실행의 Claude 대화 재개, 프로젝트 바로가기, 설정 버전, 모델 비교, 파일별 검토와 부분 Undo를 추가했습니다.
- The native desktop now offers a visual workflow editor, reusable subflows and settings, a connected live team view, per-file review and partial Undo. See the [migration notes](migration/native/PARITY-1.4.md) for scope and limits.

## 1.1.0 · Rust 기본 작업실과 Windows 배포본

- 기본 네이티브 캔버스에서 전체 작업실로 프로젝트와 초안을 연결합니다.
- 기존 사용자 DB와 소유권을 검증하고 백업 후 원래 위치에서 전환합니다.
- 전체 작업실은 Windows ZIP에 포함된 호환 런타임을 사용합니다.
- [Changes and migration / 한영 안내](migration/m9/changes.md)

## 1.0.0 · 캔버스와 참여 CLI, 변경 검토와 복구

[한영 변경 안내와 알려진 제약](docs/release-candidate.md) · [출시 준비표](docs/v1-readiness.md)

### 실행 대체와 비교, 회차별 작업 관리

- [추가 개발 1~12](docs/design-gap-review.md)에 따라 설치 버전의 판독 호환성과 복구 기록을 대조하고 이동·바이너리 작업의 잠금 처리를 통일했습니다.
- 승인 대기 중 캔버스 재실행에서 대체와 독립 비교를 구분합니다. 공통 지시가 있는 PC 실행은 수신 범위를 대조한 뒤 일부 결과를 재사용할 수 있습니다.
- 로컬 역할의 도구 설정을 유지하고, 휴대폰에서 재실행할 대상을 사전에 확인하며, TUI에서 다른 기기의 결정과 기한 변경을 반영합니다.
- 여섯 탭에서 같은 회차를 추적합니다. 호출 목적별 집계와 다중 노드 비교를 추가하고 작은 화면의 글자와 조작부 크기를 조정했습니다.

### 승인·복구와 회차별 협업

- [후속 개발 1~9](docs/design-gap-review.md)에 따라 실제 수신자와 검사 범위에 승인을 연결하고, 기기별 허용 범위와 다른 기기에서 처리된 결정을 반영했습니다.
- 파일 쓰기 중단과 이전 중 개별 파일·묶음 복구, 검사 중 지시 변경과 공통 지시 재계획을 추가했습니다.
- 캔버스와 참여 CLI, 사용량을 실행 회차로 연결했습니다. 통합 후보의 줄별 메모에 작성자 지정, 해결과 다시 열기를 추가했습니다.

### v2.4 설계 재대조

- 승인 대기 중 다른 기기의 처리, 공유 철회 후 재공개, 스킬·자료 회수 뒤 이전 분기와 예약 지시를 구분합니다.
- 파일 교체와 복원 근거를 보완하고 PC·TUI·휴대폰에 변경 묶음 선택과 부분 Undo를 연결했습니다.
- 응답함에서 연결된 질문을 열고 담당자별 변경·시간·사용량을 볼 수 있습니다. 캔버스에서 영역 선택, 내부 배선 복제, 묶음 이동과 키보드 메뉴를 지원합니다.
- [우선순위별 근거와 제한](docs/design-gap-review.md)에 아직 실기 판정이 필요한 범위를 구분했습니다. 실기 인수 시험은 별도로 기록합니다.

### 설치와 작업 환경

- 실행 직전에 제공자별 참여 역할과 연결 입력을 선택·확인할 수 있습니다. 대괄호 키로 역할을 탐색하고 F6으로 노드와 CLI 카드를 오갑니다.
- 설치본 선택·직전 버전 바로 가기 복귀, 드라이브별 필요 공간 확인, 휴대폰의 미확인 접수 내역, 터미널별 출력 처리 제한을 추가했습니다.
- 사용량 출처와 관측 시점, 개별 한도 조회, 검사기 설정, 자동화 일괄 중지와 재개 범위를 표시합니다.
- 기존 결함 보고서 4개를 동등한 조건으로 비교하는 도구와 파일 목록을 포함한 후보 패키지 생성 옵션을 추가했습니다.

- 적용·복구·Undo 중 백업이 바뀌면 쓰기를 멈추고, 중단 전후의 요청 결과를 각각 보존합니다.
- 자동 실행에서 인계한 CLI의 화면 복원과 입력 순서를 맞추고 여러 터미널의 갱신 지연을 줄였습니다.
- PC 실행 기록은 변경분을 받아 갱신하고 연결 복구 시 목록을 동기화합니다. PC와 모바일에서 결정 기한을 확인하고, 휴대폰으로 복귀할 때 기기 권한을 다시 확인합니다.
- Windows에서 설치 구성 파일 누락을 검사하고 사용자가 변경했거나 추가한 파일이 있는 버전의 자동 제거를 중단합니다.

### v1.0.0 in English

- Compare selected nodes and follow a single attempt across the canvas, participating CLI and usage history. Inspect earlier attempts in read-only mode.
- Keep the original approval open for comparison or replace it with a partial rerun. Local retries retain tool limits. Shared instructions require matching recipients and permissions.
- Review and undo selected groups of changes from the desktop, terminal or phone. Preview the roles and data before retrying on mobile. Other devices see expired or completed decisions.
- Separate calls by purpose, retry and follow-up. Check available storage before writes and recover interrupted work. Switch between compatible Windows installations.

Read the [English release notes](docs/release-candidate.md#english) and [outstanding acceptance checks](docs/v1-readiness.md#english-summary).

## 0.24.0 · 통합 작업 화면과 프로젝트 관리

[English overview](#english-overview) · [PC 작업 순서](docs/desktop-24.md)

이번 소스에는 0.17부터 0.24까지의 개발 범위가 함께 들어 있습니다.

| 단계 | 사용 방법 |
|---|---|
| 0.17 | [참여 CLI](docs/live-17.md)에서 창을 고정하거나 분리하고, 개입 요청과 최근 전달 내역을 따라갑니다. 결과 채택 시 터미널 화면의 변경안 후보를 확인합니다. |
| 0.18 | 스웜의 하위 팀별 진행과 토큰, 파일 중복과 대체 모델을 확인하고 역할별 모델 구성을 저장합니다. |
| 0.19 | [프로젝트 작업 공간](docs/project-workspace.md)에 팀과 실행 위치를 기억하고 파일 편집을 승인·백업·Undo 절차로 보냅니다. 브랜치와 작업 트리, 결정과 기억, 요약 전후를 비교합니다. |
| 0.20 | [사용량 분석](docs/usage-planning.md)에서 역할별 성과와 소진 전망, 프로젝트별 일·주·월간 기록과 실행 전 예상치를 확인하고 직접 모델을 선택합니다. |
| 0.21 | 개인 봇에 목표와 완료 조건을 기록하고 작업 순서, 배정, 보류와 반복 이력을 관리합니다. |
| 0.22 | 명령 팔레트와 단축키로 이동합니다. 경계를 끌어 배치를 조절하고 이름을 붙여 저장합니다. |
| 0.23 | [Windows 사용자별 설치](docs/windows-install.md)와 준비물 진단을 제공합니다. GitHub 버전 조회는 PC에서 사용자가 요청할 때만 진행합니다. |
| 0.24 | PC와 [모바일](docs/mobile-24.md)의 주요 메뉴를 한국어·영어로 전환하고, 휴대폰에서 공유된 역할과 토큰, 최종 변경 요약을 확인합니다. |

### English overview

This source version brings the 0.17–0.24 roadmap together. Use **Ctrl+K** for commands, saved layouts and language selection. Select a node or participating terminal to follow the same role, inspect handoffs, and review a detected response before adopting it. The swarm shows subgroup progress, reported tokens and overlapping file assignments.

The project workspace connects file edits to review, backup and Undo. It also tracks team versions, Git branches, worktrees, memory and run selection. The usage dashboard compares outcomes, forecasts and model alternatives. Personal bots now have goal queues and recurring task history. A per-user Windows installer, explicit update checks and a bilingual mobile view for shared runs round out the changes.

The installer relies on existing runtimes. Some advanced messages are still in Korean. Providers, account access and mobile visibility remain subject to the existing permissions.

## 0.16.0 · 에이전트 스웜, 사용량 대시보드와 프로젝트 패널

[English release notes](#english) · [English setup guide](README.en.md)

0.12.0부터 0.16.0까지의 개발 항목을 하나의 버전에 통합했습니다. [사용 순서와 제한](docs/workbench.md)을 확인하세요.

**에이전트 스웜**은 계획 담당 한 명이 미리 연결한 하위 역할 1~8명에게 각각 다른 일을 맡깁니다. 하위 계획 담당을 연결해 여러 층으로 구성하고, 전체 캔버스를 펼치지 않고도 위임 구조와 진행 상태를 볼 수 있습니다. `.\daydream.cmd ui --swarm`으로 예시 초안을 엽니다.

**사용량 대시보드**에서 Codex와 Claude Code가 보고하는 계정 한도와 이 PC에서 DayDream이 기록한 호출을 구분합니다. Ollama는 로컬 사용량을 표시합니다. 타임라인, 토큰 매트릭스, 35일 히트맵, 텔레메트리에서 호출을 찾아 해당 워크플로우로 돌아갈 수 있습니다. `.\daydream.cmd ui --usage`로 엽니다.

- **0.12.0**　분할한 구현 역할별로 참고 변경안을 보낼 대상을 고릅니다. 역할별로 실제 준비한 변경안의 출처를 표시합니다. 결정과 연결된 질문을 관리하고 캐시 미보고를 0과 구분합니다.
- **0.13.0**　작업 카드의 선행 조건을 판정하고 실행 전에 다시 확인합니다. 원래 실행과 부분 재실행을 따라가며 재사용한 역할의 출처를 엽니다.
- **0.14.0**　노드와 참여 CLI에서 역할별 사용량을 열 수 있습니다. 문맥 추정, 기간별 호출과 비용, 캐시, 제공자가 보고한 한도와 알림을 구분합니다.
- **0.15.0**　PC에서 로컬 동료에게 읽기 전용 조사를 나눠 맡기고 누락된 응답을 확인합니다. 여러 실행의 변경을 비교하고 터미널의 입력·제출·채택·보관 상태를 확인합니다.
- **0.16.0**　폴더, 역할과 진행 상황에 맞춰 다음 조작을 안내합니다. 프로젝트 패널을 분할 화면 옆에 고정하거나 크기를 바꿀 수 있습니다.

### English

DayDream v0.16.0 brings together the work since v0.11.0. [Installation and first workflow](README.en.md#installation)

- **Delegate across agents.** A planner assigns a separate task to each of 1–8 connected roles. Nest planners, separate the files assigned to parallel writers, and follow progress in the compact swarm view. Open a draft with `.\daydream.cmd ui --swarm`. Automated Gemini CLI roles require an eligible organizational connection. Personal accounts can import assignments manually.
- **Track usage.** Open `.\daydream.cmd ui --usage` to see Codex and Claude Code limits when reported. Explore DayDream activity on this PC, including Ollama, in a timeline, token matrix, 35-day heatmap, and detailed breakdown. Return to the workflow behind a call. Missing data stays unknown and estimated costs may differ from your bill.
- **Coordinate work.** Link questions to decisions, check task dependencies before starting, and choose which roles receive reference changes. Pin or resize the project panel next to the canvas and participating terminals.
- **Inspect results.** Follow reused results back to their original run, compare changes across runs, and see which local teammates have responded to read-only research requests. Track terminal input, submission, acceptance, and archiving separately.

## 0.11.0 · 캔버스와 참여 CLI

실행 중인 캔버스에서 **CLI 분할**을 누르면 그래프와 역할별 창을 한 화면에서 볼 수 있습니다. 테스트 노드를 고르면 테스트 담당자의 창이 강조되고, 구현 터미널을 고르면 캔버스도 구현 노드로 이동합니다.

### 실행 중 확인과 개입

- **작업 이어가기**　집중 화면의 작업 폴더, 목표, 파일과 역할을 캔버스 초안으로 가져올 수 있습니다. 다른 실행으로 이동했다가 돌아오면 이전에 선택한 노드와 화면 위치를 복원합니다.
- **참여 CLI**　실행 검토에서 직접 조작할 역할을 예약하고, 해당 역할 차례에 **CLI 열기 → 작업 넣기**를 선택하세요. 입력 준비와 Enter 제출을 구분합니다. 결과 채택, 독립 리뷰, 원본 적용 승인은 각각 별도로 진행합니다.
- **실시간 기록**　노드와 협업 기록에서 같은 시도의 전달 내역을 확인할 수 있습니다. **변경**과 **기록·검사**를 열면 선택한 역할의 코드 차이와 검사 결과가 캔버스 아래에 표시됩니다.
- **재연결**　새로고침 전에 **CLI 유지 · 5분**을 누르면 같은 탭에서 보관한 프로세스에 다시 연결할 수 있습니다. 자동 실행 중 **CLI 전환**을 선택하면 미완료 응답을 버리고 새 호출 한 번을 사용합니다. 독립 CLI는 워크플로우 결과에 영향을 주지 않습니다.

### 협업과 프로젝트 관리

- 여러 계획을 병합하고 구현·테스트 후보를 비교할 수 있습니다. 파일별 회귀 조건이나 새 테스트 모듈이 바뀌면 영향을 받는 역할을 다시 실행합니다.
- 프로젝트와 역할별로 모델, 스킬, 훅, 컨텍스트 상속을 관리합니다. 모델을 직접 바꾸면 이전 모델에만 해당하는 옵션을 정리합니다.
- 선택형 유료 API를 PC 캔버스에서 사용하려면 별도 키와 비용 계획을 설정하고 호출별로 동의해야 합니다. 기존 CLI 로그인은 API 인증에 사용하지 않습니다.
- 터미널 대시보드에서 역할별 연결 상태를 보고, 지원되는 캔버스 질문에 답한 뒤 후속 실행 계획을 검토할 수 있습니다.

### 수정한 문제

- 파일 길이만 달라져도 일부 자동화가 멈추던 문제와 모바일 홈의 중복 제거로 봇 상세의 대기 건수가 달라지던 문제를 수정했습니다. 파일 접근과 기밀 정보 검사는 매번 수행합니다.
- 세션 기억의 출처를 추적해 파생 실행의 원격 공개 범위를 제한합니다. 필수 훅을 건너뛰거나 이전 호출의 제어 요청이 새 시도에 적용되지 않도록 했습니다.
- 후보 선택 직후 승인 준비가 거부되던 문제를 수정했습니다. Git 작업본 정리, 프로필 복구, 중단된 적용·Undo와 PC 요청 재전송 처리를 보완했습니다.
- 데몬의 직접 의존성을 바로잡고, 배포 전에 누락된 모듈과 웹 자산을 검사합니다.

### 0.10.0에서 업데이트하기

진행 중인 작업을 마치고 이전 폴더에서 `.\daydream.cmd down`을 실행하세요. 새 버전을 별도 NTFS 폴더에 풀고 [설치 순서](README.md#설치)를 따르세요. 기존 프로필과 레시피는 유지됩니다. 일부 봇과 자동화는 권한 범위를 다시 검토하고 승인해야 할 수 있습니다.

[분할 화면 사용법](docs/live.md) · [프로젝트 정책과 복구](docs/project-recovery.md) · [모델별 비용과 동의](docs/merge-paid.md) · [보안 안내](SECURITY.md)
