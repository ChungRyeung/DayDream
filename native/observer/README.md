# dd-observer · M2 읽기 전용 출력 처리

M2에서는 [데몬](../../daemon/native-view.ts)의 출력 페이지를 [전용 파이프](../desktop/src/shell/pipe.rs)로 받고 [Mirror](src/stream.rs)가 역할과 세션을 대조한 뒤 [dd-terminal](../terminal/src/lib.rs)에 전달한다. 구독자는 프로필·PTY 입력·승인 권한을 받지 않는다. 아래의 독립 Observer 배치 시험과 실제 M2의 단일 파이프를 구분한다. 파이프는 커서 요청과 Base64 변환을 데몬에 두고 슬롯, 세대, 시작·종료 커서와 원본 바이트를 전달한다.

## 연결 규칙

1. 신뢰할 수 있는 실행 자료에서 `Binding`을 만든다. 실행·노드·시도 ID, [워크플로우의 역할·호출 ID](../../daemon/workflow-tty.ts), 터미널 세션 ID와 로컬 읽기 세대를 구별한다. 모델명과 화면 순서로 대상을 추정하지 않는다. 웹의 `epoch`에 해당하는 세대는 슬롯을 새로 배정할 때마다 증가시킨다.
2. `Observer::snapshot`은 지정한 슬롯의 VT 상태를 비우고 커서 0부터 재생한다. `through`는 스냅샷 당시 다시 읽어야 할 마지막 블록 번호다. 한 번에 8개 슬롯을 둔다. 동일 세션의 중복 표시와 기존 슬롯에 대한 과거 세대 등록은 거절한다.
3. `next_batch`는 대기 중인 슬롯을 건너뛰며 최대 4개를 순환한다. 이후 통신 계층은 [웹 리더](../../web/studio.js)처럼 동시 배치를 2개까지 유지한다. 원본 `Read`는 응답과 연결할 로컬 자료다. [v1 커서](../../daemon/studio.ts) 필드는 세션 ID와 `after` 두 개뿐이다.
4. 응답별 ID·`after`를 원래 요청과 대조하고, 디코딩한 바이트를 그대로 `receive`에 준다. 세션 만료도 해당 요청에만 전달한다. 응답이 없거나 취소된 요청은 `interrupt`로 해제한다. 마지막 커서에서 다시 요청할 수 있고 늦은 응답은 버린다. 화면을 닫으면 해당 바인딩으로 `forget`을 호출한다.
5. 커서는 바이트 수와 다르다. 한 블록은 최대 32 KiB이며 한 페이지는 최대 128 KiB 및 256개 블록이다. 서버가 `skipped`를 보고하면 VT 상태를 초기화하고 새 스냅샷까지 `truncated()` 표시를 유지한다. 재생 완료 시점은 화면 파싱이 워터마크에 도달한 순간이다. 그 이후에도 누락 경고가 남을 수 있다. 종료 시 마지막 데이터를 받은 뒤 빈 페이지까지 읽는다.

## 범위와 재현

[U9](../../migration/m0/contracts/v1.0.0.json)의 읽기 측 사례를 [Rust 시험](tests/studio.rs)에 옮겼다. 한글 첫 바이트 뒤 분할, 커서 2에서 재생 완료, 이전 세대 만료 응답 무시를 확인한다. 실제 데몬과의 통신, JSON·Base64 변환, 소유권 검증, U9의 입력 중복 방지 및 적용 영수증 복구는 이 모듈의 시험 범위에서 제외했다.

`native`에서 실행한다.

```powershell
cargo test -p dd-observer --offline --locked
cargo clippy -p dd-observer --offline --locked --all-targets -- -D warnings
```
