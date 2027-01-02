# DayDream · 휴대폰, 개인 봇, 자동화 및 PC 연동

## 연결하기

1. PC에서 신뢰하는 HTTPS 프록시를 구성해 휴대폰용 루프백 포트 `127.0.0.1:8766`으로만 연결한다. 원래 Host 헤더를 유지하고 프록시가 `X-Forwarded-Proto: https`를 직접 설정해야 한다. PC 제어 포트는 노출하지 않는다.
2. 현황 · 기록에서 휴대폰을 열어 HTTPS 원본을 등록한다. 새 연결 정보를 표시하고 휴대폰에서 QR을 스캔한다. 120초 이내에 PC에서 휴대폰의 6자리 코드를 확인한다. 다섯 번 틀리면 새 QR이 필요하다.
3. 실행을 연 뒤 공유 범위를 지정한다. 봇은 ‘봇 · 이전 장치’에서 별도로 공유한다. 휴대폰의 기기 ID와 PC의 목록을 대조한다. 한 번에 기기 8대까지 연결하고 각 기기에 실행 16건과 봇 16개까지 독립적으로 공유할 수 있다. 새 QR은 미승인 QR만 대체한다. 기기별 해제, 프로세스 종료 또는 8시간 만료 시 해당 세션과 권한이 사라진다.
4. 이전 설정을 가져올 때는 ‘봇 · 이전 장치’에 표시된 기기 ID 및 일치하는 원본을 입력한다. 기기 이름과 HTTPS 원본만 복사한다. 세션, 토큰, 이전 승인, 푸시 구독은 새로 발급한다.

PC 명령은 `mobile enable https://host [이전기기ID]`, `mobile legacy`, `mobile pair`, `mobile confirm CODE`, `mobile status`, `mobile revoke DEVICE`(선택한 기기), `mobile revoke`(전체), `mobile disable`을 지원한다. 연결이 꺼지면 웹훅 수신도 중지된다. QR과 확인 코드는 남에게 보여 주지 않는다.

## PC 전용 HTTP 연동

이 절은 로컬 PC용 클라이언트에만 해당한다. 휴대폰 포트와 분리된 PC 포트를 프록시로 노출하거나 토큰을 로그에 남기지 않는다. 토큰은 네이티브 서비스의 다른 작업에도 사용하므로 신뢰하는 PC 프로그램에만 제공한다.

- 프로필의 `.native-v1/endpoint`에 포트, 서비스 PID와 토큰이 순서대로 들어 있다. 호스트는 `127.0.0.1`과 해당 포트를 쓰고 `Authorization: Bearer <토큰>`을 보낸다. `Origin` 또는 `Sec-Fetch-Site`가 있으면 거절한다. POST는 `Content-Type: application/json`을 사용한다.
- 기본 조회는 읽기 전용이다. `GET /api/flows`에서 불변 버전별 ID를 얻고 `GET /api/flows/{id}`, `/versions`, `/versions/1`로 요약을 읽는다. `POST /api/flows/validate`와 `/api/flows/plan`은 `{"graph": …}` 형태의 그래프를 최대 1 MiB까지 받아 검토한다. 실제 실행을 시작하지 않는다.
- `GET /api/runs`에서 실행 ID를 얻는다. `GET /api/runs/{id}/live`에는 참여 노드, 상태 변경 기록 최대 128개, 대기 질문 ID가 포함된다. 같은 실행의 `/context`, `/hooks`, `/checks`는 참조 자료와 검사 상태를 요약한다. 질문 원문은 PC 화면에서 확인한다.
- 아래 실행 변경 요청은 `GET /api/health`의 `pcControl.epoch` 값을 `X-DayDream-Control` 헤더에 넣고 요청마다 새로운 UUID를 `Idempotency-Key`로 보낸다. 서비스 재시작 후에는 토큰과 epoch를 다시 읽고 상태를 확인한다. 성공한 요청과 같은 키·경로·본문을 다시 보내면 현재 상태만 반환한다. 오류 또는 결과 미확인 요청은 자동 재전송하지 않는다. 본문 변경 또는 오래된 상태는 HTTP 409로 거절한다. 접수된 요청은 실패를 포함해 프로필에 4,096건까지 기록한다. 한도에 도달하면 신규 요청에 429를 반환한다.

