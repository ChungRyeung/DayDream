# M6 · Rust 실행 엔진과 Windows 프로세스

[시작과 복귀](windows.md) · [설계](blueprint.md) · [자식 프로세스](job.md) · [참여 CLI](pty.md) · [로컬 제공자와 파일](local.md) · [작업 트리](workspace.md)

## 1. 전환 범위

`DayDream-M6.cmd`는 별도 프로필에서 기존 PC 데몬, 네이티브 작업실, Rust 실행 엔진을 연결한다. `DayDream-M6.cmd web`은 동일한 실행을 PC 웹으로 연다. 기존 시작 파일과 M5 압축본은 유지한다. 실행 중 엔진을 바꾸거나 같은 작업을 두 엔진에서 실행하지 않는다.

| 기능 | M6에서 Rust가 담당 | 기존 PC 데몬·UI에 남음 |
|---|---|---|
| 워크플로우 | 의존성 순환 차단, 다음 역할 배정, 조합·검사 장벽, 하위 흐름 깊이·중복 및 고정 버전 구조 확인 | 템플릿·분기·확장, 저장된 정의 및 승인 증거, 작업별 입출력, 결과 전달 |
| 호출 제어 | 중복 회차·한도·보류분, FIFO 병렬 슬롯, 단조 시계 기한, 취소된 실행의 새 등록 차단, 실패 유형과 재시도 대상 | 과금 원장, 요청 서명과 권한, 중지 신호 전달, 프로토콜별 응답 처리 |
| 작업 폴더 | 독립·비공개·개체 대여 선택, 새 격리 디렉터리에 선택 파일 생성, Git 명령의 실행 및 회수 | 실경로·비밀 검사, 대상 검증, 캐시와 작업 트리 소유권·잠금·정리 이력 |
| 자원 | M5 계측과 한도 계산, 검사·역할·세션 진입 판정, 실제 자식 PID 등록 | 슬롯 표시와 보류 사유, 로컬 잠금, 기존 예산·동의의 최종 확인 |
| CLI와 모델 | Windows Job, 양방향 표준 입출력, ConPTY, 실행 프로필 분류, 로컬 소켓과 소유자 확인 | 로그인 상태 조회, 요청 생성, HTTP와 모델별 구문 분석, 계정·키 참조, 동의와 직접 입력 |
| 파일 | 읽기 전용 NTFS 사전 확인 | 후보 작성과 리뷰 저장. 수동 인계 사본의 기존 파일 교체에는 C# 트랜잭션 도우미를 사용한다. 원본 변경·복원은 비활성화했다. |

## 2. 실제 실행 순서

[어댑터](../../daemon/rust-host.ts)가 시작 시 검증한 전용 실행 파일과 상속한 표준 입출력으로 통신한다. [엔진](../../native/engine/src/lib.rs)은 실행마다 새 번호를 부여하고, [그래프](../../native/engine/src/graph.rs)의 준비된 작업 ID만 돌려준다. TS 어댑터가 실제 역할 또는 검사를 처리한 뒤 완료를 보고한다. 선행 작업의 완료를 받아야 후속 역할이 배정된다. 최종 리뷰와 사람의 판단, 잘못된 증거의 거부는 기존 계약을 지킨다.

1. PC가 선택한 프로젝트 사본과 전송 범위, 연결, 하위 워크플로우 버전과 권한을 고정한다. Rust가 독립 복제 또는 비공개 작업 트리 전략을 결정한다.
2. 캔버스는 생산 역할, 후보별 조립 및 검사, 조기 리뷰 의존 관계를 제출한다. 조건이 거짓이면 기존 분기 규칙이 해당 작업을 건너뛴다. 고정 팀은 병렬 작성과 조합 검사, 읽기 전용 리뷰를 배정한다.
3. Rust 병렬 슬롯과 PC 전체 자원 정책을 통과해야 한다. 역할이 질문을 올리면 병렬 슬롯을 반환하고 답변 후 다시 받는다. Alt+7에서 현재 실행 수, 연결된 프로세스, 대기 사유를 보고 실행과 노드로 이동한다.
4. 데몬이 비용과 자격을 다시 확인한다. Rust는 공식 CLI, 로컬 모델, 선택 API를 구분한다. 입력권·지정 모델·사용 범위·승인 대상을 다른 경로로 대체하지 않는다. 계정별 자격과 직접 참여 가능 여부는 [제공자 어댑터](../../daemon/providers.ts)와 [터미널](../../daemon/studio.ts)이 더 좁힐 수 있다.
5. Windows 자식은 일시 정지 상태로 만들고 Job 등록과 데몬 확인을 거친다. [양방향 연결](../../daemon/rust-duplex.ts)은 Codex 세션 및 사용량 조회에 같은 제어를 적용한다. 창을 다시 열 때 CLI를 재실행하지 않는다. 취소와 시간 만료 때 전체 작업 트리의 회수를 확인한다.
6. 실패하면 [정책](../../native/engine/src/policy.rs)이 남은 횟수, 경과 시간, 이전 오류 지문, 담당 역할을 판정한다. 같은 실패를 반복하거나 도구 승인이 거부된 경우 자동 재시도하지 않는다. 종료를 확인할 수 없으면 해당 데몬의 신규 작업을 차단한다.

