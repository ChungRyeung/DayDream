# M0 · TypeScript와 JavaScript의 기준 동작

[기준 입력과 결과](v1.0.0.json)는 DayDream v1.0.0 (`746d49d`)의 함수와 합성 입력으로 얻었다. JSON의 `runtime`에는 기록 당시 Node, ICU와 시간대 데이터 버전이 있다. 각 `cases.U1`~`cases.U9`는 `input`과 `expected`로 이루어진다. 이후 Rust에서도 동일한 입력을 읽고 같은 필드와 단위로 결과를 비교한다.

## 재현

기존 DayDream 의존성이 준비된 Windows x64와 Node 26.13 이상 26.x 환경에서 저장소 루트를 기준으로 실행한다.

```powershell
node --test migration/m0/contracts/baseline.test.mjs
```

[시험](baseline.test.mjs)은 [기준 함수](baseline.mjs)를 호출하고 기대 결과와의 차이를 출력한다. 결과 파일을 갱신하지 않는다. 불일치가 생기면 첫 차이를 남기고 원본과 전환본을 각각 확인한다. 의도적으로 동작을 바꾸는 경우에는 기존 파일을 유지하고 새 버전 자료와 사유를 추가한다.

## 비교 규칙

| ID | 기준 호출 및 해석 |
|---|---|
| U1 | `portion`에 UTF-16 범위를 전달한다. 24 KiB 경계는 `changePoint`에 모의 세션과 요약문을 넣어 비교한다. 요약 JSON의 머리·꼬리를 뺀 나머지를 ‘가’와 마지막 0~2개의 ‘x’로 채운다. |
| U2 | `assignment`와 `canvasAssignment`의 유효 여부를 비교한다. 배정 형식이 유효해도 결제와 실행에는 별도 승인이 필요하다. |
| U3 | `validCostPlan`으로 이상 단가·수량을 검사하고 `forecast`와 `canonicalCost`의 비용과 ID 순서를 비교한다. 1단위는 10⁻⁹ USD다. |
| U4 | 고정 그래프에서 첫 노드의 x를 5 늘리고 노드·배선 목록을 역순으로 바꾼다. 별도 사본 두 개에는 파일 순서 반전과 중복 경로 대입을 각각 수행한다. `semantic`과 `analyze`만 사용하며 폴더는 열지 않는다. |
| U5 | `mergeOpinions`의 첫 등장 순서와 중복·출처·판정 충돌을 유지한다. |
| U6 | 각 입력은 일정식, 시간대, 기준 UTC 시각이다. `nextCron`의 다음 시각을 UTC 밀리초 정밀도로 비교한다. |
| U7 | `callActivity`의 역할 시도·재시도와 호출 건수를 구별한다. `totalSent`는 목적별 건수와 미분류 건수의 합이다. |
| U8 | JSON 문자열을 입력으로 보관한다. 객체 키를 미리 정렬하면 원문 바이트가 바뀐다. `intent`와 `sha`로 원문 결과를 교차 확인하고 `hashBody`의 정렬 결과도 따로 비교한다. |
| U9 | [세 가지 재생](replay.mjs)을 순차 수행한다. 이전 세대의 늦은 만료 응답, 한글 분할 출력과 동일 입력 순번 재전달, 적용 요청 결과가 유실된 상황의 DB 재연결을 다룬다. |

정수·바이트·상태·오류·배열 순서에 허용 오차를 두지 않는다. U9는 실제 `terminalReader`, `writeTerminalFrame`, `registerStudio`와 `Store`를 사용한다. Fastify 내부 요청과 모의 PTY·스트리밍 디코더를 사용하고 임시 SQLite에 합성 영수증을 남겨 DB를 다시 연다. 영수증을 먼저 읽은 뒤 지연된 중복 요청이 도착해도 적용 콜백은 총 한 번 호출돼야 한다. 시험이 끝나면 생성한 임시 폴더만 정리한다.

실제 ConPTY·IME·브라우저 렌더링, 승인 권한 판정, 네트워크 단절, 파일 교체와 복구, Rust와의 동등성은 후속 인수 시험에 남는다. 기존 사용자 프로필과 프로젝트, 모델, 외부 서버를 사용하지 않는다.
