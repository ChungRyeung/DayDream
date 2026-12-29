# M2 · PC Studio와 Windows 네이티브 창의 연결

[사용법](../../native/README.md) · [구현 경계](blueprint.md) · [입력·접근성](../m1/uia-smoke.md) · [실제 워크플로우 시험](../../test/native-view.test.ts)

2026-12-27에 Windows x64 개발판을 시험했다. 기준은 v1.0.0의 `746d49d`다. 기존 PC 데몬이 실행을 소유하고 Rust 창은 참여 터미널의 출력과 캔버스 선택을 공유한다. 현재 단계에서는 기존 앱을 대체하거나 배포하지 않는다.

## 실제로 이어지는 경로

1. PC의 라이브 스튜디오에서 현재 팀을 고르면 같은 탭의 `owner`로 네이티브 창을 연다. `/api/studio/native/open`, `sync`, `close`에 기존 PC 전용 검사와 본문 검사를 적용한다. 다른 탭, 독립 CLI, 수거된 실행, 자동화, 소유권이 없는 세션은 구독할 수 없다. 표준 출력에 자체 비밀이 포함될 수 있으므로 터미널 화면을 공유할 때 주의한다.
2. 데몬은 정해진 실행 파일과 로컬 SHA-256 파일이 일치해야만 자식 창을 실행한다. 이 검사는 잘못된 파일 조합을 찾는다. 별도 코드 서명이나 배포자 인증은 후속 범위다. 브라우저 토큰이나 공급자 환경 변수를 자식에 전달하지 않는다.
3. 전용 입출력 파이프로 버전 2를 협상한다. 데몬은 실행·시도·역할·호출·세션과 소유 상태가 맞는 동안 원본 화면 바이트를 복사한다. `studio/read`의 활동 시각 갱신이나 누락 이벤트 기록은 발생하지 않는다. 한 창에 최대 8개, 100ms 주기에 최대 4개, 출력 한 페이지에 최대 128KiB다. 전달이 밀릴 때는 읽기를 제한한다. 커서가 끊기면 잘린 상태를 표시한다.
4. Rust에서는 활성 노드와 같은 역할의 패널을 찾고, 패널을 누르면 실제 연결된 노드로 역추적한다. F8로 포트와 연결을 확인하고 F9에서 상위 역할과 하위 역할을 따라간다. PC의 선택은 `S`, 직접 클릭한 선택은 `PICK`이다. 데몬이 마지막 선택을 다시 확인하고 프로그램에 의한 변경은 새 클릭이 되지 않는다. PC 폴링은 응답 후 350ms를 기다린다. 이 수치는 지연 보장이 아니다.
5. 새 선택을 적용할 때 기존 PC 터미널의 입력 초점이 다른 역할에 남지 않도록 한다. PC에서 대화상자를 열었거나 저장본을 끌어 옮기는 중이면 적용을 미룬다. 새 실행, 새 시도, 소유권 상실, 종료 또는 10초간 PC 갱신 중단 시 이전 대상 구독을 해제한다. 창을 닫아도 PTY와 승인 상태는 유지된다.
6. 저장본은 같은 창에서 구조와 선택만 볼 수 있다. 저장 버전을 대조하고 그래프가 바뀌면 창을 정리한다. 실행을 생성하거나 이전 실행 내용을 추론하지 않는다.

## 확인 결과

