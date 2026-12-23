<p align="center">
  <img src="web/daydream.svg" width="104" height="104" alt="DayDream" />
</p>

<h1 align="center">DayDream</h1>
<p align="center">Windows에서 여러 AI에게 코딩과 테스트, 리뷰를 나누어 맡기는 개인용 작업 공간</p>
<p align="center"><a href="#설치">설치</a> · <a href="docs/guide.md">사용 설명서</a> · <a href="SECURITY.md">보안</a> · <a href="LICENSE">개인 비상업적 이용 조건</a></p>

![DayDream 캔버스에서 주문 배송비 계산 예제의 계획, 구현, 테스트, 검사, 리뷰를 연결한 화면](docs/canvas.png)

**0.10.0 · Windows x64**　개인이 비상업적 목적으로 사용할 수 있습니다. 무료 재배포, 수정본 공개, 업무·상업 이용은 **사전 서면 허가**가 필요합니다. [전체 이용 조건](LICENSE)을 먼저 확인하세요.

## 무엇을 할 수 있나요?

- **캔버스**에서 작업 폴더와 파일을 고르고 계획, 구현, 테스트, 리뷰 노드를 연결합니다. 분기와 반복, 하위 워크플로우를 구성할 수 있습니다.
- **라이브 스튜디오**에서 역할별 실행과 결과 전달을 확인합니다. PC에서 직접 선택한 역할은 공식 CLI로 열어 추가 지시를 입력하고 결과를 채택할 수 있습니다.
- **변경 검토**에서 차이와 검사 결과를 확인합니다. 원본에 적용하려면 사용자의 별도 승인이 필요하며 영수증으로 Undo와 복구를 관리합니다.
- **개인 봇과 모바일 PWA**로 검증된 로컬 모델의 작업을 예약하고 질문과 검토 요청을 처리합니다. 원격 연결은 기본으로 꺼져 있습니다.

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
