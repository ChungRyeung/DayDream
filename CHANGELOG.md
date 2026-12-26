# DayDream 변경 기록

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
