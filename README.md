<p align="center">
  <img src="web/daydream.svg" width="104" height="104" alt="DayDream" />
</p>

<h1 align="center">DayDream</h1>
<p align="center"><strong>한국어</strong> · <a href="README.en.md">English</a> · <a href="CHANGELOG.md#english">What's new in v0.16.0</a></p>
<p align="center">Plan, code, test, and review with multiple AI agents in one Windows workspace.</p>
<p align="center"><a href="docs/workflow-continuity.md">v2.4 후속 개발 · 복구부터 역할 대화와 유료 API까지</a> · <a href="docs/implementation-16.md">이전 16개 항목</a> · <a href="docs/canvas-files.md">캔버스 파일 작업</a> · <a href="docs/review-routing.md">후보와 리뷰</a> · <a href="docs/managed-tools.md">격리 에이전트</a></p>
<p align="center"><a href="docs/owner-controls.md">PC 협업 제어와 격리 실행</a> · <a href="docs/project-recovery.md">프로젝트 정책과 복구</a> · <a href="docs/local-turns.md">로컬 모델의 도구 사용</a> · <a href="docs/collaboration-controls.md">공통 지시와 위임</a></p>
<p align="center"><a href="docs/workflow-operations.md">프로젝트 등록 · 로컬 편집 · 실행 중 질문 · 실패 분석과 재설계</a></p>
<p align="center">Windows에서 여러 AI에게 코딩과 테스트, 리뷰를 나누어 맡기는 개인용 작업 공간</p>
<p align="center"><a href="#설치">설치</a> · <a href="docs/guide.md">사용 설명서</a> · <a href="SECURITY.md">보안</a> · <a href="LICENSE">개인 비상업적 이용 조건</a></p>

![DayDream 캔버스에서 주문 배송비 계산 예제의 계획, 구현, 테스트, 검사, 리뷰를 연결한 화면](docs/canvas.png)

**0.16.0 · Windows x64**　[변경 사항과 업데이트 안내](CHANGELOG.md) · [캔버스와 참여 CLI 사용법](docs/live.md)

**[프로젝트 패널 사용법](docs/workbench.md)**　캔버스와 참여 CLI 옆에서 결정·업무, 흐름·복구, 사용량, 누적 리뷰, 시작 안내를 열 수 있습니다.

개인이 비상업적 목적으로 사용할 수 있습니다. 무료 재배포, 수정본 공개, 업무·상업 이용은 **사전 서면 허가**가 필요합니다. [전체 이용 조건](LICENSE)을 먼저 확인하세요.

## 무엇을 할 수 있나요?

