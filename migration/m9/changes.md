# DayDream 1.1.0 · Windows x64

## 변경 사항

- Rust 기본 작업실에서 로컬 폴더와 파일을 열고 캔버스 초안을 구성한 뒤 전체 작업실에 전달할 수 있습니다.
- 전체 작업실과 참여 CLI, 모바일·자동화와 TUI가 같은 프로필, 실행 엔진과 승인 영수증을 사용합니다. 새 프로필 세대에서 기존 기기와 예약을 자동으로 재개하지 않습니다.
- 이전 단계에서 기존 DB·소유권·승인 상태를 확인하고 검증한 사본을 남깁니다. 새 버전은 기존 위치에서 읽고 쓰며 기존 백업을 덮어쓰지 않습니다.
- Windows x64 ZIP은 동봉 런타임, 진단 및 복구 명령, PWA 자산과 제3자 고지를 포함합니다. 기본 실행에는 브라우저와 Node 프로세스가 필요 없습니다. 전체 작업실은 동봉한 Node 연결부를 사용합니다.

## Release notes

- Open local folders and preview files in the default Rust desktop. Build a workflow draft and hand it to the full workbench.
- The canvas, participating terminals, mobile controls, automation and TUI share the active execution engine and approval receipts. Reconnect trusted devices and review schedules before resuming.
- Verify the profile, database, ownership registry and outstanding approvals before activating in place. Keep verified backups and current receipts.
- The Windows x64 archive includes diagnostics, recovery, mobile assets, third-party notices and a local compatibility runtime. The default board starts without a browser or Node process. The full workbench uses the bundled Node adapter.

[사용 및 이전 안내 / Migration and recovery](windows.md)