제어 프레임은 4 MiB로 제한한다. 선택 파일 복제 명령은 사전에 검사한 텍스트와 상대 경로를 받는다. 모델 대화, PTY 출력, 계정 키는 실행 엔진에 보내지 않는다. 프로세스 표준 입출력과 사용량 조회는 각각의 전용 연결을 사용한다. 실행 엔진 장애 시 기존 엔진이 자동으로 요청을 다시 보내지 않는다. M5에서 계산만 대조하는 공통 규칙의 복귀 동작은 그대로 유지한다.

## 3. 전환판의 제한

- **원본 적용 금지**가 M6의 인수 조건이다. 코드·파일·일괄 적용과 복원 요청은 화면과 데몬 양쪽에서 차단한다. 격리 사본의 변경을 검토하며 M5의 기존 프로필과 기록을 자동으로 섞지 않는다.
- 별도 계정이나 모델을 설치하지 않는다. 실제 구독·조직 자격, API의 등록 키, 요금 동의가 필요한 작업은 원래의 제한을 따른다. M6 시작 스크립트는 원격 리스너와 외부 웹훅을 자동으로 시작하지 않는다.
- 이 단계에서는 서명된 독립 앱으로 배포하지 않는다. Node.js 26.x가 여전히 필요하다. Windows API 호출은 호스트별 경계에 제한한다. 실행 엔진 본체는 unsafe 코드를 금지한다.
- 엔진의 실행 상태는 메모리에 있다. 앱 재시작 후 중단된 요청을 임의 재전송하지 않는다. 쓰기·저장소 이전은 M7 대상이다.

## 4. 재현

이미 준비된 도구와 Cargo 캐시를 사용한다. Windows x64 PowerShell에서 저장소 루트를 기준으로 실행한다.

```powershell
Push-Location native
cargo clippy --workspace --offline --locked --all-targets -- -D warnings
cargo test --workspace --offline --locked --all-targets
cargo test --workspace --offline --locked --doc
$env:DAYDREAM_SIGNED_NODE = (Get-Command node.exe).Source
cargo test --offline --locked -p dd-owner --lib -- --ignored
.\build-preview.ps1
Pop-Location
node migration/m6/dag.mjs
$env:DAYDREAM_M6 = '1'
$env:DAYDREAM_M6_ROOT = (Resolve-Path test).Path
node migration/m6/dag.mjs --rust
node --test --test-concurrency=2 test/rust-engine.test.ts test/rust-job.test.ts test/rust-duplex.test.ts test/rust-pty.test.ts test/rust-workspace.test.ts test/rust-local*.test.ts test/native-lifecycle.test.ts
Remove-Item Env:DAYDREAM_M6, Env:DAYDREAM_M6_ROOT, Env:DAYDREAM_SIGNED_NODE
node tools/transition.mjs
```

## 5. 관측 결과

160개 합성 그래프에서 준비 순서와 중복 여부를 비교했다. 격리 프로젝트에서는 잘못된 테스트의 수정 재시도, 같은 오류 중단, 부분 재실행, 일시 정지와 취소, 질문 응답, 역할 간 데이터 전달, 변경 검토와 원본 보호를 확인했다. Windows의 실제 ConPTY와 Job을 사용했다. 모델 응답은 로컬 시험용 프로세스 및 어댑터다.

[비교 스크립트](dag.mjs)의 5개 작업을 100회 처리한 결과는 JS 1.11 ms, 준비된 Rust 프로세스 왕복 포함 50.85 ms다. Node 클라이언트 최대 RSS는 각각 46.21 MiB, 86.67 MiB다. 추가 모듈과 직렬화 오버헤드가 있으며, Rust 프로세스 메모리는 별도다. 실모델 비용이나 전체 앱의 속도·메모리 절감으로 환산하지 않는다.

## 6. 남은 인수

실제 Codex·Claude Code·Gemini CLI 계정과 유료 API, Ollama·LM Studio의 실제 추론, 장시간 부하·절전 복귀·비정상 재시작의 전 조합은 별도 인수 대상이다. 추가 설치가 필요한 proptest, 분기 커버리지 및 LLVM PGO 도구를 사용하지 않았다. 결정적 생성 입력과 Windows 통합 시험 결과를 별도로 남긴다.
