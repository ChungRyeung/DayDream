# DayDream M8 · Windows x64 전환판

## 시작

1. ZIP의 SHA-256을 확인하고 쓰기 가능한 로컬 NTFS 폴더에 전부 풉니다. Windows x64, 시스템의 WinSQLite, PATH의 x64 Node.js 26.13 이상 26.x가 필요합니다. 이 배포본은 소프트웨어를 설치하지 않습니다.
2. `DayDream-M8.cmd`를 실행합니다. 설정과 영수증은 `%LOCALAPPDATA%\DayDream-M8\profile`에 저장합니다. 평소 쓰는 프로필과 M6·M7의 승인 내역은 가져오지 않습니다.
3. `%LOCALAPPDATA%\DayDream-M8\projects` 바로 아래에 독립된 프로젝트 사본 폴더를 만들고 그 폴더를 선택합니다. 연결점과 심볼릭 링크를 사용하지 마세요. 승인하면 **선택한 사본의 파일이 실제로 바뀝니다**.
4. 캔버스에서 실행과 노드를 고르고 참여 CLI로 이동합니다. **Alt+1 → 모바일 · 자동화**에서 선택한 실행의 공유 상태, 다음 일정, 개인 봇, PC 미확인 요청을 봅니다. **승인 · 파일 · 복구**에서 diff와 백업, 적용 결과를 확인하고 영수증 기준으로 Undo합니다.

## 휴대폰과 자동 실행

- 원격은 기본으로 꺼져 있습니다. 본인이 관리하는 HTTPS 역방향 프록시가 있을 때만 **기기 · 공유 범위**에서 공개 HTTPS 주소와 내부 포트를 등록하세요. 프록시 대상은 모바일 수신기 `127.0.0.1:8766`입니다. 외부 Host와 HTTPS 전달 정보를 유지합니다. 로컬 PC 관리 포트 8768과 8765는 노출하지 마세요.
- 화면 공유를 끄고 일회용 QR을 발급합니다. 휴대폰에서 스캔하고 등록을 요청한 뒤 PC에서 해당 기기의 여섯 자리 숫자를 확인합니다. 필요한 워크플로우·실행만 공유하고 사용이 끝나면 공유를 해제하거나 기기를 폐기합니다. 참여 CLI 직접 입력은 PC에 남습니다.
- 갱신 안내가 나오면 작업 중인 내용을 보존하고 모바일 화면을 갱신합니다. 연결이 끊긴 경우 해당 기기의 미확인 요청에서 처리 결과를 먼저 확인합니다. PC 미확인 요청은 별도로 관리합니다. 확인되지 않은 승인에 새 요청 키를 발급해 재전송하지 마세요.
- **자동화 · 이력**과 **개인 봇**에서 폴더, 검토한 워크플로우 버전, 허용한 로컬 모델, 일정과 파일 범위를 확인합니다. 외부 이벤트는 별도 서명 설정이 필요합니다. 웹훅을 쓸 때만 데몬 시작 전에 `DAYDREAM_M8_WEBHOOK=1`을 지정합니다. 자동화에서 원본 반영은 M7 승인을 거칩니다.

## 같은 프로필에서 명령 실행

```bat
DayDream-M8.cmd cli help --json
DayDream-M8.cmd tui
DayDream-M8.cmd web
DayDream-M8.cmd down
DayDream-M8.cmd recovery
```

위 항목은 각각 도움말, 대화형 터미널, 같은 데몬의 웹 화면, 종료, 오프라인 복구 명령입니다. 복구는 작업 종료와 데몬 중지를 확인한 뒤 필요할 때만 사용하세요. 이전 프로필로 돌아가려면 M8을 종료한 뒤 이전 실행기를 사용합니다. 다른 프로필로 DB와 영수증을 덮어쓰지 마세요.

## English quick start

Extract the complete archive to a local NTFS directory on Windows x64. Windows SQLite and x64 Node.js 26.13 or later in the 26.x series on PATH are required. No installer runs. Start `DayDream-M8.cmd` and select an independent project copy beneath `%LOCALAPPDATA%\DayDream-M8\projects`. The isolated profile lives under `DayDream-M8\profile`. Approved changes write real files in the selected copy.

Follow the selected run from the canvas to its participating terminal. Open **Alt+1 → 모바일 · 자동화** for devices, scoped sharing, bots, schedules and outstanding PC receipts. Review file changes and recover or undo them under **승인 · 파일 · 복구**. The commands above open JSON help, the interactive TUI, the same profile in a browser, shutdown and offline recovery respectively. Stop the daemon before offline recovery or switching previews.

Remote access is opt-in. Use your own trusted HTTPS reverse proxy to the mobile listener only (default `127.0.0.1:8766`), preserving the public Host and HTTPS scheme. Keep PC ports 8768 and 8765 private. Scan a fresh QR code and confirm the phone's six digits on the PC. Share only the intended runs and revoke unused devices. Terminal input remains on the PC. Refresh an outdated mobile shell and check the original receipt before considering a retry. Signed automation events require explicit setup. Set `DAYDREAM_M8_WEBHOOK=1` before starting the daemon only when needed.