- **[하네스 간 위임과 스웜](docs/workbench.md#하네스-간-위임과-스웜)**에서 여러 단계의 계획·구현·테스트 담당자를 연결합니다. 상단의 축소 트리에서 역할과 진행 상태를 보고 해당 노드와 참여 CLI로 이동합니다.
- **[사용량 대시보드](docs/workbench.md#사용량-대시보드)**에서 Codex·Claude Code의 계정 한도, Ollama 로컬 모델과 DayDream의 실행별 사용량, 비용, 35일 히트맵을 확인합니다.

- **팀별 후보 비교**와 **두 계획 병합**을 새 캔버스 초안으로 열 수 있습니다. [워크플로우 확장 안내](docs/workflow-extensions.md) · [세션과 인계](docs/session-extensions.md) · [비용 계획](docs/budget.md) · [백업 보관](docs/backup-policy.md)
- **프로젝트 검색**에서 큰 저장소를 좁혀 보고 작업할 코드와 테스트를 직접 담습니다. [파일 검색·역할별 모델 추천·실행 기록](docs/project-index.md)
- **캔버스**에서 작업 폴더와 파일을 고르고 계획, 구현, 테스트, 리뷰 노드를 연결합니다. 분기와 반복, 하위 워크플로우를 구성할 수 있습니다.
- **[CLI 분할](docs/live.md)**을 누르면 실행 중인 캔버스와 역할별 CLI를 함께 봅니다. 노드와 터미널을 양방향으로 선택하고, 직접 참여할 역할의 공식 CLI에서 지시를 입력해 결과를 채택할 수 있습니다.
- **변경 검토**에서 차이와 검사 결과를 확인합니다. 원본에 적용하려면 사용자의 별도 승인이 필요하며 영수증으로 Undo와 복구를 관리합니다.
- **개인 봇과 모바일 PWA**로 검증된 로컬 모델의 작업을 예약하고 질문과 검토 요청을 처리합니다. 원격 연결은 기본으로 꺼져 있습니다.

**모델 선택**　캔버스 노드의 **모델 찾기**와 새 실행의 **역할 배정 → 연결 확인**에서 기존 로그인과 로컬 모델을 우선합니다. 별도 키와 과금 동의가 있으면 PC 단일 실행과 PC 자문에서 유료 API를 사용할 수 있습니다. 캔버스의 계획·구현·테스트 작성·리뷰에 API를 배정하려면 [유료 역할 설정과 호출별 동의](docs/merge-paid.md)가 추가로 필요합니다. [모델 고르기](docs/guide.md#모델-고르기) · [선택형 API 설정](docs/guide.md#선택형-프론티어-api) · [v2.4 구현 현황](docs/v2.4-gaps.md)

**후속 기능**　[21개 변경 항목과 사용 조건](docs/execution-extensions.md) · [실행 계획과 분기별 재배정](docs/plan-revisions.md) · [파일 작업과 복구](docs/file-operations.md)

**실행 중 참여**　PC 라이브 스튜디오에서 다음 배정을 보류한 뒤 동료에게 질문하고, 답변을 다른 역할에 전달하거나 다음 지시 초안에 반영할 수 있습니다. [실행과 개입](docs/guide.md#라이브-스튜디오) · [Codex 개입과 선택형 API](docs/live.md) · [pytest와 Vitest 격리 설정](docs/validation.md) · [원격 알림과 키 관리](docs/remote-updates.md)

## 설치

Windows x64의 일반 NTFS 폴더에 프로젝트를 내려받아 압축을 풀거나 Git으로 복제합니다. 소스 기반 배포본이므로 다음 도구가 필요합니다.

| 항목 | 필요한 환경 |
|---|---|
| Node.js | Windows x64, 26.13.0 이상 26.x |
| 패키지 관리 | pnpm 11.25.0 |
| 시스템 도구 | 기본 경로의 Git for Windows, 64비트 PowerShell, .NET Framework 4.x의 `csc.exe` |
| AI 연결 | 사용할 공식 CLI와 본인 계정 또는 로컬 모델 서버. 모델 파일과 계정은 포함되지 않습니다. |

PowerShell에서 프로젝트 폴더로 이동한 뒤 아래 명령을 순서대로 실행하세요.

~~~powershell
.\setup.cmd --check
.\setup.cmd
.\daydream.cmd ui
~~~

첫 명령은 환경만 확인합니다. 두 번째 명령은 고정된 의존성을 설치하고 타입 검사와 연결 진단을 실행합니다. 연결 진단 시 공식 CLI가 인증 상태나 모델 목록을 조회할 수 있습니다. 설치 폴더의 **DayDream** 바로 가기 또는 **daydream.cmd**를 더블클릭해 열 수 있습니다. 터미널 화면은 `.\daydream.cmd tui`, 데몬 종료는 `.\daydream.cmd down`입니다.

## 처음 실행하기

1. **연결 상태**에서 사용할 제공자를 확인하세요. PC의 본인 계정으로 로그인한 Codex와 Claude Code, 또는 설치된 Ollama를 선택할 수 있습니다. 로컬 기본값은 `gemma4:12b`입니다. 해당 모델이 없다면 설치된 모델로 변경하세요.
2. **워크플로우 캔버스 → 새 흐름**에서 세 AI 협업 또는 Gemma 로컬 협업을 고릅니다. 처음에는 `templates\금액 계산` 폴더의 사본에서 `total.mjs`와 `total.test.mjs`를 사용하고 **제안만 받기**로 설정하는 것을 권장합니다.
3. **실행 검토**에서 외부에 전달될 코드, 모델, 호출 한도를 확인하세요. 터미널에 직접 참여할 역할은 **참여 CLI**에서 선택합니다.
4. **라이브 스튜디오 → 참여 CLI**에서 **CLI 열기 → 작업 넣기**로 내용을 검토하고 일반 입력창에서 직접 Enter를 누릅니다. 응답 JSON을 선택해 **결과 채택**으로 다음 노드에 전달합니다. 자동 호출 도중 CLI로 전환하면 기존 호출이 중단되고 새 시도가 사용량에 추가됩니다.

PC에서 개인 구독 자격을 사용하려면 해당 서비스의 이용 조건과 계정의 사용 범위를 확인하세요. 개인 봇, 자동화, 휴대폰에서 시작하는 추론은 검증된 로컬 모델로 제한합니다. 지원 연결, 원격 설정, 복구 절차는 [사용 설명서](docs/guide.md)에 있습니다.

## 이전 버전에서 옮기기

기존 작업을 마치고 이전 폴더의 `.\ac.cmd down`으로 데몬을 종료한 뒤 새 버전을 시작하세요. 기존 프로필과 레시피 형식, `AC_*` 환경 변수, `ac.cmd` 호환 명령은 유지됩니다. `live.cmd`는 기존 참여 CLI 시험용 별도 프로필을 엽니다. 사용자 데이터와 백업은 저장소에 넣지 마세요.

## 개발과 배포

~~~powershell
pnpm run typecheck
pnpm run test
node tools/release.mjs
~~~

Windows ZIP과 SHA-256 검사 파일은 `dist`에 생성됩니다. 배포 절차와 제외 파일은 [관리자 배포 안내](docs/release.md)를 참고하세요. 이 프로젝트는 로컬 데몬과 파일 접근이 필요해 GitHub Pages 정적 호스팅으로 실행할 수 없습니다.

## 이용 조건

[DayDream 개인 비상업적 이용 라이선스 1.0](LICENSE)이 적용됩니다. 개인 학습과 취미 목적의 실행, 비공개 수정, 백업은 허용합니다. 공식 저장소 링크를 공유할 수 있습니다. 이 프로젝트는 상업적 이용과 재배포가 자유로운 오픈 소스 라이선스로 제공되지 않습니다.

**Personal non-commercial use only.** Redistribution, hosted services, organizational use and commercial use require prior written permission. See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
