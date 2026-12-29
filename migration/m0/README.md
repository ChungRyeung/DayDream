# DayDream · M0 기준선과 M1 진행 기록

**기준은 Windows x64용 v1.0.0, 커밋 `746d49d157fb0a409df37ff38ba0c9ed191e698c`이다.** 기존 앱의 실행 파일, 시작 경로, 데몬, 사용자 프로필, 모바일 권한과 저장 형식은 그대로 유지했다. [Rust 미리보기](../../native/README.md)는 독립 빌드다.

## 확인한 범위

| 자료 | 결과 | 해석 |
|---|---|---|
| [소스와 의존성](inventory/README.md) | 추적 481개 중 TS·JS 계열 358개, 103,262줄 | TypeScript 7.1.2 구문 트리로 구분한 물리 행이다. 시험과 선언을 포함한다. |
| [화면별 계약](surfaces.md) · [API 등록 위치](inventory/routes.md) | 35개 화면·작업, PC 240쌍, PWA 25쌍 | 설정, 단축키, 접근 권한, 실패 후 복구 및 CLI·모바일 지원 차이를 정리했다. |
| [v2.4 대응표](acceptance.md) · [전환 설계](blueprint.md) | 인수 조건 135개의 ID를 이전 단계와 연결 | 과거 용례를 다시 합격 처리하지 않았다. |
| [U1~U9](contracts/README.md) | 기존 JS·TS 9/9 일치 | UTF-16, 비용, 그래프 의미, 시간대, 승인 영수증과 터미널 동작을 합성 입력으로 고정했다. |
| [최초 원본](regression.json) · [실패 분석](contracts/legacy-differences.md) | 691개 중 671 통과, 17 실패, 3 생략 | 원본 시험과 제품 코드를 고정했다. |
| [시험 보완 후](forward.json) | 695개 중 692 통과, 0 실패, 3 생략 | 같은 제품 코드에 시험 파일 12개를 덮어 쓴 별도 사본이다. TypeScript 검사도 성공했다. |
| [VT 대조](vt/README.md) | 네 분할 방식 × 47시점, 수정 전 16/188 → 수정 후 188/188 | 격자·커서·대표 색상·줄바꿈·모드 비교다. 글꼴이나 실제 제공자 프로그램의 동작까지 판정하지 않는다. |

등록된 pytest·Vitest와 실제 Windows DPAPI를 요구하는 시험 세 건은 두 번 모두 생략했다. 설치, 인증 정보 접근과 실계정 모델 호출을 수반하는 시험은 이 결과에 포함하지 않는다.

## 성능을 읽는 방법

- [조회 표본](snapshots.json)은 동일 PC에서 Node 26.13.0과 임시 DB로 수집했다. 매번 1,000건에서 시작해 500회 갱신했다. 매 실행의 전체 조회 대조 25건과 강제 재동기화 10건을 포함한다. 총 세 번의 소요 시간은 709, 1,032, 810ms였다. 요청 p95 중앙값은 1.03ms, 프로세스 최대 RSS 중앙값은 299MiB였다. 실제 사용자 대기 시간이나 UI 메모리와 별개다.
- [브라우저 표본](browser/README.md)은 고정한 웹 모듈과 합성 그래프를 Chrome에서 실행한 결과다. 0·1·4·8개 패널을 세 번씩 측정했다. 4개 패널에서 Chrome 프로세스의 전용 작업 집합 중앙값은 141.4MiB, 빈 브라우저 대비 증가는 36.6MiB였다.
- [네이티브 표본](../../native/probes.json)은 숨긴 Win32 창의 시제품만 측정한다. 웹과 창 크기, 기록의 내용, 렌더러와 측정 시점이 다르다. 아직 기존 앱 대비 절감률이나 PGO 개선 수치를 제시할 수 없다.

## 재현

기존 의존성을 설치해 둔 DayDream 루트에서 실행한다. `baseline.mjs`는 고정 커밋에서 매번 새 임시 사본과 프로필을 만들고 현재 설치된 Node 의존성만 정션으로 연결한다. `forward`는 Git에 이미 있는 시험 파일의 변경만 복사한다. 실제 프로필이나 복사한 설치물을 앱으로 시작하지 않는다. 원시 로그는 저장소 밖 `../.tmp/dd-m0-*/`에만 둔다.

```powershell
node migration/m0/inventory/census.mjs --check
node --test migration/m0/inventory/census.test.mjs migration/m0/contracts/baseline.test.mjs
node migration/m0/baseline.mjs tests
node migration/m0/baseline.mjs snapshots
node migration/m0/baseline.mjs forward
node migration/m0/browser/summary.mjs
```

`tests`는 역사적 실패를 재현하면 종료 코드 1을 반환한다. `forward`의 원래 비교 대상은 [기록된 파일 목록](forward.json)이다. 이후 제품이나 시험을 수정한 경우에는 비교 사본의 버전 및 교체 파일을 확인한다.

## migrate-to-rust 적용

[중간 보고서 생성기](report.py)는 기존 로컬 스킬의 `telemetry.py`와 비공개 기록을 받아 [오프라인 양식](report-template.html)에 집계 결과와 공개 코드 예시만 넣는다. 사용 시 `--tool`, `--telemetry`, `--out`에 각각 스크립트, 작업 기록, 출력 HTML 경로를 전달한다. 원본 작업 기록과 스킬의 일반 점수표는 저장소에 넣지 않는다.

Google 스킬 1.0.1과 지침의 기준 커밋은 `5e1c6af1a26e6cf78280afe617a438f53a467eca`다. 원본 언어 계수기가 인식하지 않는 TS·JS의 행 수는 별도로 수집했다. 두 계수기의 행 수를 이용해 코드 감소율을 계산하지 않는다. 전환 초기에 측정한 핫스폿은 터미널 문자 폭·그리기, 주기적인 깨우기, 기록 조회다. 사용자 입력과 승인 효과를 중복 실행하지 않는 것을 우선한다. 현재 결과는 부분 전환 기록이다. 전체 분기 커버리지와 동등 부하에서의 프로필 기반 최적화는 미측정이다.
