# DayDream 1.1.0 · Windows x64

## 한국어

ZIP과 별도 SHA-256 파일을 대조한 뒤 쓰기 가능한 로컬 NTFS의 **새 전용 폴더**에 압축을 모두 풉니다. 기존 설치 폴더와 사용자 프로필에는 풀지 마세요. 서명되지 않은 실행 파일이므로 배포처와 SHA-256을 확인하세요. 개발 도구와 외부 런타임을 설치하는 단계는 없습니다.

1. **DayDream.exe**를 실행합니다. 폴더를 열고 파일을 미리 보거나 캔버스의 노드, 역할, 모델, 순서를 편집합니다. 이 기본 화면은 Rust로 실행됩니다.
2. **전체 작업실**을 선택합니다. 기존 프로필이 있으면 진행 중인 작업을 먼저 마치고 이전 데몬을 종료합니다. 승인, 적용, 복구가 미완료라면 이전 버전에서 정리하세요. 기본 프로필은 `%LOCALAPPDATA%\ac`입니다. 별도 프로필은 기존과 동일한 절대 경로를 AC_HOME에 지정합니다. M6~M8 실험용 사본을 여기에 덮어쓰지 마세요.
3. 전환 확인에 동의하면 기존 위치에서 백업을 검증하고 프로필을 활성화합니다. 첫 실행은 기기와 예약을 자동 재개하지 않습니다. 미확인 실행은 먼저 요청 기록을 조회합니다. 이미 제출한 승인을 새 요청으로 다시 전송하지 마세요.
4. 전체 작업실에서 전달받은 캔버스와 프로젝트 경로를 확인하고 실행합니다. 참여 CLI에 직접 입력하거나 차이를 검토합니다. **Alt+1 → 승인 · 파일 · 복구**에서 승인하면 선택한 프로젝트에 실제로 반영됩니다. 같은 영수증으로 부분 Undo나 복구를 진행합니다.
5. **Alt+1 → 모바일 · 자동화**에서 봇, 예약과 기기를 재검토합니다. 기기는 다시 페어링합니다. 원격은 신뢰하는 HTTPS 프록시에서 모바일 전용 루프백 포트 8766으로만 연결합니다. PC 포트 8765는 공개하지 마세요. 예약을 재개하려면 기존 데몬을 종료한 뒤 명시적으로 활성화합니다.

### 터미널 사용 예시

```powershell
.\DayDream.exe doctor
.\DayDream.exe check "D:\Project"
.\DayDream.exe --project "D:\Project"
.\DayDream.exe migrate inspect
.\DayDream.exe migrate prepare
.\DayDream.exe migrate verify
.\DayDream.exe migrate activate
.\DayDream.exe workbench
.\DayDream.exe cli help --json
.\DayDream.exe tui
.\DayDream.exe web
.\DayDream.exe down
.\DayDream.exe --enable-automation workbench
```

한 줄씩 필요한 명령만 사용하세요. 기존 프로필의 수동 이전은 inspect → prepare → verify → activate 순서입니다. 준비 단계만 마쳤다면 `migrate rollback`으로 중단할 수 있습니다. 처음부터 비어 있는 프로필에는 activate만 사용합니다. 자동화 활성화는 데몬 시작 시에만 적용됩니다. 명령에서 `cli` 뒤에는 기존 하위 명령과 인수를 그대로 붙입니다.

### 중단과 복구

- 웹훅을 사용할 경우 서명 비밀과 허용 저장소를 별도로 구성합니다. 기존 데몬을 종료하고 `DayDream.exe --enable-automation --enable-webhook workbench`로 시작해야 수신기를 엽니다. 기존 환경 변수만으로 웹훅이 켜지지 않습니다.
- 로컬 기본 화면은 최대 480개 파일 이름, 깊이 8, 항목 8,000개와 파일당 32 KiB 미리보기를 지원합니다. 초안은 노드 48개와 연결 128개까지 편집합니다. 저장하면 폴더 경로와 작업 지시가 `%LOCALAPPDATA%\DayDream-Drafts`에 평문으로 남으므로 인증 정보를 입력하지 마세요.

- `migrate status`에서 active를 확인합니다. prepared 상태에서는 먼저 verify로 기존 사본과 현재 원본이 일치하는지 확인합니다. busy, pending, blocked가 나오면 기존 프로그램에서 작업 상태와 소유권을 확인합니다. 미확정 상태에서 백업이나 잠금 파일을 직접 삭제하지 마세요.
- DB와 백업 인덱스는 프로필의 `.daydream-m9` 아래에 보관합니다. 이전 후에는 기존 백업으로 DB를 덮어쓰지 않습니다. 데몬 종료 후 `DayDream.exe recovery`와 `docs/project-recovery.md`를 사용합니다. 원본과 승인 기록을 함께 유지하세요.
- 전체 작업실, HTTP·터미널 연결부와 웹 복귀는 동봉한 Node.js 26.13.0을 사용합니다. 별도 설치나 PATH 변경은 필요 없습니다. 선택한 AI CLI와 Git, 테스트 도구 및 모델은 사용자가 준비한 환경을 이용합니다. 로그인과 토큰은 ZIP에 포함되지 않습니다.
- ZIP을 푼 상태로 사용할 수 있습니다. 별도 복사본이 필요하면 `DayDream.exe install "D:\DayDream-1.1.0"`처럼 존재하지 않는 새 절대 경로를 지정합니다. 기존 설치는 교체하지 않습니다.

## English

The offline board lists up to 480 files, scans 8 levels and up to 8,000 entries, previews 32 KiB per file and edits up to 48 nodes and 128 links per draft. When saved, local drafts under `%LOCALAPPDATA%\DayDream-Drafts` include paths and task instructions in plain text. Keep credentials out of drafts. Inbound webhooks require configured signatures, repository restrictions and both startup flags `--enable-automation --enable-webhook workbench`.

Verify the SHA-256 sidecar and extract the entire archive to a new dedicated local NTFS directory. The application is unsigned. Check its source before running. Keep it separate from existing installs and profiles.

Start **DayDream.exe** to open a local project, preview files and edit the workflow in Rust. Select **전체 작업실** to continue into the full workbench. Confirm the transferred project and draft before starting a run. The full UI, network and terminal adapters use the included Node.js 26.13.0 runtime. The basic desktop does not start it. No system Node.js, Rust, pnpm or C# compiler is required. Provider CLIs, models, Git and project-specific test tools are optional external prerequisites.

Finish outstanding work and stop the previous daemon before switching. Use the existing absolute AC_HOME or the default `%LOCALAPPDATA%\ac`. The desktop can prompt for in-place migration. For manual migration use the four migrate commands above in order. Review inspect results and verify the backup before activation. Use activate alone for an empty profile. Keep the profile and shared ownership registry together. Do not merge preview profiles.

Run `migrate status` to see the current stage. Before activation, a prepared switch can be abandoned with `migrate rollback`. After activation preserve new receipts and use `recovery` with the daemon stopped. Keep the verified snapshots under `.daydream-m9`. Never replace live data with an old snapshot following new edits. Reconcile unresolved requests using their existing receipts.

Review changes and undo from **Alt+1 → 승인 · 파일 · 복구**. Approved actions change actual project files. Review bots, schedules, sharing and device pairing under **Alt+1 → 모바일 · 자동화**. Re-pair phones. Proxy only the mobile listener on loopback port 8766 over trusted HTTPS. Keep PC port 8765 private. Start the daemon with `--enable-automation workbench` only when ready. Use `cli` followed by the original command for other operations. A portable copy can be created with `install` and a new absolute destination.
