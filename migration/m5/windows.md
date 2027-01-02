# DayDream M5 · Windows x64 전환판

이 전환판에는 Rust 네이티브 작업실과 공통 규칙 프로세스, 기존 웹 작업실, 두 화면이 함께 쓰는 Node.js 데몬과 런타임 라이브러리가 들어 있습니다. 정식 v1.0.0 배포본과 파일 이름이 다릅니다. 코드 서명과 정식 출시 인수 시험은 별도입니다.

## Quick start

Use Windows x64 with Node.js x64 26.13.0 or later in the 26.x series already on PATH. Verify the SHA-256, extract to a new folder and run DayDream-Native.cmd. The EXE alone opens the simulator. The launchers do not install software. Ctrl+K opens search. F11 detaches one read-only CLI view and F12 pins it. Type only in the main window.

Save your canvas. To return to web Studio with a participating CLI, select Home (작업실) → 웹 버전으로 복귀 → 웹 열기. In web Studio select the same run and role and choose 네이티브에서 받기. Enter the single-use code within five minutes. DayDream-Web.cmd also opens the web client on the same local daemon. Do not rerun or reapply the job. DayDream-Recovery.cmd is for offline recovery after a clean daemon shutdown. Keep the profile unchanged.

Press Alt+7 to see resource pressure and queued work. Select 정책 설정 to review and confirm a new preset. Limits apply only to new tasks. In the web dashboard the same view is read-only. If the rules helper is unavailable, the daemon uses its existing decisions. Unavailable counters cannot block work.

## 자원 화면과 한도

- 네이티브에서 Alt+7 또는 **자원**을 누릅니다. 첫 표본에서 비율을 계산할 수 없으면 약 2초 뒤 다음 표본을 확인합니다. GPU는 PC에서 가장 바쁜 엔진이며 VRAM은 대표 어댑터 추정치입니다. 특정 모델의 점유율로 해석하지 마세요.
- **역할 · 대기열**에서 작업을 골라 **실행과 역할 열기**를 누릅니다. 해당 실행의 캔버스와 참여 CLI로 이동할 수 있습니다. 독립 CLI는 별도 목록에서 엽니다. 대기만으로 모델을 다시 호출하지 않습니다.
- **정책 설정**에서 절전·균형·성능·직접 지정을 고르고 변경값을 확인한 다음 **저장 · 적용**합니다. 기본은 균형입니다. 새 세션이 한도에 걸리면 다른 세션을 마친 뒤 다시 엽니다. 작업이 오랫동안 기다리면 화면의 해제 조건과 현재 값을 대조하세요.
- PC 웹에서도 Alt+7 또는 사용량의 **PC 자원**에서 확인할 수 있습니다. 변경은 네이티브에서 합니다. 연결된 같은 데몬에 있는 작업만 집계합니다. 기존 프로젝트 잠금, 비용 동의와 제공자 제한은 그대로 유지됩니다.
- **규칙 비교**는 현재 데몬에서 일치한 횟수, 차이가 난 횟수 및 사용 불가 횟수를 보여 줍니다. 차이나 오류가 있으면 기존 엔진 판단을 유지합니다. 측정하지 못한 값은 한도 판단에서 제외합니다. 장치 보호를 보장하는 하드웨어 제한이 아닙니다.

## 화면 이동

Ctrl+K로 실행과 명령을 찾습니다. Alt+1~6은 작업실, 캔버스, 독립 CLI, 사용량, 집중, 분석으로 이동합니다. 캔버스에서 출력점을 대상으로 끌고 오른쪽에서 실제 포트를 고릅니다. 휠로 확대하고 F로 전체를 봅니다. 실행 계획에서 직접 참여를 선택한 뒤 현황에서 역할과 참여 CLI를 엽니다. F11로 읽기 전용 창 한 개를 분리하고 F12로 위에 고정합니다. 입력은 주 창에서만 진행합니다. 변경 검토의 Undo는 원본을 복원하며 Ctrl+Z는 초안 편집만 취소합니다.

## 처음 열기

