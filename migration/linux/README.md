# DayDream 1.19.0 · Linux x86-64 Preview

Rust 실행 엔진과 워크플로우를 Windows판과 공유합니다. Linux 데스크톱은 egui로 그리고 참여 CLI는 Linux 가상 터미널(PTY)에서 실행합니다. DayDream 자체에 브라우저나 Node.js가 필요하지 않습니다. Windows용 Win32 화면과 웹판은 별도입니다.

## 웹판에서 이어서 작업하기

- **Ctrl+K**에서 한국어와 영어를 섞어서 검색합니다. **Alt+1** 작업 공간, **Alt+2** 캔버스, **Alt+3** 라이브 스튜디오, **Alt+4** 사용량, **Alt+5** 집중 화면, **Alt+6** 분석 순서입니다. 직접 입력 중에는 입력란이 키를 받습니다.
- **프로젝트 권한**에서 폴더의 읽기·쓰기·외부 전송과 검사 환경을 확인하세요. **실행 준비 → 역할별 실행 방식**에서 역할마다 연결과 제한을 검토합니다. 유료 API에는 별도의 설정과 호출 승인이 필요합니다. 로컬 역할에 연결한 자료의 외부 전송은 제한됩니다.
- **스웜 설계**에서 하위 팀을 구성하고 편집 범위를 검토합니다. **선택 비교**에서 여러 노드의 차이를 확인하세요. **참여 CLI**는 실행과 역할에 연결됩니다. 별도 **독립 CLI**에서 작업한 결과는 전달하기 전 검토하고 대상 터미널에서 직접 제출합니다.
- **여기까지 실행**은 선택한 출력의 선행 단계만 진행합니다. **비교용 새 실행**은 기존 검토를 보존합니다. **변경 검토**에서 목표 검사 결과, 줄 의견과 승인 기한을 확인합니다. 적용 승인은 15분 동안 유효합니다. 반려는 10초 안에 철회할 수 있습니다.
- **요청 기록**에서 응답이 끊긴 작업의 상태를 확인하세요. 미확인 요청을 반복해서 보내지 마세요. **화면 배치**로 분할과 패널 폭을 최대 9개 저장합니다.
- 터미널의 `tui`에서 Tab과 방향키로 실행·역할을 고르고 A로 답변, C로 검사, T로 검사 근거를 엽니다. Enter로 검토하고 Y로 승인하며 Esc로 돌아갑니다. 명령행에서는 `watch RUN`, `context RUN`, `request KEY`를 사용합니다.

### Provider access