| 경로 | 범위와 관측 |
|---|---|
| 오프라인 Rust | 일반 24건과 문서 1건 통과. Clippy 경고 0건. 한글 분할, 세대·커서, 슬롯과 노드 순서가 다른 경우, 저장본, 휠 이력 포함 |
| TypeScript와 웹 | tsc 및 Studio·WorkflowTTY·네이티브 연동과 전체 웹 단위 시험 237건 통과. 별도 소스 내보내기 시험 1건 통과 |
| Windows UI | [18개 조건](../m1/uia-smoke.md) 통과. 125%↔150% 이동, 목록 선택, 한영 레이블, 조합 메시지와 Enter 중복 방지 포함 |
| Windows 창과 실행 엔진 | 3건 통과. 로컬 Node CLI를 실제 ConPTY에 붙인 팀 실행, 모의 PTY를 사용한 별도 팀 실행, PTY가 없는 저장본 분기를 확인했다. 실제 PC 연동 모듈과 데몬 라우트, 해당 자식 창의 F8 선택을 사용했다. 창을 3번 열어도 PTY 생성 1회, 관찰자의 입력 0회였다. 브라우저 전체를 사람이 조작한 시험은 별개다. |
| [Chrome과 네이티브 창](browser.mjs) | 기존 Chrome의 임시 프로필에서 Studio와 캔버스 컴포넌트를 렌더링했다. 실제 버튼을 눌러 네이티브 창을 연 뒤 같은 탭 소유의 로컬 ConPTY를 연결했다. 참여 카드와 노드를 클릭하고, 반대로 Win32 선택을 바꿔 브라우저에서 강조 표시가 바뀌는지 확인했다. 데몬 호출은 시험용 Fastify 주입 경로를 사용했다. 전체 로그인·네트워크 절차는 제외했다. |
| Windows ConPTY 병렬 출력 | [1·4·8개](transport.json)에서 수집한 출력을 한글 바이트 중간에서 나눠 재생했다. 선택 응답은 2 + 8 + 16 = 26건으로 모두 일치했다. 이 시험은 8개 공급자 모델을 동시에 호출하지 않는다. |
| 화면 응답 | [표시 창 각 40회씩 3세트](../m1/timing.json)에서 모의 입력→DwmFlush p95 중앙값 17.884ms, 분할 이동 간격 p95 중앙값 18.591ms. 물리 키 입력과 모델 추론 지연은 제외했다. |

### 화면별 자원 사용량

[최종 빌드 9쌍](contrast-final.json) · [선행 측정 9쌍](contrast-samples.json) · [재현 코드](contrast.mjs)

각각 같은 합성 그래프와 54열 × 11행 출력, 매회 18번의 한글 분할과 선택 변경을 재생했다. 마지막 빌드의 세 번 측정에서 전용 커밋 메모리를 MiB로 환산했다.

| 패널 | Chrome 7개 프로세스 중앙값 / 최대 | 네이티브 1개 프로세스 중앙값 / 최대 |
|---:|---:|---:|
| 1 | 281.82 / 289.52 | 64.61 / 64.84 |
| 4 | 323.64 / 325.66 | 64.51 / 64.64 |
| 8 | 345.32 / 346.13 | 65.33 / 66.30 |

Chrome은 임시 프로필의 헤드리스 화면 전체, Rust는 숨은 진단 창이다. 빈 브라우저 값 차감, 상주 작업 집합, 동일 데몬·PTY를 포함한 제품 측정은 별개다. 각 화면의 재생 완료 기준도 다르다. 현재는 창을 켜면 기존 앱에 그만큼의 비용이 추가된다. 30% 절감 여부는 판정하지 않는다.

### 재현

저장소 루트에서 Windows 개발 환경과 채워진 Cargo 캐시를 사용한다. 아래 시험은 임시 작업 영역과 전용 창으로 진행하며 사용자의 CLI 계정으로 로그인하지 않는다.

```powershell
.\native\build-preview.ps1
$env:AC_V43_LIVE='off'
node node_modules/typescript/bin/tsc --noEmit --pretty false
node --test --test-concurrency=2 test/native-view.test.ts test/workflow-tty.test.ts test/studio.test.ts web/tests/*.test.js
node migration/m2/transport.mjs
$env:DD_NATIVE_E2E='1'
node --test --test-name-pattern='real Windows ConPTY|offline Windows native observer process' test/native-view.test.ts
Remove-Item Env:DD_NATIVE_E2E
# 기존 Chrome과 playwright-core가 있는 환경에서 컴포넌트 왕복 시험
$env:DD_NATIVE_BROWSER='1'
node --test --test-name-pattern='Windows Studio button' test/native-view.test.ts
Remove-Item Env:DD_NATIVE_BROWSER
```

선택적 `node migration/m2/contrast.mjs`에는 설치된 Chrome과 playwright-core, 로컬 Git 기준 커밋이 필요하다. `NODE_PATH`와 `DD_CHROME`으로 기존 위치를 지정할 수 있다. 계정·모델 호출, 실제 한글 입력기의 후보 선택과 내레이터 음성, 드라이버 장애, 8시간 안정성, 전체 제품 A/B와 PGO는 측정 범위에 넣지 않았다.

**다음 단계 판단**　M2 관찰 기능은 선택적으로 사용할 수 있다. 직접 터미널 입력, 질문 응답, 코드 적용과 승인을 네이티브에 연결할 때는 M3의 단일 입력권 인계와 복구를 먼저 구현해야 한다.
