# v1.19.0 · 오프라인 검사와 외부 자문

Windows x64와 Linux x86-64의 공통 기능이다. 선택한 PC에서 미리 마련한 도구와 권한만 사용한다. 아래 환경 변수는 DayDream 서비스를 시작하기 전에 설정한다. 프로그램은 도구, 모델, 이미지를 설치하거나 내려받지 않는다.

## 오프라인 검사

캔버스의 검사 노드에서 **검사 실행**을 누르면 로컬 Docker 설정과 이미지 ID를 확인할 수 있다. 신뢰하는 작업 사본과 테스트 파일을 지정한 뒤 Docker 검사기를 선택하고 승인한다. 프로젝트에 검사기가 지정돼 있으면 종류가 같아야 한다.

- `DAYDREAM_OFFLINE_DOCKER_EXE`에 Docker CLI의 실제 절대 경로를 지정한다. Windows는 기본 Docker 엔진 파이프, Linux는 `/var/run/docker.sock`을 쓴다.
- 로컬 Linux 이미지의 전체 ID인 `sha256:`와 소문자 16진수 64자를 `DAYDREAM_OFFLINE_PYTEST_IMAGE`, `DAYDREAM_OFFLINE_VITEST_IMAGE`, `DAYDREAM_OFFLINE_NODE_IMAGE` 중 해당 항목에 지정한다. 이미지 태그와 레지스트리 주소는 거부한다. 이미지가 지정된 검사기는 일반 메뉴에서도 Docker에서만 실행된다. `DAYDREAM_OFFLINE_REQUIRED`가 설정되어 있으면 이미지가 없는 검사기도 PC에서 실행되지 않는다.
- 이미지에는 `/usr/bin/timeout`과 필요한 도구가 있어야 한다. pytest는 `/usr/local/bin/python`과 pytest 모듈, Node와 Vitest는 `/usr/local/bin/node`, Vitest는 추가로 `/opt/daydream/node_modules/vitest/`가 필요하다. 실행 전 조건이 부족하면 중지한다. 프로젝트의 자동 설치·설정 스크립트는 허용하지 않는다.
- 파일은 UTF-8 기준 합계 8 MiB까지 표준 입력으로 전달한다. 테스트는 최대 8개다. 호스트 디렉터리를 마운트하지 않으며 임시 파일시스템과 읽기 전용 루트, 네트워크 차단, 권한 및 자원 제한을 쓴다. 후보 비교, 목표 검사, 적용 후 검사에도 같은 경로를 쓴다. 이 격리는 검사 프로세스에 적용된다. 참여 CLI, 외부 자문, 소유자가 따로 실행하는 훅은 별도 기능이다.

## 질문 노드에서 한 번 자문하기

1. **질문** 노드에서 미리 정할 응답을 비우고 자문 제공사를 고른다. 기본은 끄기다. 로컬 전용 실행, 봇, 모바일에서는 요청할 수 없다.
2. 실행 중 질문을 선택하고 **분기 응답 → 외부 자문 · PC**에서 보낼 문구를 따로 적는다. 프로젝트 파일, 기억, CLI 화면과 다른 답변은 자동 첨부하지 않는다.
3. **전송 내용과 비용**에서 모델, 실제 보낼 내용, 한도 차감 또는 API 과금 여부를 확인한다. 권한을 확인한 뒤 **한 번 전송**을 승인한다. 질문이 열린 뒤 15분, 미리보기 후 90초 안에만 가능하며 실행 전체에서 최대 네 번이다. 재시작이나 연결 장애가 발생해도 자동 재전송하지 않는다.
4. **자문 결과**는 PC의 현재 서비스 메모리에만 남는다. 의견을 검토하고 **내 답변으로** 돌아가 직접 등록한다. 자문 결과가 분기, 실행 명령, 코드 적용을 승인하지 않는다.

## 제공사별 준비 조건

공식 CLI는 설치된 클라이언트의 표준 입출력으로만 연결한다. 서비스가 로그인 토큰을 가져오거나 별도 OAuth 클라이언트를 만들지 않는다. CLI와 모듈 경로는 실제 절대 경로여야 한다. 각 경로 환경 변수의 이름 끝에 `_SHA256`을 붙여 직접 확인한 파일의 SHA-256도 지정한다. CLI 업데이트 시 지문을 다시 검토한다. 지문이나 정책, 지원 기능이 바뀌거나 검사가 불확실하면 전송을 중지한다.

| 경로 | PC에서 필요한 준비 |
| --- | --- |
| [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/) | 정당한 사용 권한이 있는 로그인 계정에서만 `DAYDREAM_ACP_OWNER=1`, `DAYDREAM_AGY`, `DAYDREAM_AGY_SHA256`을 설정한다. 기존 공식 설정의 `toolPermission`이 `strict`이며 기본 모드, 비어 있는 허용 목록, 파일 읽기·쓰기, 명령, MCP, URL 접근·실행·다운로드 거부 규칙이 있어야 한다. 확장·훅을 허용하지 않는다. 빈 폴더에서 ACP 세션을 열고 도구 권한 요청을 거절한 뒤 세션을 닫는다. |
| [Gemini CLI](https://geminicli.com/docs/resources/tos-privacy/) | 조직이 허용한 Code Assist Standard 또는 Enterprise 계정으로만 `DAYDREAM_GEMINI_ORGANIZATION=1`, `GOOGLE_CLOUD_PROJECT`, `DAYDREAM_GEMINI_MODEL`, `DAYDREAM_GEMINI_EXE`, `DAYDREAM_GEMINI_EXE_SHA256`을 설정한다. 공식 CLI 0.74.1에서 모델과 제어 옵션을 확인한다. Node로 설치된 공식 클라이언트는 실행 파일에 Node를 지정하고 `DAYDREAM_GEMINI_MODULE`, `DAYDREAM_GEMINI_MODULE_SHA256`도 설정한다. 관리 정책·별도 인증 설정 충돌 시 중지한다. 개인 계정은 사용하지 않는다. |
| 전용 API | `AC_DIRECT_API=1`, `DAYDREAM_CANVAS_API=1`과 기존 전용 API 키·모델 설정을 사용한다. 지원 프로필은 OpenAI, Anthropic, Gemini, xAI다. Gemini API는 추가로 `DAYDREAM_GEMINI_PROFESSIONAL=1`이 필요하다. 설정된 프로젝트 예산과 실행 단가를 확인하고 예약한다. 사용량을 확인할 수 없으면 미정산 상태로 남긴다. |

환경 변수는 소유자가 확인한 자격을 표시한다. 제공사의 계정 자격을 보증하지 않는다. CLI는 별도 세션으로 실행하며 제공사에 요청이 기록될 수 있다. 강제 토큰 상한을 지원하지 않는 CLI에는 비용 계획을 우회하는 자문을 허용하지 않는다.

## English

On both desktop platforms, the **Check** panel reads pinned local Docker images and checks selected files over stdin. No host mounts, image pulls, package installs or network access are requested. A configured container check never falls back to a host runner. Supply the local Docker executable and matching image IDs listed above.

In a live **Human** node, choose an adviser and leave the predefined answer empty. On the PC, type a separate one-line question, review the destination, request and cost, then approve one send. The response is advisory only. Answer the question yourself to resume. Each request uses a new, explicitly approved client session or a dedicated paid API profile. Use only an entitled account, matching executable hashes and the official provider interface. The organization flag is an owner declaration. It cannot establish licensing or replace the provider’s checks.