Use your own unchanged, separately installed official CLI and authenticate directly with its provider. Confirm any terms required to run Claude Code in your environment, including [Anthropic’s product integration conditions](https://code.claude.com/docs/en/legal-and-compliance). If you do not have that authorization, select manual handoff and work in the official client. DayDream does not supply credentials, resell subscriptions or automatically use a paid API as a fallback. Use local models for unattended runs.

## 처음 실행하기

프로젝트를 지정하지 않고 열면 **새 실행** 화면이 나옵니다. 왼쪽에서 최근 실행을 찾고, 가운데에서 작업 폴더와 파일, 지시를 입력하세요. 오른쪽 역할 카드에서 모델을 바꿀 수 있습니다. **캔버스**를 선택하면 같은 초안의 노드와 연결을 편집합니다. **실행 검토**에서 요청·파일·권한을 확인한 뒤 실행하세요. **Ctrl+K**로 화면을 검색할 수 있습니다.

신뢰할 수 있는 곳에서 받은 압축 파일과 같은 이름의 `.sha256` 파일을 한 폴더에 둡니다. 일반 사용자 계정으로, 실행 권한을 지원하는 로컬 Linux 파일시스템의 새 위치에 풀어 주세요. 아래 확인 단계가 실패하면 멈추세요. 체크섬은 손상과 변경을 감지하며 배포자 서명은 제공하지 않습니다.

```sh
sha256sum -c DayDream-1.19.0-linux-preview-x86_64.tar.gz.sha256
tar -xzf DayDream-1.19.0-linux-preview-x86_64.tar.gz
cd DayDream-1.19.0-linux-preview-x86_64
sha256sum -c SHA256SUMS
./daydream doctor
./daydream
```

- `doctor`의 `verified`는 묶음의 파일 검사 결과입니다. 그래픽 드라이버나 모델 로그인 상태는 별도로 확인하세요.
- `daydream`, `daydream-ui`, `daydream-job`, `daydream-pty`, `daydream-storage`와 안내 문서 및 체크섬을 함께 유지하세요. 실행은 `./daydream`으로 시작합니다. 파일명 변경이나 묶음 내부 편집, 그룹 쓰기 권한을 허용하면 실행이 차단될 수 있습니다.
- x86-64 GNU/Linux 환경을 대상으로 합니다. glibc 2.31 이상을 권장합니다. 시스템 경로의 SQLite 3 공유 라이브러리(`libsqlite3.so.0`, JSON 지원), `/proc`과 devpts가 필요합니다. 데스크톱은 Wayland 또는 X11, OpenGL과 EGL 또는 GLX가 필요합니다. 한글 표시는 시스템의 나눔고딕, Noto Sans CJK/KR 또는 은돋움 글꼴을 사용합니다.
- Windows에서 교차 빌드한 프리뷰입니다. Linux 실기에서 데스크톱·입력기·실제 AI 세션·파일 적용과 복구까지의 확인은 남아 있습니다. 먼저 복제한 프로젝트에서 사용하세요. ARM64 및 musl용 실행 파일은 포함하지 않습니다.

## 프로젝트와 참여 CLI

1. `./daydream --project "$HOME/projects/example"`처럼 실제 작업 폴더를 열거나 화면에서 선택합니다. 상단 추가 메뉴에서 언어와 테마를 바꿀 수 있습니다.
2. 캔버스에서 노드를 끌어 배치하고 출력과 입력 포트를 연결합니다. 노드를 두 번 누르면 편집하고 Ctrl을 누른 채 두 번 누르면 참여 CLI를 선택합니다.
3. 실행 검토에서 대상 파일과 역할, 모델을 확인한 뒤 시작합니다. 라이브 스튜디오에서 노드와 참여 세션을 함께 보고 F9로 팀 구조를 확인합니다. F11로 분리한 창은 모니터링용입니다. 개입은 기본 창에서 대상과 시도를 확인한 후 직접 입력 모드의 키보드를 연결합니다. Esc로 키보드를 해제합니다.
4. 격리된 작업 사본의 변경과 검사 결과를 검토한 뒤 승인하고 적용합니다. 원본이 바뀌면 다시 검토하세요. 승인 전에는 원본에 적용하지 않습니다. 적용 후에는 같은 실행에서 Undo를 선택할 수 있습니다.

### 모델 연결

- Linux에서 본인이 로그인한 Codex 또는 Claude Code를 사용합니다. Windows 인증 자료를 옮기지 마세요. `~/.local/bin`이나 절대 경로로 구성된 `PATH`에서 신뢰할 수 있는 실행 파일을 찾습니다. 필요하면 `AC_CODEX_EXE` 및 `AC_CLAUDE_EXE`에 각각 이름이 `codex`, `claude`인 절대 경로를 지정합니다. 임의의 셸 래퍼나 스크립트는 허용하지 않습니다. Codex의 지원되는 npm 설치 구조에서는 내부 네이티브 ELF를 찾습니다. Gemini 자동 실행은 제공하지 않습니다.
- Ollama는 같은 사용자로 실행 중인 로컬 서버와 로컬 가중치가 필요합니다. 클라우드를 끄고 모델 폴더가 기본 위치와 다르면 `OLLAMA_MODELS`를 맞추세요. 다른 서비스 계정이나 원격 서버는 소유자 확인에 실패할 수 있습니다. 시스템 관리자가 관리하는 `/usr/bin/ollama` 또는 `/usr/local/bin/ollama` 외의 설치는 별도로 확인한 바이너리의 SHA-256을 `DD_OLLAMA_SHA256`에 지정합니다. LM Studio 경로는 `DD_LMSTUDIO_SHA256`과 연결 확인 도구의 `DD_LMS_SHA256`을 사용합니다. 신뢰 여부를 모르는 파일을 그대로 등록하지 마세요.
- 실행 파일, 로그인, 모델은 묶음에 포함되지 않습니다. 각 제공사의 계정 권한과 이용 조건을 확인하고 사용할 경로를 직접 선택하세요.

### 데이터와 복구

기본 데이터 경로는 `$XDG_DATA_HOME/daydream`이며 미설정 시 `$HOME/.local/share/daydream`입니다. 현재 사용자 소유의 비공개 디렉터리(0700)여야 합니다. 서비스 프로필 기본값은 그 아래 `ac`이고, 별도 절대 경로를 `AC_HOME`으로 지정할 수 있습니다. 초안과 화면 설정은 각각 `DayDream-Drafts`, `desktop-ui`에 보관합니다. Windows판이나 웹판이 사용하는 프로필을 공유하지 마세요.

프로젝트와 프로필 경로에 심볼릭 링크가 없어야 합니다. 원본 교체에는 일반 파일, 잠금과 `renameat2`를 지원하는 로컬 파일시스템이 필요합니다. 하드 링크, 확장 속성, 별도 ACL 등 보존을 보장할 수 없는 대상은 적용이 차단될 수 있습니다. 백업과 저널을 사용하며 교체 단위는 개별 파일입니다. 여러 파일을 적용하는 동안 다른 프로그램에서 동시에 편집하지 마세요. 중단 후에는 복구가 끝날 때까지 작업 사본과 프로필을 유지하세요.

## 터미널에서 사용하기

```sh
./daydream --help
./daydream up
./daydream list
./daydream tui
./daydream down
```

`down`은 현재 프로필의 서비스를 종료합니다. 진행 중인 작업을 확인하고 사용하세요. 별도의 임시 폴더에서 외부 AI 호출 없이 시험하려면 압축을 푼 곳에서 `python3 smoke.py`를 실행합니다. 이 스크립트는 임시 프로젝트의 편집, Python unittest, 잘못된 승인 거절, 적용, 재시작, Undo와 중복 요청 거절을 확인합니다. `python3 smoke.py --manual`은 unittest 대신 수동 검사 완료 경로를 사용합니다.

## Building from the repository

Use a Linux x86-64 host, a stable Rust toolchain with edition 2024 support, a C toolchain and Python 3.11 or newer. From the repository root, fetch the locked dependencies once. The packaging step builds offline, includes third-party notices, checks each ELF entry point and produces the archive and checksum under `dist/`.

```sh
cargo fetch --manifest-path native/Cargo.toml --locked --target x86_64-unknown-linux-gnu
python3 migration/linux/package.py
```

## English quick start

Start without a project to open **New run**. Find previous runs on the left, enter the folder, files and instructions in the center, and use the role cards on the right to choose models. **Canvas** opens the same draft for wiring. Review the request, files and permissions before starting. Press **Ctrl+K** to search for a screen.

This preview shares DayDream's Rust engine with the Windows build. It uses egui and Linux PTYs. The graphical layout differs from Win32. It was cross-compiled on Windows. Live Linux desktop, provider and storage tests are pending. Use a disposable copy of your project first.

Use the commands at the top of this file with an unprivileged user on x86-64 GNU/Linux. Keep the unsigned archive and its checksum together. Stop if verification fails. Keep the extracted files together, including the manifest and documentation. Run `./daydream` or `./daydream --project "$HOME/projects/example"`. Use X11 or Wayland with OpenGL for the desktop. The service requires system SQLite with JSON, procfs, devpts and a local filesystem. We recommend glibc 2.31 or newer.

Use your own Linux CLI logins and trusted native binaries. Local inference requires a verifiable same-user server. Do not share Windows or web profiles. Data defaults to `$XDG_DATA_HOME/daydream` or `~/.local/share/daydream` with permissions 0700. Use a folder without symlinks. Inspect the proposed changes before applying them and avoid concurrent edits. Files are replaced individually. From a trusted extracted release, run `python3 smoke.py` for an isolated workflow, approval, restart and Undo test without an AI provider.
