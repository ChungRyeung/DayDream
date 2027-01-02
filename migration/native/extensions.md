# DayDream 1.9 · 로컬 플러그인 자료 / Local plugin resources

## 설치된 자료 연결

1. **스킬 관리 → 플러그인 관리**에서 선언 파일을 선택합니다. 목록에 없는 파일은 절대 경로를 직접 입력하고 **포함 자료 보기**를 누릅니다. 이 화면에서는 선언 파일과 디렉터리 정보만 읽습니다.
2. 스킬, 에이전트 문서, 명령 문서, 컨텍스트 또는 훅을 하나씩 선택해 **내용 확인**으로 표시된 경로와 버전을 검토합니다. 같은 이름의 자료가 있으면 별도 등록 이름을 지정합니다. **승인 · 등록**은 해당 파일만 허용합니다.
3. 모든 AI를 로컬 모델로 지정한 초안에서 **로컬 전용 켜기**를 선택합니다. **등록 자료 → 연결할 노드 → 노드에 연결**로 필요한 항목만 선택합니다. 에이전트와 명령 문서는 로컬 모델이 읽는 참고 자료입니다. 실행 중에는 **개입 · 관리 → 세션 · Git · 훅**에서 연결된 훅 스크립트를 별도 검토하고 한 번씩 승인합니다. JSON 훅 설정은 열람 전용입니다.
4. **등록 자료 → 내용 보기 → 사용 중지**로 파일 하나의 다음 사용을 차단할 수 있습니다. 같은 위치에서 **사용 재개**를 선택하면 기존 워크플로우와 봇에서도 해당 자료를 다시 쓸 수 있습니다. 매번 원본과 선언 파일의 해시가 승인한 버전과 같아야 합니다. 이미 모델에 전달한 정보와 시작한 프로세스에는 소급되지 않습니다.
5. 버전이 바뀌면 등록을 삭제하고 새로 검토합니다. 이전 자료와 내용이 달라졌다면 캔버스에서도 기존 연결을 해제하고 다시 연결해야 합니다. 등록을 삭제해도 원본 파일은 유지됩니다.

## 호환 규칙

프로젝트와 개인 폴더의 `.daydream/plugins/<이름>`, 개인 Codex·Claude 플러그인 캐시, Gemini 확장 폴더 및 현재 프로젝트 루트에서 다음 선언을 찾습니다.

- `daydream-plugin.json`, `plugin.json`, `.claude-plugin/plugin.json`, `.codex-plugin/plugin.json`, `gemini-extension.json`
- `resources` 목록은 개별 파일의 종류와 이름, 경로를 지정합니다. 비어 있는 목록도 유효합니다. 목록을 생략하면 관례적인 `skills/`, `agents/`, `commands/`, `hooks/` 폴더도 살핍니다.
- `skills`, `agents`, `commands`, `contexts`, `contextFileName`, `references`, `hooks`가 파일 경로 또는 경로 문자열 배열인 선언도 읽습니다. 단순 폴더 이름을 지정하면 문서 폴더에서는 바로 아래의 Markdown 파일을, 스킬 폴더에서는 해당 폴더와 한 단계 아래 폴더의 `SKILL.md`를, 훅 폴더에서는 허용된 스크립트와 훅 설정을 찾습니다. 에이전트 및 명령 문서에는 실행 권한을 부여하지 않습니다.
- 경로의 기준은 플러그인 최상위 폴더입니다. 경로 각 부분은 문자나 숫자로 시작하며 점, 밑줄, 하이픈도 사용할 수 있습니다. 절대 경로, 상위 폴더 이동, 링크, 환경 변수, URL, 네트워크 드라이브와 오프라인 자리 표시자는 허용하지 않습니다. 선언 파일과 각 자료는 로컬 NTFS의 128 KiB 이하 파일이어야 합니다. PC 목록에 등록할 수 있는 자료는 128개까지이고 검색 결과는 최대 256개입니다.
- 선언의 인라인 명령, 셸 치환, MCP 서버 설정, 설치 후 명령과 자동 로딩은 적용하지 않습니다. 검색이나 등록으로 플러그인 실행 파일, 외부 계정 또는 다운로드를 시작하지 않습니다. 훅을 직접 승인할 때는 현재 사용자 권한으로 실행될 스크립트 전체를 먼저 검토하세요.

### 예제 daydream-plugin.json

```json
{
  "resources": [
    {"type": "skill", "name": "review", "path": "skills/review/SKILL.md"},
    {"type": "agent", "name": "qa", "path": "agents/qa.md"},
    {"type": "command", "name": "explain", "path": "commands/explain.md"},
    {"type": "context", "name": "conventions", "path": "docs/style.md"},
    {"type": "hook", "name": "lint", "path": "hooks/lint.py"}
  ]
}
```

## English

Under **Skills → Plugins**, select a local manifest or enter its absolute path. Choose **Included files** and review each file before registering it. A registration records the reviewed file and manifest digests. Bind the resource only to local-only nodes. Commands and agent documents are reference text. Hook configuration is inspection-only. Every script requires a separate PC review and one-time approval. **View content → Disable** blocks future use of that specific registration across workflows and bots. **Enable** requires the same file and manifest versions. Changes require a new review. This control cannot withdraw previous requests or stop work already in progress.

The reader supports the file declarations and conventional directories listed above. It does not install plugins, invoke lifecycle commands, start remote services or import account settings.

## PC CLI

```text
DayDream.exe resource bundles [PROJECT]
DayDream.exe resource bundle MANIFEST
DayDream.exe resource inspect FILE
DayDream.exe resource plugin-add KIND NAME FILE FILE_SHA256 MANIFEST MANIFEST_SHA256
DayDream.exe resource audit KIND NAME@FILE_SHA256
DayDream.exe resource disable KIND NAME@FILE_SHA256
DayDream.exe resource enable KIND NAME@FILE_SHA256
```

`KIND` is `skill`, `context` or `hook`. In the CLI use the first line of `bundle` for the manifest digest and the first line of `inspect` for the file digest. The remaining lines of `inspect` contain the local material to review before registration.