| POST 경로 | 본문 | 동작 |
|---|---|---|
| `/api/runs/{id}/live` | `{"action":"pause","revision":17}` | `/live`의 최신 revision을 사용한다. 새 작업 배정을 보류한다. 실행 중인 도구는 별도로 중지한다. `resume`으로 수동 배정을 재개한다. |
| `/api/runs/{id}/human` | `{"node":"qa","questionId":"…","answer":"진행"}` | `/live`의 waiting에서 선택한 질문에 한 줄로 답한다. 상태가 바뀌면 질문을 다시 확인한다. |
| `/api/runs/{id}/cancel` | `{"stateVersion":11}` | 현재 상태 버전과 일치하는 작업 사본의 실행을 취소한다. |
| `/api/runs/{id}/pause`, `/resume` | `{"stateVersion":17}` | 현재 버전을 확인하고 새 작업 배정을 보류하거나 다시 허용한다. |
| `/api/runs/{id}/retry/preview` | `{"stateVersion":17,"role":"code"}` | 실패 또는 결과 대기 중인 역할의 재시도 계획 요약과 planHash를 반환한다. |
| `/api/runs/{id}/retry` | `{"stateVersion":17,"role":"code","planHash":"…"}` | 미리보기의 실행 상태와 시도 번호가 유효하면 해당 노드를 새 시도로 준비한다. 외부 호출과 실행 시작은 PC에 남긴다. |

`GET /api/requests/{key}`에서 서비스 재시작 전후의 변경 처리 여부를 확인한다. `GET /api/runs/snapshot`의 cursor 값으로 `GET /api/events?after=값`을 요청하고 다음 조회부터 globalId를 사용한다. 실행 하나의 `/api/runs/{id}/events`는 seq로 이어서 읽는다. JSON과 연결을 다시 여는 유한한 SSE 응답을 지원한다. 전체 4,096건, 실행별 128건을 넘어서면 전체 상태를 다시 읽는다. `/api/providers`, `/api/lifecycle`, `/api/ui/questions`와 각 실행의 `/diff`, `/final`, `/corrections`는 원문을 숨긴 현황을 반환한다.

이 호환 API에는 봇 실행 제어, 터미널 키 입력, 모델 호출, 훅 실행, 승인, 적용 또는 Undo 권한이 없다. 해당 작업에는 네이티브 화면의 기존 권한 절차를 사용한다. 구형 클라이언트는 일부 경로와 반환 필드만 호환된다.

## 실행과 봇 권한

페어링 코드는 5분 동안 유효하다. 연결은 최대 30일이며 PC 서비스가 중단되면 연결 정보와 권한도 사라진다. 휴대폰에서 재접속하면 보류 요청부터 확인한다. 네트워크가 끊어진 상태에서 명령이나 승인 요청을 쌓아 두지 않는다. 새 사본에는 원본 적용 권한이 넘어가지 않는다. 반려 직후 10초 이내에 철회할 수 있다. 봇의 추가 규칙과 질문은 PC가 해당 항목을 관리 기기에 공개한 경우에만 제어한다.


`mobile status`에서 12자리 기기 ID를 확인한다. `mobile share RUN SCOPE DEVICE`로 공유할 실행을 추가하거나 해당 권한만 바꾸고 `mobile unshare RUN DEVICE`로 회수한다. 휴대폰에서 ‘공유된 실행’을 선택하면 해당 건의 최신 상태만 불러온다. 실행을 바꾸면 이전 검토와 답변 입력은 초기화된다. 다른 기기가 같은 실행을 변경하면 이전 승인 정보도 만료된다. 일반 실행과 봇의 공유는 독립적이다. PC 전용 실행, 유료 API 실행과 봇 실행 원문은 공유하지 않는다.

| 실행 범위 | 가능한 작업 |
|---|---|
| `view` | 상태와 노드 진행률 |
| `answer` | 로컬 모델 질문에 현재 시도 번호로 한정한 응답 |
| `review` | 적용 전후 변경 내역 |
| `approve`, `undo` | 변경 내역과 해당 작업 한 종류 |
| `control` | 로컬 실행 계속, 취소, 종료한 작업을 새 사본으로 준비, 질문 응답 |
| `workflow` | PC가 공유한 버전의 실행 계획 확인, 새 사본 또는 역할별 분기 만들기 |
| `decide` | 변경 검토, 줄 의견, 반려, 반려 철회 |
| `full` | 기존 조회·답변·검토·승인·Undo와 로컬 제어. 새 버전 실행과 반려 권한은 별도로 부여한다. |

