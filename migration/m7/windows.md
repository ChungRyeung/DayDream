# DayDream M7 · Windows x64 격리 전환판

## 시작

1. Windows x64, Windows 기본 SQLite의 JSON 기능, 로컬 NTFS, PATH에 있는 Node.js x64 26.13 이상 26.x가 필요합니다. ZIP과 별도 SHA-256을 비교한 후 새 폴더에 전체 압축을 풉니다. 이 실행기는 도구나 모델을 설치하지 않습니다.
2. **DayDream-M7.cmd**를 엽니다. 처음 열면 %LOCALAPPDATA%\DayDream-M7 아래에 전용 profile, ownership, projects 폴더가 준비됩니다. 다른 전환판이 8768 포트를 사용하면 먼저 해당 실행기로 종료하세요.
3. projects 아래에 **독립된 프로젝트 복사본**을 준비하세요. 예를 들어 %LOCALAPPDATA%\DayDream-M7\projects\demo 폴더를 선택합니다. projects 자체, 실제 작업 폴더로 연결된 링크, 키·비밀 값이 포함된 사본은 사용하지 마세요. 선택한 복사본의 파일은 승인하면 실제로 바뀝니다.
4. 캔버스에서 역할과 연결을 구성합니다. 역할을 직접 참여로 설정하면 실행 중인 노드와 참여 CLI가 연결됩니다. Alt+7에서 자원과 대기열을 확인할 수 있습니다. CLI 입력이나 응답 채택 후 검사와 필수 리뷰를 마치고 결정합니다.
5. **Alt+1 → 승인 · 파일 · 복구 → 변경 검토 · 승인**에서 파일, 검사, 승인 세대, 기존 실패, 적용 후 검사 여부를 확인합니다. 최종 확인에서만 승인합니다. 검토 중 파일이나 검사 조건이 바뀌면 다시 준비하세요. 백업 생성과 읽기 검증이 먼저 끝나야 파일을 교체합니다.
6. 같은 위치에서 **영수증 · 복구 · Undo**를 엽니다. 복원할 묶음 번호를 선택하거나 비워 두어 남은 전체를 되돌립니다. 이동의 양쪽은 한 묶음입니다. 적용 후 검사 실패는 영수증에서 확인하세요. 추가로 저장한 파일을 자동으로 되돌리지 않습니다.

## 중단과 복귀

- 응답이 끊겨도 다시 승인하기 전에 현재 실행의 영수증, 진행 중인 쓰기, 변경 파일을 확인합니다. 실제 파일과 기록이 다르면 복구 검토에서 관찰 결과를 확인하고 복원 또는 현재 상태 유지를 명시적으로 선택합니다.
- 같은 프로필의 웹 화면은 작업실의 웹 버전으로 복귀 또는 **DayDream-M7.cmd web**으로 엽니다. **DayDream-M7.cmd down**으로 데몬을 종료합니다. 종료와 자식 프로세스 정리가 확인된 뒤 **DayDream-M7.cmd recovery**를 실행하면 서버 없이 복구 화면을 엽니다. 정상 프로필에서 먼저 시도하세요.
- 버전, 소유권, 저장 결과가 불명확하면 쓰기와 재시도를 중단합니다. 프로세스 종료 후 profile 전체, DB 옆 WAL·SHM, backups, ownership 전체와 해당 프로젝트 사본을 함께 보존하세요. 임의로 잠금이나 DB 파일을 지우지 마세요.
- M6는 별도 프로필의 검토 전용 실행기입니다. 기존 기본 프로필과 M7 사이에 진행 중인 작업이나 승인, 영수증을 옮기지 마세요. 자동 전환과 원격 쓰기는 이 전환판의 범위에 포함되지 않습니다.

## English

Verify the ZIP checksum and extract everything to a fresh directory. Use Windows x64, local NTFS, system SQLite with JSON support and Node.js x64 26.13 or newer 26.x. Start DayDream-M7.cmd. Choose a separate copy under %LOCALAPPDATA%\DayDream-M7\projects. Approving a change writes real files in that copy. Keep the original working directory, credentials and other profiles separate.

Open Alt+1, then 승인 · 파일 · 복구. Follow the active run from its canvas and participating CLI into review. Check the final changes and tests before approval. A verified backup precedes file changes. Open the same receipt to undo selected groups or recover an interrupted operation. Recheck current files before deciding to restore or keep them. Never replay an uncertain write.

Use DayDream-M7.cmd web to return to the same web session and DayDream-M7.cmd down to stop. Once stopped, use DayDream-M7.cmd recovery for offline inspection. Preserve the complete profile including WAL, SHM, backups, ownership and project copies together if compatibility or ownership checks fail. No automatic profile migration is performed.
