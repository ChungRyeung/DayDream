# DayDream · v1.0.0 릴리스 노트 · Release notes

[Windows x64 다운로드](https://github.com/ChungRyeung/DayDream/releases/tag/v1.0.0) · [English](#english) · [v0.24.0 → v1.0.0](https://github.com/ChungRyeung/DayDream/compare/v0.24.0...v1.0.0)

## 한국어

[설계서 대조와 지원 범위](design-gap-review.md)에서 v1.0.0의 주요 변경 사항과 단축키를 확인할 수 있습니다. PC와 터미널, 휴대폰에서 팀 후보의 변경 묶음을 검토하고 복원 범위를 선택할 수 있습니다. 다른 기기가 처리한 요청은 다시 열어야 합니다. 자료 회수는 관련 분기와 예약 지시에도 적용됩니다.

검사와 자료 전달을 허용하기 전에 수신 역할과 회차를 확인하세요. 워크플로우의 유료 API 노드는 PC 앱에서만 승인합니다. 파일 쓰기 중단을 요청하면 진행 중인 작업의 결과를 확인하고 필요할 때 복구를 안내합니다. 이전이 중단된 경우에는 개별 파일과 묶음을 순서대로 복구합니다.

검사 중 지시를 변경하거나 공통 지시의 수신자를 다시 골라 새 초안을 만들 수 있습니다. 사용량 기록에서 캔버스와 참여 CLI의 해당 회차로 이동할 수 있습니다. 과거 회차는 저장된 이벤트만 보여 줍니다. 통합 후보의 줄별 의견은 담당 작성자에게 연결되고 해결하거나 다시 열 수 있습니다.

승인 대기 중 부분 재실행에서는 기존 검토를 닫을지 독립 비교용으로 남길지 선택합니다. PC에서 공통 지시가 있는 실행의 입력과 권한을 다시 대조하고, 로컬 역할은 기존 도구 한도를 유지합니다. 휴대폰에서는 전송 전 역할과 파일 목록을 검토합니다. 유료 API 노드를 포함한 그래프는 휴대폰에 공유되지 않습니다.

여섯 상세 탭에서 같은 회차를 보고, 초안에서는 여러 노드의 설정을 비교합니다. 호출 목적·재시도·추가 호출을 구분하고 TUI 확인창에서 남은 철회 시간을 보여 줍니다. Windows 버전 전환과 복구 절차에도 독립 코드 작업과 호환성 대조를 추가했습니다.

### 달라진 사용 흐름

1. **세 AI 협업**에서 작업 폴더와 파일을 고릅니다. 실행 검토에서 Codex와 Claude Code를 함께 선택하고 Ollama에 계획을 맡길 수 있습니다. 역할마다 연결된 입력과 직접 참여 여부를 확인합니다. 본인의 CLI 계정과 로컬 모델은 PC에서 별도로 준비합니다.
2. **캔버스와 터미널**에서 대괄호 키로 담당 역할을 바꾸고 F6으로 노드와 참여 카드를 오갑니다. CLI 입력란을 사용할 때는 키 입력이 CLI로 전달됩니다. 화면 복원 중에는 입력을 보류하며, 잘린 응답은 직접 확인해 선택합니다.
3. **변경 검토**에서 검사와 리뷰를 확인하고 원본 적용을 승인합니다. 적용과 Undo 전에 작업 폴더, 프로필, 소유권 기록에 필요한 저장 공간을 계산합니다. 쓰기 도중 잠금이나 중단이 발생하면 영수증과 원본을 대조한 뒤 [복구 안내](project-recovery.md)를 따르세요.
4. **휴대폰**에서 미확인 요청의 접수 여부를 확인할 수 있습니다. PC 접수는 적용 완료를 의미하지 않습니다. 현재 기기의 권한이 유지되는 범위에서 최근 7일간 최대 24건을 표시합니다. 앱을 숨기면 미제출 입력이 지워집니다.
5. **사용량과 자동화**에서 제공자별 한도 출처와 관측 시각, 로컬 기록과 추정 비용을 구분합니다. 캔버스 자동화 일괄 중지는 개인 봇이나 이미 시작된 실행을 취소하지 않습니다. [자동화 범위](workflow-operations.md)를 참고하세요.

### 설치와 이전

- Windows x64, Node.js 26.13 이상 26.x, pnpm 11.25.0, Git for Windows 등 [설치 조건](windows-install.md)을 확인합니다.
- `install-daydream.cmd --versions`로 설치본을 표시합니다. `--switch`로 실행할 버전을 선택하고 `--rollback`으로 직전 선택에 돌아갑니다. 이 동작은 시작 메뉴 바로 가기를 변경합니다. 데이터베이스나 사용자 파일을 과거 상태로 덮어쓰지 않습니다.
- 기존 v0.24.0 설치 표식에는 파일 해시가 없습니다. 표시되는 경고를 읽고 원래 배포본의 출처를 확인하세요. 복구가 끝나기 전까지 이전 설치본과 프로필을 보존합니다.

### 지원 범위와 제약

| 경로 | 이용 범위 |
|---|---|
| 로그인 CLI | 본인 PC에서 제공자가 허용하는 계정과 기능을 사용합니다. 자동 호출과 사용자가 직접 조작하는 터미널을 구분합니다. |
| 로컬 모델 | Ollama·LM Studio는 설치와 로딩 상태에 따라 달라집니다. 예약·봇·모바일 신규 호출은 로컬 추론 제한을 따릅니다. |
| 선택 API | 별도 자격과 과금 동의가 필요합니다. 로그인 실패를 이유로 유료 API를 대신 호출하지 않습니다. |
| 외부 도구 | 기존 실행기 및 대상별 설정이 필요합니다. 설정 표시만으로 자격·플러그인·실행 가능 여부가 확정되지 않습니다. |

개인 비상업적 사용 조건은 [라이선스](../LICENSE)에서 확인하세요. [출시 준비표](v1-readiness.md)에는 실기와 인수 판정이 남은 범위가 정리돼 있습니다.

## English

**DayDream v1.0.0 for Windows x64** builds on v0.24.0. The ZIP contains source files and setup scripts. Extract it to a new NTFS folder, run `.\install-daydream.cmd --check`, then run `.\install-daydream.cmd`. Real-device, provider and recovery acceptance checks remain open.

Review the recipients and their attempts before authorizing a check or transfer. Only the desktop app can approve a paid API node in a workflow. A safe stop waits for the current file operation to settle. Interrupted migrations can resume recovery with individual files first, followed by their groups.

Revise instructions during checks or choose the recipients of shared instructions for a fresh draft. Usage records distinguish reserved calls from dispatches and link to the corresponding canvas and CLI attempt. Historical views display retained events only. Assign comments on integrated changes to an author, resolve them or reopen them.

Choose whether a partial rerun replaces an approval pending on the PC or starts an independent comparison. DayDream checks shared instructions and recipients before reusing results and preserves local tool limits on retry. Phones preview the roles and files before retrying. Graphs with paid API nodes remain private to the PC.

Inspect an attempt across all six tabs or compare multiple nodes in a draft. Usage reports distinguish call purposes, retries and follow-ups. Terminal confirmations display time left to withdraw a decision. The Windows version selector checks profile compatibility, and recovery covers standalone code operations during migration.

### Changes

- Review a candidate’s required and excluded files before preparing the final changes. In the terminal dashboard, select a team candidate and press Ctrl+B followed by G to choose groups. For partial Undo, press Ctrl+B followed by Z and enter the last six receipt characters, a space and the group numbers. The phone also supports group selection. Conflict resolution stays on the PC.
- Reopen a confirmation if another device acts first. Sharing the same workflow again invalidates requests from the previous publication. Session revocation also affects dependent branches and queued instructions. Existing provider records and backup copies are retained.
- On the canvas, Shift+drag selects a region. Ctrl+D duplicates selected nodes and their internal wires. Right-click a node or press Shift+F10 for node actions. The PC inspector can show one changed file at a time. The approval window retains the full final diff.

- Select assigned Codex and Claude Code roles together in the launch preview. Keep planning on Ollama or select eligible local roles for direct participation. The preview shows incoming connections. Each selection lasts for one run.
- With focus on a canvas node or a live card, use the bracket keys to select roles and F6 to switch panes. Terminal input is excluded from these shortcuts. Output processing is bounded per pane. If retained output is incomplete, select or paste the response manually.
- Review the checks and required reviews before approving a change. Apply and Undo estimate space on the project, profile and ownership volumes. If a write is interrupted, keep the original files, backups and receipts until recovery is resolved.
- The phone can retrieve up to 24 unacknowledged requests from the last seven days under its current permissions. A receipt means the PC accepted the request. Check the resulting state before taking further action. Hiding the app clears unsent input.
- Usage cards distinguish provider limits, observation times, local activity and estimated costs. Pausing all canvas rules does not stop personal bots or previously dispatched work.

### Installation and limitations

Use the [Windows guide](windows-install.md) for prerequisites and per-user installation. The version switcher and rollback command change the Start menu selection. They do not downgrade the database or restore project files. Keep the previous installation and profile until recovery is complete. The v0.24.0 installer did not record file hashes. If an existing profile cannot be read safely, the version switcher keeps the current selection.

Use your own supported CLI logins and locally installed models. Scheduled jobs, personal bots and new phone requests remain subject to local inference restrictions. Optional paid APIs require separate setup and consent. Availability depends on provider access, model support and local configuration. See [release readiness](v1-readiness.md#english-summary) and the [personal, non-commercial license](../LICENSE).
