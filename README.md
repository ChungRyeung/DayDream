<p align="center">
  <img src="web/daydream.svg" width="96" height="96" alt="DayDream" />
</p>

<h1 align="center">DayDream · v1.19.0</h1>

<p align="center"><strong>한국어</strong> · <a href="README.en.md">English</a> · <a href="CHANGELOG.md">변경 기록</a></p>
<p align="center">여러 AI에게 코딩과 테스트, 리뷰를 나눠 맡기고 실제 터미널에서 함께 작업하는 앱</p>

[English](README.en.md) · [Linux 설치 및 사용](#linux-설치-및-사용) · [Windows 시작하기](#시작하기) · [네이티브 사용 안내](migration/native/portable.md) · [이전 HTML 사용 안내](docs/legacy.md)

## 버전 선택

| 플랫폼 및 버전 | 다운로드 | 실행 방법 |
|---|---|---|
| **Windows x64 네이티브 v1.19.0** · [main](https://github.com/ChungRyeung/DayDream/tree/main) | [Windows ZIP](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-native-windows-x64.zip) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-native-windows-x64.zip.sha256) | ZIP 전체를 풀고 `DayDream.exe` 실행 |
| **Linux x86-64 프리뷰 v1.19.0** | [Linux tar.gz](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-linux-preview-x86_64.tar.gz) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-linux-preview-x86_64.tar.gz.sha256) | [해시 확인 및 압축 해제](#linux-설치-및-사용) 후 `./daydream` 실행 |
| **Windows 웹 v1.19.0** · [web](https://github.com/ChungRyeung/DayDream/tree/web) | [웹 ZIP](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-web-windows-x64.zip) · [SHA-256](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-web-windows-x64.zip.sha256) | [설치 안내](https://github.com/ChungRyeung/DayDream/blob/web/README.md#설치)에 따라 Node.js와 pnpm을 준비한 뒤 `daydream.cmd ui` 실행 |

세 판은 같은 버전으로 배포하며 웹 워크플로우 템플릿 15종을 공유합니다. 웹판은 Windows PC에서 Node.js 26.13 이상 26.x x64와 pnpm 11.25.0을 사용합니다. Windows와 Linux 네이티브 앱은 Node.js 없이 실행됩니다. 판마다 설치 폴더와 프로필을 분리하고 이전 서비스를 종료한 뒤 전환하세요. 그래프를 옮길 때는 작업 폴더, 모델, 권한을 다시 확인하세요.

## 실행 중인 팀 따라가기

**Alt+3**으로 라이브 스튜디오를 열고 담당 역할을 선택하면 해당 노드와 참여 패널이 함께 강조됩니다. **Alt+5**로 집중 화면을 열면 질문과 검토 순서도 함께 볼 수 있습니다. 아래는 쿠폰 할인 예제에서 계획을 수동으로 전달하고 구현을 시작하기 직전의 모습입니다. 실제 제공사 계정은 사용하지 않았습니다.

![Windows 집중 화면에서 선택한 구현 노드, 역할별 진행 상황과 검토 순서](docs/screenshots/v119-windows-focus.png)

**F7**은 선택한 참여자 확대, **F9**는 팀 구조, **F10**은 상세 패널 확대, **F11**은 CLI 분리입니다. 웹에서는 작업실 안에 CLI가 떠 있는 창으로 열립니다. 브라우저가 기능 키를 먼저 처리하면 화면 버튼을 사용하세요. **Ctrl+K**로 명령을 찾거나 저장한 배치를 불러올 수 있습니다.

[라이브 스튜디오 예시](docs/screenshots/v119-windows-live.png) · [26개 기능의 조작 경로와 소스](migration/native/WEB-PARITY-1.19.md) · [변경 기록](CHANGELOG.md)

## v1.19.0의 새 실행 화면

프로젝트를 지정하지 않고 열면 **새 실행**에서 바로 작업을 준비할 수 있습니다. 왼쪽에서 이전 실행을 찾고, 가운데에 작업 폴더·파일·지시를 입력한 뒤 오른쪽 카드에서 역할별 모델을 정하세요. **캔버스**를 열면 같은 초안의 노드와 연결을 편집할 수 있습니다.

![Windows 새 실행 화면의 최근 실행 목록, 작업 입력란과 역할 카드](docs/screenshots/v119-windows-home.png)

[첫 워크플로우](#첫-워크플로우) · [캔버스와 참여 CLI](#캔버스와-참여-cli) · [사용량과 예산](#사용량과-예산) · [설정과 관리](#설정과-관리)

## 시작하기

[v1.19.0 릴리스](https://github.com/ChungRyeung/DayDream/releases/tag/v1.19.0)에서 Windows ZIP과 해당 `.sha256` 파일을 같은 폴더에 받으세요. 이 빌드에는 코드 서명이 없습니다. 다운로드한 폴더에서 PowerShell로 아래 두 값을 비교하세요.

```powershell
(Get-FileHash -Algorithm SHA256 -LiteralPath .\DayDream-1.19.0-native-windows-x64.zip).Hash
(Get-Content -LiteralPath .\DayDream-1.19.0-native-windows-x64.zip.sha256).Split(' ')[0]
```

대소문자를 제외한 두 값이 일치하면 ZIP 전체를 새 폴더에 풀고 **DayDream.exe**를 실행하세요. 앱 자체에는 Node.js, Electron이나 WebView가 필요하지 않습니다. 선택한 제공사 CLI와 외부 검사기는 자체 실행 환경이 필요할 수 있습니다.

## Linux 설치 및 사용

**GNU/Linux x86-64 프리뷰**는 Windows판의 Rust 엔진에 egui 캔버스와 Linux 가상 터미널(PTY)을 연결합니다. 앱 자체에 Node.js나 Rust 개발 도구는 필요하지 않습니다. glibc 2.31 이상을 권장하며 시스템 SQLite 3(JSON 지원), `/proc`, devpts가 필요합니다. 데스크톱은 Wayland 또는 X11과 OpenGL을 사용합니다. ARM64와 musl용 빌드는 제공하지 않습니다.

[Linux 압축 파일](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-linux-preview-x86_64.tar.gz)과 [체크섬](https://github.com/ChungRyeung/DayDream/releases/download/v1.19.0/DayDream-1.19.0-linux-preview-x86_64.tar.gz.sha256)을 **같은 폴더**에 저장하세요. 그 폴더에서 일반 사용자로 아래 명령을 실행하면 해시와 내부 파일을 확인한 뒤 앱이 열립니다. 새 위치에 전체를 풀고 파일을 함께 보관하세요. 이 빌드에는 배포자 서명이 없습니다.

```sh
sha256sum -c DayDream-1.19.0-linux-preview-x86_64.tar.gz.sha256 &&
  tar -xzf DayDream-1.19.0-linux-preview-x86_64.tar.gz &&
  cd DayDream-1.19.0-linux-preview-x86_64 &&
  sha256sum -c SHA256SUMS &&
  ./daydream doctor &&
  ./daydream
```

- **첫 작업** — Linux 실기 검증이 남아 있어 복제한 프로젝트부터 권장합니다. **새 실행**에서 **구현 + 테스트**를 고르고 **선택한 방식 적용**을 누릅니다. 작업 폴더와 파일을 정한 뒤 역할 카드에서 모델을 지정하고 **전송 전 검토**로 이동합니다. 특정 폴더로 바로 열려면 압축을 푼 위치에서 `./daydream --project "$HOME/projects/example"`의 경로를 바꿔 실행하세요.
- **실행과 개입** — Linux에서 직접 로그인한 Codex·Claude Code 또는 같은 사용자로 실행 중인 로컬 Ollama를 선택합니다. **실행 검토** 후 **라이브 스튜디오**에서 참여 노드와 터미널을 확인합니다. F9로 팀 구조를 보고 직접 입력은 Esc로 해제합니다. 변경과 검사 결과를 검토한 뒤 승인·적용하고, 필요하면 같은 실행에서 **Undo**를 선택합니다.
- **터미널과 데이터** — `./daydream tui`로 터미널 화면을 열고 `./daydream list`로 실행 목록을 봅니다. 작업이 끝나면 `./daydream down`으로 서비스를 종료합니다. 데이터는 기본적으로 `~/.local/share/daydream`에 저장하며 `XDG_DATA_HOME`을 설정하면 그 아래 `daydream`을 사용합니다. Windows·웹판 프로필은 분리하세요.

[모델 연결, 한글 글꼴, 격리 시험 및 빌드 안내](migration/linux/README.md) · [Linux 소스(main)](https://github.com/ChungRyeung/DayDream/tree/main)

<details>
<summary>Linux 프리뷰의 새 실행, 집중 화면과 배치 저장 보기</summary>

아래는 예제 데이터로 Windows에서 렌더링한 Linux용 egui 화면입니다. Linux판은 교차 빌드했으며 실제 Linux에서의 실행과 입력기, PTY 동작은 아직 확인하지 않았습니다.

![Linux 프리뷰의 새 실행 화면](docs/screenshots/v119-linux-home.png)
![Linux의 그래프와 참여 CLI 두 개, 역할 목록을 함께 보는 집중 화면 예시](docs/screenshots/v119-linux-focus.png)
![배치 이름과 패널 순서, 폭을 지정하는 화면](docs/screenshots/v119-linux-layout.png)

</details>

## 첫 워크플로우

예를 들어 주문 수량에 따라 배송비가 잘못 계산된다면 Ollama에 계획을, Codex에 구현을, Claude Code에 회귀 테스트 작성을 맡길 수 있습니다.

1. **작업 방식**에서 템플릿을 고릅니다. Windows에서는 **세 AI 협업**, **로컬 모델 팀**, **조건 분기**, **후보 비교**를 카드로 빠르게 선택할 수 있습니다. **방식 적용**을 확인하면 현재 그래프와 역할 설정이 교체됩니다. 기존 구성을 유지하려면 현재 초안에서 계속 작업하세요.
2. 신뢰하는 작업 폴더를 선택하고 **파일 선택**에서 코드와 테스트를 구분하세요. 여러 줄 입력란에 작업 폴더 기준 상대 경로를 한 줄에 하나씩 적어도 됩니다. 작업 지시에는 기대하는 계산 결과와 완료 조건을 적습니다.
3. **역할 배정**에서 역할을 고르고 **역할 편집**으로 연결과 모델을 지정합니다. **실행 범위**에서 읽기 전용, 변경 제안만, 승인 후 적용 중 하나를 고릅니다. 외부 모델로 보내지 않으려면 **로컬 모델만 허용**을 선택하세요.
4. **실행 검토**에서 요청·파일·역할별 권한을 확인하고 **실행 시작**을 선택하세요. 작업 결과와 테스트 기록, 파일별 차이를 검토한 뒤 원본에 적용할 변경을 승인합니다. 적용을 되돌리려면 해당 실행에서 **Undo**를 선택하세요.

기존 로그인 CLI는 공식 도구에서 직접 인증합니다. DayDream은 구독 인증 정보를 추출하지 않습니다. 로컬 추론은 PC에 준비된 모델을 사용합니다. 직접 API 호출에는 별도 키와 예산, PC 승인이 필요합니다. 검사와 훅은 현재 PC 계정 권한으로 실행되므로 신뢰하는 코드와 도구에만 사용하세요.

## 웹판 시작하기

[웹판 설치와 사용법](https://github.com/ChungRyeung/DayDream/blob/web/README.md#설치) · [웹 브랜치](https://github.com/ChungRyeung/DayDream/tree/web)

웹 ZIP의 해시를 확인한 뒤 Windows에서 압축을 풉니다. `.\install-daydream.cmd --check`로 준비 상태를 확인하고 사용자별 설치 또는 `.\setup.cmd`를 선택하세요. 설치 후 `.\daydream.cmd ui`로 시작합니다. 로컬 서버를 외부에 직접 공개하지 마세요. 계정 권한, 터미널, 저장소와 모바일 연결은 실행 환경별로 관리합니다. 제공사가 허용한 연결만 사용하고 Claude Code 대화형 세션을 열 때마다 실행 권한을 확인하세요.

![Chrome에서 연 웹판 v1.19.0의 작업 폴더와 역할별 모델 배정](docs/screenshots/v119-web-home.png)

## 캔버스와 참여 CLI

![Windows에서 역할별 노드와 연결을 편집하는 캔버스](docs/screenshots/v119-windows-canvas.png)

- **선택 동기화** — 라이브 스튜디오에서 노드·터미널·스웜 역할 중 하나를 누르면 같은 참여자를 선택합니다. 현재 창에서 실행을 시작한 초안은 캔버스로 돌아온 후 Ctrl+더블클릭 또는 오른쪽 아래 **CLI**로 다시 연결합니다. 초안의 작업 내용이 달라지면 실행을 직접 선택합니다.
- **스웜과 개입** — F9로 팀 구조를 열고 분기를 접습니다. 공급자, 실행 중, 개입 대기 등의 조건으로 좁힙니다. 하단에서 배치, 역할별 글꼴과 고정을 조절합니다. F11은 선택한 터미널을 별도 창으로 엽니다. 직접 입력은 해당 실행의 참여자에게만 전달합니다.
- **고급 그래프** — 양쪽 포트에서 배선하고 조건, 반복, 병렬 후보 비교, 재시도와 하위 흐름을 구성합니다. 실행 중인 구조가 고정되므로 이어서 시도할 때는 **중단 지점 복구**에서 먼저 확인합니다. [실행과 파일 관리](native/host/WORKFLOW.md)

[실행 중인 Ollama 터미널과 그래프 예시 보기 · v1.11.0](docs/screenshots/native-ollama-111.png)

## 사용량과 예산

[사용량 대시보드 예시 · v1.12.0](docs/screenshots/v112-windows-usage.png)

**사용량**에서 한도, 호출 시간, 역할별 토큰, 35일 히트맵, 비용, 모델 배정과 PC 자원을 확인합니다. 새로 기록한 간트 행은 Ctrl+클릭으로 당시 상태를, 더블클릭으로 현재 실행을 엽니다. 계정 한도는 직접 조회합니다. 제공사가 보고하지 않은 토큰은 미상으로 남습니다. 계정 구독, 실행별 예상 비용과 프로젝트 직접 API 예산은 별도로 관리합니다.

## 설정과 관리

- **Ctrl+K**로 명령 팔레트를 열고 화면 이름을 검색합니다. 예를 들어 ‘스킬’이나 ‘사용량’을 입력해 해당 화면으로 이동하세요.
- **⋯ → 환경 설정**에서 한국어·영어와 어두운 테마·밝은 테마·높은 대비 중 원하는 조합을 선택하세요. 라이브 스튜디오에서 여러 터미널을 함께 보려면 **팀과 CLI**, 배선에 집중하려면 **캔버스 중심** 배치를 적용하세요.
- 스킬·자동화 같은 관리 화면에서는 **목록 검색**으로 항목을 좁히고 카드를 눌러 빠르게 선택합니다. 선택한 항목이 편집기에 반영됩니다. 저장과 실행은 별도 버튼으로 진행합니다.

**Alt+1**은 작업 공간, **Alt+2**는 캔버스, **Alt+4**는 사용량, **Alt+6**은 분석과 모델 배정을 엽니다. 배치에 이름을 붙여 최대 9개까지 저장할 수 있습니다. 터미널 입력과 프로젝트 경로는 배치에 저장하지 않습니다.

[Windows 환경 설정 예시 · v1.12.0](docs/screenshots/v112-windows-settings.png) · [자동화 예시 · v1.12.0](docs/screenshots/v112-windows-automation.png)

## 자주 쓰는 작업

| 작업 | 시작 위치 |
| --- | --- |
| 언어·테마·버전 확인 | 상단 **⋯**. GitHub 조회는 사용자 확인 후 실행합니다. |
| 스킬·명령·훅 관리 | **스킬 관리**에서 자료별로 검토하고 등록합니다. [확장 호환성](migration/native/extensions.md) |
| 파일 이동·초안 연결 | **작업 폴더 → 원본 파일 작업**에서 변경을 승인한 뒤 대상 초안을 선택합니다. |
| 비용 정산 | **한도 및 고급 구성 → 역할별 비용 계획**, 실행 중 **비용 내역 → 실행별 정산** |
| 원격 제어 | 신뢰하는 HTTPS 프록시와 QR 인증이 필요합니다. 최대 8대, 기기당 실행 16건과 봇 16개를 선택합니다. [모바일 안내](native/host/REMOTE.md) |
| 자동화 | **개인 봇**에서 역할·작업 폴더·자료를 정합니다. 이전한 일정은 조건을 검토하고 재승인합니다. |

## 빌드와 이전

- [v1.7.0부터 v1.11.0까지 변경 내역과 남은 차이](migration/native/PARITY-1.11.md)
- [Rust 빌드 및 시험](migration/native/README.md) · [기존 PC API 호환성](migration/native/http.md)
- [ZIP 검증, 선택적 서명과 이전 버전 복귀](migration/native/RELEASE.md) · [변경 기록](CHANGELOG.md)

이전 웹판 실행 이력은 읽기 전용으로 유지됩니다. 기존 기기 권한과 승인, 실행 중인 외부 프로세스는 자동 이전되지 않습니다. Windows 버전을 바꾸기 전에 데이터를 백업하세요.

## 이용 조건

[DayDream 개인 비상업적 이용 라이선스 1.0](LICENSE)이 적용됩니다. 개인 학습과 취미 목적의 실행, 비공개 수정, 백업은 허용합니다. 공식 저장소 링크를 공유할 수 있습니다. 무료·수정본을 포함한 재배포, 호스팅 제공, 조직 및 상업적 이용에는 사전 서면 허가가 필요합니다.

**Personal non-commercial use only.** Redistribution, hosted services, organizational use and commercial use require prior written permission. See [LICENSE](LICENSE) and [third-party notices](THIRD_PARTY_NOTICES.md).
