# M0 · DayDream v1.0.0 소스와 의존성

[기준 커밋 746d49d](https://github.com/ChungRyeung/DayDream/tree/746d49d157fb0a409df37ff38ba0c9ed191e698c)의 Git 객체를 읽었다. **481개 파일 중 TS·JS 계열 358개, 물리 103,262줄**을 TypeScript 7.1.2 구문 트리로 분석했다. 이 수에는 형식 선언과 시험이 포함된다. [파일별 원자료](baseline.json)에 모든 경로와 분류를 남겼다.

## 재현

DayDream 루트에서 기존 Node 26.13.x 및 TypeScript 7.1.2를 사용한다. 다른 브랜치에서도 같은 커밋의 Git 객체가 필요하다. 원본 모듈과 템플릿을 실행하거나 설치하지 않는다.

```powershell
node migration/m0/inventory/census.mjs --check
node --test migration/m0/inventory/census.test.mjs
```

`--check`를 생략하면 이 문서와 JSON을 다시 생성한다. 파일명, 소스, 모듈 참조는 Git 객체에서만 읽는다. 외부 의존성의 내부와 사용자 설정은 탐색하지 않는다.

## 이전 단위

| 분류 | 파일 | AST 분석 대상 | 처리 |
|---|---:|---:|---|
| daemon | 126 | 126 | 코어로 이전 |
| shared | 3 | 3 | 계약·규칙으로 이전 |
| cli | 17 | 17 | CLI·TUI로 이전 |
| desktop | 74 | 74 | 데스크톱 기능별 대체 |
| mobile | 11 | 6 | 모바일 PWA 유지 |
| declaration | 10 | 10 | 형식 계약 대조 |
| test | 101 | 101 | 기대값 보존 |
| tool | 18 | 18 | 개발 도구·런타임 헬퍼 구분 |
| template | 6 | 3 | 예제 보존 |
| helper | 4 | 0 | Windows 헬퍼별 대체 |
| setup | 8 | 0 | 설치·실행 호환 |
| vendor | 4 | 0 | 제3자 고지·교체 검토 |
| assets | 23 | 0 | 화면·배포 목록 검토 |
| docs | 57 | 0 | 문서 갱신 |
| config | 19 | 0 | 설정·형식 보존 |
| other | 0 | 0 | 직접 확인 |

- `web/mobile/`의 정적 파일은 mobile에 포함한다. 선언, 시험, 외부 배포물은 별도 분류한다. JS 112개는 웹 구현 80개, 시험 31개, xterm 배포물 1개다.
- 물리 줄 수는 공백·주석을 포함하며 끝 개행 뒤 빈 항목을 제외한다. CSS·HTML·구성·문서·바이너리·제3자 코드는 경로와 분류만 수록한다. Windows 헬퍼는 물리 줄 수만 기록한다.
- `summary.reach`의 집합은 명시적 실행 참조를 따라간 잠재적 의존 파일이다. 시작점 자신과 조건부 로딩까지 포함한다. 실제로 매번 실행되는 횟수나 호출 순서를 뜻하지 않는다.

| 시작점 | 도달 가능 파일 |
|---|---:|
| [`cli/main.ts`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/cli/main.ts) | 157 |
| [`daemon/main.ts`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/main.ts) | 139 |
| [`web/app.js`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/app.js) | 75 |
| [`web/mobile/boot.js`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/mobile/boot.js) | 6 |

## 공통 규칙의 이전 순서

데몬 또는 공통 코드가 직접 읽는 웹 실행 모듈이 **7개**다. 웹 UI를 정리하기 전에 각 규칙의 소유자와 소비자를 분리한다. 첫 비교 대상은 `callActivity`다. 사용량의 시도 횟수와 전송 건수를 각각 대조한다. 이후 예산, 리뷰, 그래프 판정으로 넓힌다.

| 웹 실행 모듈 | 직접 호출 파일 수 | 대표 참조 |
|---|---:|---|
| [`web/candidate-gate.js`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/candidate-gate.js) | 2 | [`daemon/team-evidence.ts#3`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/team-evidence.ts#L3) |
| [`web/cost-policy.js`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/cost-policy.js) | 3 | [`daemon/budget.ts#3`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/budget.ts#L3) |
| [`web/fragments.js`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/fragments.js) | 1 | [`daemon/subflows.ts#16`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/subflows.ts#L16) |
| [`web/graph.js`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/graph.js) | 30 | [`daemon/bot-plan.ts#19`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/bot-plan.ts#L19) |
| [`web/mobile/state.js`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/mobile/state.js) | 3 | [`daemon/remote-notify.ts#4`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/remote-notify.ts#L4) |
| [`web/review-merge.js`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/review-merge.js) | 3 | [`daemon/flow-reuse.ts#2`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/flow-reuse.ts#L2) |
| [`web/usage-activity.js`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/usage-activity.js) | 1 | [`daemon/usage-report.ts#6`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/usage-report.ts#L6) |

## 정적 의존성 및 효과 후보

| 참조 | 위치 수 |
|---|---:|
| 정적 import | 2377 |
| 런타임 재내보내기 | 3 |
| 형식 참조 | 518 |
| 동적 import | 71 |
| require | 17 |
| 모듈 상대 파일·폴더 | 37 |
| 워커 | 0 |
| 서비스 워커 | 1 |

`refs`는 참조 종류, 대상, 1부터 시작하는 행 번호 순이다. 전체 `import type`과 `import('…').Type`은 type으로만 처리한다. 인라인 type이 섞인 문장은 type과 실행 참조를 모두 기록한다. 개별 type만 지워져도 빈 import의 평가가 남을 수 있다. 재내보내기 대상, 동적 로딩, 서비스 워커와 `import.meta.url` 기반 파일을 각각 분리한다.

`exports`는 모듈에서 선언하거나 명시적으로 내보낸 실행 심벌이다. `errors`는 특정 오류 생성·검사 호출의 대문자 코드 후보, `signals`는 브라우저·시간·환경·난수·파일·프로세스 등 의존성별 첫 구문 위치다. 해당 이름으로 별칭이나 지역 변수를 정의하면 오차가 생길 수 있다.

**Node 실행 파일에 의존하는 진입점** · [`cli/antigravity.ts#378`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/cli/antigravity.ts#L378), [`daemon/bot-conditions.ts#50`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/bot-conditions.ts#L50), [`daemon/checks.ts#155`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/checks.ts#L155), [`daemon/cloud.ts#271`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/cloud.ts#L271), [`daemon/engine.ts#136`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/engine.ts#L136), [`daemon/local-actions.ts#58`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/local-actions.ts#L58), [`daemon/remote-view.ts#465`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/remote-view.ts#L465), [`daemon/resources.ts#717`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/resources.ts#L717), [`daemon/review.ts#73`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/review.ts#L73), [`daemon/sessions.ts#910`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/sessions.ts#L910), [`daemon/studio.ts#158`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/studio.ts#L158), [`daemon/team-hooks.ts#35`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/team-hooks.ts#L35)

## 직접 확인할 경계

기준 커밋에서 디렉터리 참조 14개와 계산된 대상 5개를 찾았다. 리터럴 상대 파일 중 Git 목록에 없는 대상은 없었다. 다음은 각 경계를 소스에서 직접 확인한 결과다.

- 데몬 5곳은 앱 경로 제외와 제공자 정책, PC 정적 파일·모바일 자산·예제 경로다. 네이티브 배포 목록과 경로 보호 규칙을 함께 갱신해야 한다.
- [`test/tui.test.ts#192`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/tui.test.ts#L192)의 동적 참조 두 곳은 `web/views.js`와 `web/mobile/view.js`를 불러온다. 나머지 세 곳은 아이콘 도구와 웹 시험의 파일명 조합이다.
- `summary.unresolved` 목록은 위 수동 판정을 반영해 지우지 않았다. 두 버전의 배포 범위를 대조할 때 다시 확인한다.

| 참조 위치 | 종류 | 대상 |
|---|---|---|
| [`daemon/file-manifest.ts#53`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/file-manifest.ts#L53) | asset | `./` |
| [`daemon/pc-controls.ts#30`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/pc-controls.ts#L30) | asset | `web/` |
| [`daemon/provider-policy.ts#21`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/provider-policy.ts#L21) | asset | `./` |
| [`daemon/remote.ts#53`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/remote.ts#L53) | asset | `web/mobile/` |
| [`daemon/server.ts#347`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/daemon/server.ts#L347) | asset | `templates/금액 계산/` |
| [`test/provider-policy.test.ts#18`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/provider-policy.test.ts#L18) | asset | `templates/금액 계산/` |
| [`test/provider-policy.test.ts#110`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/provider-policy.test.ts#L110) | asset | `./` |
| [`test/provider-policy.test.ts#122`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/provider-policy.test.ts#L122) | asset | `daemon/` |
| [`test/provider-policy.test.ts#134`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/provider-policy.test.ts#L134) | asset | `./` |
| [`test/remote-cli.test.ts#57`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/remote-cli.test.ts#L57) | asset | `./` |
| [`test/tui-cli.test.ts#153`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/tui-cli.test.ts#L153) | asset | `./` |
| [`test/tui.test.ts#194`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/tui.test.ts#L194) | dynamic | `동적 경로` |
| [`test/tui.test.ts#195`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/tui.test.ts#L195) | dynamic | `동적 경로` |
| [`test/updates.test.ts#106`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/updates.test.ts#L106) | asset | `./` |
| [`test/updates.test.ts#185`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/test/updates.test.ts#L185) | asset | `./` |
| [`tools/icons.mjs#8`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/tools/icons.mjs#L8) | asset | `동적 경로` |
| [`tools/release.mjs#10`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/tools/release.mjs#L10) | asset | `./` |
| [`web/tests/daydream.test.js#7`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/tests/daydream.test.js#L7) | asset | `동적 경로` |
| [`web/tests/mobile.test.js#8`](https://github.com/ChungRyeung/DayDream/blob/746d49d157fb0a409df37ff38ba0c9ed191e698c/web/tests/mobile.test.js#L8) | asset | `동적 경로` |

- URL 기반 디렉터리·동적 대상은 실제 제공 경로와 대조한다. `process.execPath` 사용처에서 사용자 JS 훅, 검사기, JavaScript CLI가 외부 런타임을 필요로 하는지 따로 확인한다.
- 파일 안의 실행 문자열, 동적 계산 경로, 폴더를 통째로 서비스하는 경로, 번들 내부, HTML 로딩과 CSS 연결은 완전한 실행 그래프에 포함되지 않는다. HTML 시작점과 서비스 워커의 자산은 배포 허용 목록을 따로 확인한다.
- AST는 구문 기반이다. 모듈 해석·진단·런타임 동작과 모든 오류 코드의 확인은 후속 작업이다. 심벌 재수출의 별칭 전파와 콜백, 권한, 비동기 **실제 순서**는 U1~U9 등의 고정 입력으로 별도 대조한다. 정적 신호만으로 결함을 판정하지 않는다.
