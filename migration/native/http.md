# DayDream 1.9 이후의 PC HTTP 호환 경로

## 연결 원칙

기본 주소는 `http://127.0.0.1:<PC 포트>`입니다. PC 실행기의 연결 방법과 모바일 포트 분리는 [원격 제어 가이드](../../native/host/REMOTE.md)에 설명되어 있습니다. 이 문서의 경로는 로그인한 PC 사용자의 로컬 클라이언트 전용입니다.

- 요청마다 `Authorization: Bearer <PC 세션 토큰>`을 보냅니다. 요청에 브라우저의 Origin 또는 Sec-Fetch-Site가 있으면 거절합니다. 토큰은 서버 로그, URL이나 프로젝트 파일에 기록하지 마세요.
- 먼저 `GET /api/health`를 읽어 `pcControl.epoch`를 기억합니다. POST는 JSON으로 전송하고 실행별 요청에는 현재 epoch를 `X-DayDream-Control`에 넣습니다.
- 변경 요청마다 새로운 UUID를 `Idempotency-Key`로 지정합니다. 같은 작업을 확인할 때만 기존 키를 다시 씁니다. 키와 경로 및 요청 본문 바이트가 모두 같으면 작업을 반복하지 않고 현재 상태를 돌려줍니다. 다른 요청이 같은 키를 쓰면 409입니다.
- 영수증은 실행기 세션에서 성공한 요청 4,096건까지 유지합니다. 이 한도에 도달하면 429입니다. 새로 시작한 세션에는 이전 영수증이 없습니다. 응답을 놓쳤다면 기존 세션에서 영수증과 실행 상태를 조회하세요. 재시작 후 변경 요청을 자동 전송하지 마세요.

## 조회

아래의 `{id}`는 네이티브 실행 ID이고 `{key}`는 위에서 생성한 UUID입니다. 각 경로의 응답은 네이티브 실행 기록에 있는 정보만 담습니다.

| GET | 내용 |
| --- | --- |
| `/api/providers` | Codex, Claude Code, Ollama 실행 도구 사용 가능 여부. 로그인 상태는 미확인이며 계정 조회를 실행하지 않습니다. |
| `/api/lifecycle` | 서비스 준비 상태, 활동 수, 스케줄러 및 읽을 수 없는 실행 기록 수 |
| `/api/ui/questions` | 현재 질문의 실행, 노드 및 질문 식별자. 봇 질문은 PC에서 처리합니다. |
| `/api/requests/{key}` | 현재 서비스에서 처리한 요청 종류와 처리 직후 버전, 해당 실행의 최신 상태 |
| `/api/runs/{id}/diff`, `/final` | 변경 항목별 작업 종류, 변경 전후 바이트 수, 최종 상태 여부. 코드와 경로는 PC 앱에서 검토합니다. `patch`와 `patchHash`는 null입니다. |
| `/api/runs/{id}/corrections` | 실패 또는 결과 대기 상태의 역할 및 검사 후보. 실제 준비 가능 여부는 미리보기에서 확인합니다. |
| `/api/runs/snapshot`, `/api/events`, `/api/runs/{id}/events` | 전체 현재 상태와 후속 이벤트. 아래 커서 규칙을 따릅니다. |

기존의 실행 목록, 상세, 점검, 컨텍스트, 훅, 사용량과 흐름 버전 조회도 계속 사용할 수 있습니다. 원본 승인 키, 터미널 출력, 질문 본문, 입력 지시와 프로세스의 시도 키는 이 호환 화면에서 내보내지 않습니다.

### 변경 추적

1. `GET /api/runs/snapshot`으로 시작합니다. `epoch`와 `cursor`를 함께 저장합니다.
2. 전체 변경은 `GET /api/events?after={cursor}&epoch={epoch}`로 조회합니다. 전체 이벤트의 다음 커서는 `globalId`입니다. 여러 실행에서 한 번에 발견된 변경은 수집 순서로 번호를 부여합니다.
3. 한 실행만 조회할 때에는 `GET /api/runs/{id}/events?after=0`부터 시작해 실행 안의 `seq`를 사용합니다. 전체 커서와 섞지 마세요.
4. 기본 응답은 JSON 배열입니다. `Accept: text/event-stream`이면 유한한 이벤트 묶음을 보내고 연결을 닫습니다. 이후 `Last-Event-ID`와 동일한 인증 헤더를 넣어 연결합니다. 응답의 `X-DayDream-Cursor`와 `X-DayDream-Epoch`도 확인할 수 있습니다.
5. 전체 기록은 4,096건, 실행별 기록은 128건까지 보관합니다. 0부터 요청하면 보존된 범위만 전달합니다. 커서가 벗어나면 409, 커서 형식 또는 epoch가 틀리면 400입니다. 서비스가 변경되거나 누락이 발생하면 전체 상태를 다시 읽습니다.

## 실행 제어

- `POST /api/runs/{id}/pause`와 `/resume`은 `{"stateVersion":17}` 형태로 최신 버전을 확인합니다. 새 배정만 제어하며 실행 중인 도구를 강제 종료하거나 외부 호출을 시작하지 않습니다.
- `POST /api/runs/{id}/retry/preview`에는 `{"stateVersion":17,"role":"code"}`처럼 현재 버전과 해당 노드 ID를 보냅니다. 응답은 그 시도에 연결된 `planHash`를 돌려줍니다.
- `POST /api/runs/{id}/retry`에는 위 본문에 `planHash`를 추가하고 별도 변경 키를 보냅니다. 해당 역할만 새 시도로 준비합니다. 반환되는 `prepareOnly`와 `requiresNativeStart`는 true입니다. 후속 모델 호출은 PC에서 직접 결정합니다.
- `POST /api/runs/{id}/live`, `/human`, `/cancel`과 `POST /api/flows/validate`, `/api/flows/plan`은 [기존 계약](../../native/host/REMOTE.md)을 따릅니다.

구형 서버에서 요청할 수 있었던 자동 역할 재실행, 임의 파일 읽기, 명령 입력, 훅 실행, 코드 승인과 원본 변경은 이 호환 계층에서 제공하지 않습니다. 허용되지 않은 필드, 미지원 동작, 오래된 버전 또는 이미 처리한 시도는 거절합니다. 모든 TypeScript 경로와 본문 형식이 그대로 호환되지는 않습니다.

## English quick reference

Use the authenticated PC loopback listener. Keep its bearer secret and read the current epoch from the health view. Mutations require a fresh UUID idempotency key and the expected revision. Request receipts and global event cursors belong to one service lifetime. Refresh the snapshot on cursor gaps or restart. Event streams are bounded batches and support reconnection using the last event ID. Diff responses contain change types and sizes only. Retry preview and confirmation prepare one participant in its existing run. Starting a model, reviewing sources and applying edits require the native desktop flow.