실행 제어는 모든 에이전트가 Ollama 또는 LM Studio이며 첨부 스킬, 컨텍스트, 훅이 없는 경우에만 허용한다. 실행 계속은 일반 로컬 진행 엔진을 사용한다. 직접 CLI 입력, 외부 검사기 호출 및 결제가 필요한 단계는 PC에서 처리한다. 새 사본은 제어 권한으로만 열린다. 검토 후 상태와 SHA-256이 일치할 때만 120초간 한 번 사용할 수 있는 승인 또는 Undo 티켓이 발급된다. 적용 후 실행할 외부 검사가 등록되어 있으면 PC에서 적용한다.

`mobile manage NAME view|run|manage DEVICE`는 로컬 모델과 수동 실행을 사용하는 공유 가능 봇에 각각 조회, 새 작업 사본 준비, 기존 일정 중지·재개를 허용한다. PC 전용 봇, 이전한 봇, 기억이나 첨부 자료가 있는 봇은 제외된다. 휴대폰은 봇 이름과 진행 상태, 예약 유형을 볼 수 있으며 프로젝트 파일, 기억, 터미널 내용은 받지 않는다. PC에서 봇 설정을 편집하면 다시 공유해야 한다. `mobile unmanage NAME DEVICE`로 특정 봇만 회수할 수 있다. 휴대폰의 봇 선택 메뉴에서 일정, 오늘의 사용 횟수, 현재 설정에서 실행한 최근 8건의 시간과 결과 상태를 확인한다. 기기별로 기존 일정 중지·재개와 실행 준비 권한을 구분한다. 이전 설정의 실행 내용과 봇 실행 ID는 전달하지 않는다.

기기가 한 대일 때만 이전 CLI 형식으로 `DEVICE` 없는 `share`, `manage`를 사용할 수 있다. 이 형식은 해당 기기의 같은 종류 공유 목록을 **교체**한다. 인수 없는 `unshare`와 `unmanage`도 기기 한 대에서만 해당 목록 전체를 해제한다.

## 일정과 웹훅

‘개인 봇 · 일정 → 자동화 · 가져오기’에서 제어한다.

- `bot policy NAME always|changed LIMIT TIMEZONE`은 하루 실행 예약 횟수와 파일 변경 조건을 지정한다. 0은 횟수 제한 해제다. 날짜는 설정한 시간대를 사용한다. 변경 조건은 등록 시 선택한 작업 파일과 테스트의 상태를 기준으로 삼는다. 파일 변경은 설정한 주기마다 검사한다. PC에서 한 번 실행하면 변경이 없어도 예약 횟수를 차감한다.
- `bot every NAME MINUTES`, `bot cron NAME EXPR TIMEZONE`, `bot pause NAME`, `bot resume NAME`, `bot history NAME`은 각각 반복 예약, Cron 예약, 일시정지, 저장된 예약 재개, 최근 64건 기록을 제공한다. 한 봇에서 동시 실행과 모호한 예약의 자동 재시도를 막는다. 실행 전 예약을 저장하며 준비 실패도 횟수에 포함한다.
- `bot mode NAME manual|local`로 기본 수동 준비와 PC 전용 로컬 자동 진행을 선택한다. 자동 원본 적용과 유료 API를 허용하지 않는다.
- `bot webhook NAME EVENT OWNER/REPO REPOSITORY_ID ACTOR_ID`로 PC에서 수신 대상을 정한다. 일정과 웹훅은 상호 교체된다. `bot webhook NAME off`로 끈다. 봇에 전달되는 정보는 이벤트 발생 사실뿐이다. 원격 본문과 명령은 워크플로우에 넣지 않는다.

HTTPS 프록시에서 아래 POST 경로를 허용하고 서명된 본문을 변경하지 않는다. 호스트 프로세스를 시작하기 전에 환경 변수를 별도 관리한다. 비밀값은 각 서비스에 대해 서로 다른 32바이트 이상의 키를 사용하며 프로젝트 파일에 기록하지 않는다.