1. Windows x64에서 `node --version`으로 26.13.0 이상 26.x 버전의 x64 Node.js가 PATH에 있는지 확인합니다. 실행 스크립트는 설치나 모델 다운로드를 수행하지 않습니다. Rust, Cargo, pnpm은 실행에 필요하지 않습니다.
2. PowerShell에서 `Get-FileHash -Algorithm SHA256 -LiteralPath .\DayDream-1.0.0-M5-transition-windows-x64.zip`의 결과를 신뢰할 수 있는 경로로 전달받은 `.zip.sha256` 값과 비교합니다. 차이가 있으면 열지 마세요.
3. ZIP을 새 폴더에 전부 풉니다. 기존 앱이나 사용자 데이터 위에 덮어쓰지 마세요. 이전 빌드의 데몬이 실행 중이면 먼저 작업과 입력을 마무리하고 그 빌드에서 `daydream.cmd down`으로 정상 종료합니다. 실행·터미널이 남아 있으면 강제 종료하지 마세요.
4. `DayDream-Native.cmd`로 실제 작업실을 엽니다. `dist` 안의 EXE 직접 실행은 데몬과 연결된 작업실을 시작하지 않습니다. 로컬 계정·모델·외부 검사기는 원래 PC에 준비된 구성을 사용합니다.

## 웹으로 돌아가기

- 네이티브 창에서 편집 중인 캔버스를 저장합니다. 아직 제출하지 않은 터미널 입력과 승인 대화를 정리합니다. 창을 닫기 전 저장하지 않은 화면 상태는 옮겨지지 않습니다.
- 참여 CLI가 있으면 **작업실 → 웹 버전으로 복귀 → 웹 열기**를 선택합니다. 현재 실행과 역할에 대한 입력권을 일시 보관하고 일회용 인계 코드를 표시합니다. 5분 이내에 웹의 같은 실행과 역할에서 **네이티브에서 받기**를 누르고 코드를 입력하세요. 인계 코드를 다른 사람과 공유하지 마세요. 독립 CLI는 네이티브 작업실에서 다시 연결합니다.
- 같은 폴더의 `DayDream-Web.cmd`를 엽니다. 같은 사용자 계정과 동일한 `AC_HOME` 설정으로 같은 PC 데몬에 연결합니다. 웹 작업실의 실행 목록에서 실행 ID를 확인하고 진행 중이던 실행이나 적용 영수증을 선택합니다. 전환을 위해 다시 실행하거나 적용하지 마세요. 브라우저 주소에 포함되는 1회용 연결 정보는 공유하지 마세요.
- DB 잠금이나 미완료 적용 영수증을 점검할 때는 작업을 마치고 데몬을 정상 종료한 뒤 `DayDream-Recovery.cmd`를 엽니다. 이 복구 창은 데몬 없이 동작합니다. DB를 점검한 뒤 대상과 복구 결과를 확인하고 필요한 경우에만 승인하세요. 실행 파일의 해시가 일치하지 않으면 정상 ZIP을 새 폴더에 다시 풉니다.
- 네이티브 화면으로 돌아갈 때는 웹에서 직접 입력을 마치고 `DayDream-Native.cmd`를 다시 엽니다. 이 전환은 UI만 바꾸며 DB나 사용자 프로필을 이전 버전으로 복원하지 않습니다. 브라우저별 레이아웃과 로컬 편집 초안은 화면별로 관리됩니다.

## 구성과 재생성

- `SHA256SUMS.txt`에서 각 파일의 SHA-256을 확인합니다. 실행 파일 자체의 SHA-256은 `dist/DayDream-Native-windows-x64.exe.sha256`와 `dist/DayDream-Rules-windows-x64.exe.sha256`에도 있습니다.
- DayDream의 이용 조건은 `LICENSE`에 있습니다. 외부 모듈은 `THIRD_PARTY_NOTICES.md`, `third_party/runtime.json`, `third_party/rust` 및 `node_modules`의 각 패키지 라이선스를 참조하세요.
- 개발용 소스에서 기존 설치된 런타임 의존성, Cargo 캐시와 잠금 파일을 갖춘 경우 `native/build-preview.ps1`로 EXE를 만든 뒤 저장소 루트에서 `node tools/transition.mjs`를 실행합니다. 이 명령은 전환판 ZIP과 체크섬만 재생성합니다. 기존 정식 배포본은 유지합니다.