| 경로 | 환경 변수 | 이벤트와 식별자 |
|---|---|---|
| `/hooks/github` | `AC_BOT_WEBHOOK=1`, `AC_BOT_WEBHOOK_SECRET` | `issue_comment`, `issue_opened`, `pull_opened`, `workflow_failure`와 숫자 저장소 ID 및 사용자 ID |
| `/hooks/bitbucket` | `DAYDREAM_BITBUCKET_WEBHOOK=1`, `DAYDREAM_BITBUCKET_SECRET`, `DAYDREAM_BITBUCKET_REPO`, `DAYDREAM_BITBUCKET_REPOSITORY`, `DAYDREAM_BITBUCKET_ACTOR` | `bitbucket_pr`과 서버에 등록한 저장소 이름 및 두 UUID |

본문은 JSON 1 MiB 이내다. 서명, 발신자와 저장소 일치 여부, 생성 시각 ±5분, 전달 ID와 원본 이벤트 ID를 검사한다. 요청 경로와 서명 헤더는 GitHub의 `X-Hub-Signature-256`, Bitbucket의 `X-Hub-Signature`에 대응한다. 중복 도착은 새 실행을 만들지 않는다. HTTP 202는 수신 처리 결과이며 실제 예약 여부는 봇 기록에서 확인한다.

## 이전 자료

`bot legacy list`는 종류별 최근 200건의 무결성 확인 자료를 조회한다. `bot legacy inspect KIND ID NAME TEMPLATE`로 검토하고 `bot legacy import KIND ID NAME TEMPLATE DIGEST`로 해당 내용을 확정한다. 네이티브 화면은 검토 후 확인 버튼에서 다이제스트를 자동 전달한다.

- `automation-v1` 및 `bot-rule`은 TEMPLATE에 `-`를 쓰면 지정한 흐름 버전을 읽는다. 기존 봇 이름을 입력하면 해당 봇의 워크플로우를 기반으로 사용한다.
- `personal-bot`은 같은 프로젝트 폴더의 기반 봇에 이전 에이전트 제공사와 모델을 대입한다. `bot-item`은 완료된 기억만 명시적으로 가져올 수 있다. 채팅 및 미결 항목은 실행 명령으로 변환하지 않는다.
- 새 봇은 PC 전용 수동 봇으로 저장하고 일정은 항상 중지한다. 기존 외부 전제 검사, 비용 제한, 개별 조건과 기억 의존성이 있는 규칙은 수동으로 유지한다. 웹훅은 새로 승인한다.
- 목록과 가져오기 검토에서 간격·Cron·파일 변경 확인, 시간대, 일일 한도, 미결 실행과 호환되지 않는 조건을 확인한다. 호환 가능한 파일 규칙은 1분 주기로 바뀐다. 기존 일일 한도와 해당 날짜 사용량을 유지한다. 미지원 조건은 일정을 복사하지 않으며 새 일정을 직접 정의해야 한다.
- 이전된 봇은 일정이나 설정을 변경해도 항상 중지 상태다. PC에서 **개인 봇 → 자동화 · 가져오기 → 예약 재개**에서 일정, 실행 방식, 작업 폴더와 한도를 검토하고 **확인 후 재개**를 선택한다. CLI는 `bot schedule-review NAME`의 첫 줄을 `bot schedule-approve NAME DIGEST`로 전달한다. `resume`만으로는 이전된 규칙을 시작할 수 없다. 파일이나 설정이 변경된 경우 다시 검토한다.

## 선택형 푸시 알림

PC에서 `DAYDREAM_WEB_PUSH_CONTACT`를 유효한 `mailto:` 연락처로 설정한 후 새로 연결한다. 휴대폰의 ‘실행 알림’에서 주제를 골라 브라우저 권한을 승인한다. 서비스 워커와 Push API가 지원되어야 한다. 푸시 서비스에 연락처와 인증용 공개키가 전달되며 본문은 비어 있다. 웹 푸시는 Google FCM, Mozilla Push, Apple Web Push 경로만 허용한다. HTTP 리디렉션과 프록시 경유를 허용하지 않는다. 구독은 세션 메모리에 유지하며 기기별로 여러 실행의 상태 변화를 모아서 각 알림은 최소 30초 간격으로 제한한다. 앱은 Windows CNG에서 생성한 세션용 키로 VAPID 서명을 수행한다. 프로젝트 이름, 파일, 질문, 답변 및 코드 변경은 푸시에 포함되지 않는다.
