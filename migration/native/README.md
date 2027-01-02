# DayDream 1.19.0 Windows Rust 네이티브 빌드

[웹판 기준 26개 항목과 사용 경로](WEB-PARITY-1.19.md) · [오프라인 검사와 질문 자문](consultation.md) · [PC 요청 복구](http.md)

[웹판과 대조한 결과](PARITY-1.11.md) · [사용자 안내](portable.md) · [이전 구조와 전환 원칙](blueprint.md) · [1.1.0 호환판](../m9/windows.md)

[서명과 버전 복귀](RELEASE.md) · [확장 기능](extensions.md) · [HTTP 호환성](http.md) · [이전 기록](PARITY-1.6.md)

## 빌드

개발 PC에 Windows x64 Rust stable MSVC, Windows SDK의 리소스 컴파일러, Python 3.12 이상과 잠금 파일에 지정된 Windows용 Cargo 캐시가 필요합니다. 배포본에 Python과 Cargo는 포함하지 않습니다. 패키징 도구는 다운로드와 설치를 하지 않습니다.

```powershell
cd native
cargo fmt --all -- --check
cargo clippy --workspace --all-targets --all-features --offline --locked -- -D warnings
cargo test --workspace --all-features --offline --locked
cd ..
python migration/native/package.py
```

이름은 dd-control 버전에서 결정합니다. 생성한 ZIP과 같은 이름의 폴더에서 실행합니다. 배포 목록과 크기를 컴파일할 때 실행기에 삽입하고, 2 MiB 초과 파일은 분할 해시로 검사합니다. ZIP SHA-256과 압축 내부 파일별 표준 SHA-256도 함께 제공합니다. 코드 서명은 포함되지 않습니다. 변경 전 호환판 ZIP은 그대로 보관합니다.

## 구성과 신뢰 경계

| 영역 | 현재 구현 |
| --- | --- |
| 실행 진입점 | `native/control`의 native-service 기능으로 빌드한 DayDream.exe가 화면, CLI, 서비스와 프로필 이전을 구분합니다. |
| 통신 | `native/client`는 Windows TCP 양 끝의 소유권과 프로세스 이미지를 확인한 연결만 사용합니다. `native/host/src/http.rs`는 127.0.0.1에서 요청 길이, 헤더, 인증과 출처를 제한합니다. 전송한 쓰기를 자동 재전송하지 않습니다. |
| 조정 | `flow.rs`와 `expand.rs`가 스키마와 실행 경로를 확인합니다. `run`은 dd-engine의 의존 순서와 실행별 상태, 노드별 시도, 명시적인 재실행을 관리합니다. 재시작 때 미완료 호출을 임의로 재발행하지 않습니다. |
| 런타임 | `dd-pty`는 Windows ConPTY를 사용합니다. `dd-terminal`은 화면 버퍼를 유지하고 `dd-job`은 검사 프로세스와 자식을 함께 정리합니다. 워크플로우의 지시와 표준 출력은 제어 명령으로 평가하지 않습니다. |
| 로컬 및 외부 API | 로컬 모델은 고정된 PC 주소와 프로세스, 모델 식별 및 로컬 전용 설정을 확인합니다. 직접 API는 PC의 요청 미리보기와 일회성 승인, 별도 키, 호출 예산을 사용합니다. 로그인 CLI 자격 증명을 API 키로 사용하지 않습니다. |
| 변경 | `dd-effects`가 선택한 파일만 복사하고 백업합니다. 재실행 시 검토 키를 폐기하고, 적용과 Undo 시 프로젝트 내용과 저장소 상태를 다시 확인합니다. 기록과 적용을 Windows 파일 트랜잭션으로 함께 반영합니다. |
| 보존 | `dd-storage`가 M9와 같은 인스턴스 잠금과 전환 표식을 확인합니다. 새 실행은 프로필의 .native-v1 아래에 저장하고 기존 SQLite 실행은 읽기 전용으로 조회합니다. |
| 휴대폰 | PC API와 다른 루프백 포트에서 Rust가 자산을 제공합니다. 브라우저에서만 실행되는 PWA 스크립트는 컴파일 시 포함합니다. 기기 8대에 각각 실행과 봇을 16개씩 선택해 공유합니다. |

## 시험

다음 시험은 임시 프로필과 임시 프로젝트만 만듭니다. `--extensions`는 기존 Python과 Git에서 훅·변경 사본·사후 검사·후보 격리·동적 라우팅을 실행합니다. `--previous`는 지정한 이전 실행기로 임시 초안을 만든 뒤 새 실행기로 이어 엽니다. GUI 시험은 실제 Windows 세션에서 실행합니다. 모바일 시험에는 비어 있는 8766 포트가 필요합니다.

```powershell
$exe = '.\dist\DayDream-1.19.0-native-windows-x64\DayDream.exe'
python -B migration/native/smoke.py $exe --auto
python -B migration/native/smoke.py $exe --python
python -B migration/native/smoke.py $exe --extensions --previous .\dist\DayDream-1.6.0-native-windows-x64\DayDream.exe
python -B migration/native/mobile_smoke.py $exe
python -B native/desktop/tests/service-smoke.py $exe
```

`--auto`는 표준 출력이 파이프로 연결된 CLI가 자체 서비스를 시작해도 명령이 종료되는지 확인합니다. `--python`은 작업 사본에서 실제 unittest를 실행합니다. GUI 시험은 임시 서비스로 실행 흐름을 열고 수동 결과로 상태 전이를 검사합니다. 모바일 시험은 실제 프록시 대신 프록시가 전달할 헤더와 쿠키를 로컬 HTTP로 시험합니다. 이 시험들은 유료 API, 기존 AI 계정, 실제 휴대폰을 사용하지 않습니다.

`python -B migration/native/ollama_smoke.py $exe`는 선택 시험입니다. 이미 저장된 gemma4:12b의 매니페스트와 파일이 있어야 하며 11434 포트가 사용 중이면 중단합니다. 새 임시 프로필에서 Ollama 서버를 로컬 전용으로 실행하고 작은 합성 프로젝트를 사용합니다.

## 호환 범위

1.6의 [PC 전용 HTTP 안내](../../native/host/REMOTE.md#pc-전용-http-연동)는 읽기 전용 조회와 실행 제어의 구분, 인증 헤더와 지원 경로를 설명합니다. `--extensions`에서 같은 루프백 연결로 미리보기, 일시 정지와 재개, 요청 중복 방지, 브라우저 및 승인 요청 거부, 플러그인 폴더의 합성 훅 등록을 확인합니다.

기존 TypeScript 서비스와 모든 플러그인에 대한 호환 선언은 하지 않습니다. 1.1.0 호환판은 별도로 실행할 수 있습니다. 같은 프로필을 사용하는 두 서비스는 동시에 실행하지 마세요. 기존 JSON에 지원하지 않는 라우팅이나 적용 방식이 포함되면 새 버전에서 실행하지 말고 사용 안내의 범위를 확인하세요. PC 내장 인터페이스는 새 버전의 클라이언트와 함께 사용하세요. 이전 REST 경로를 외부에 노출하는 프록시를 재사용하지 마세요.

## 1.6.0 네이티브 화면과 워크플로우

실행 엔진에서 포트 정보가 포함된 상태를 받아 참여 CLI, 입력 관계와 배선을 동기화합니다. 편집기와 라이브 화면은 각자의 이동 및 확대 상태를 유지합니다. 사용량 대시보드는 PC에서 명시적으로 한도를 조회한 기록과 저장된 실행 기록을 구분합니다. PC 자원 탭을 열어 둔 동안만 2초마다 Windows CPU, GPU, 메모리와 현재 참여 터미널의 수치를 불러옵니다.

기존 프로젝트 예산에 더해 워크플로우별 비용 계획을 지원합니다. 등록한 훅과 원본 파일 변경은 PC에서 승인합니다. [이관표](PARITY-1.6.md)와 [파일 작업 및 비용 계획](../../native/host/WORKFLOW.md)을 참고하세요.

외부 회귀 시험을 수행할 때 `DAYDREAM_VITEST`에는 기존 `vitest.mjs`의 절대 경로를 지정하세요. `explicit_vitest_fixture`는 지정된 검사기를 사용해 실제 실패, 수정 후 통과, 기존 사례 보존을 검사합니다. 설치한 외부 검사기가 없는 환경은 해당 시험을 제외합니다.

## 1.5.0 워크플로우 편집과 실행

- 화면의 **새 흐름**, **배선**, **실행 검토**는 각각 이전의 새 캔버스, 포트 연결, 실행 준비 동작입니다. 기존 UI 자동화 이름과 단축키는 유지합니다.
- `--extensions`는 PC 인증을 요구하는 읽기 전용 호환 주소, 설치 자료 검색과 변조 감지, 구형 분기와 내장 흐름, 세 단계 중첩, 직접 API 예산 유지도 시험합니다. 실제 모델 호출이나 과금은 하지 않습니다.
- Node, unittest, pytest 회귀 증명의 실제 검사에는 아래 별도 Windows 시험을 사용합니다. 이미 설치한 Vitest의 실행 진입점을 `DAYDREAM_VITEST`에 지정할 수 있습니다. 설치가 없을 때는 Vitest 리포터 판독만 시험합니다.

## 1.4.0 시각 편집과 실행

고급 흐름은 캔버스의 **새 캔버스**, **고급 노드**, **포트 연결**과 **고급 구성**으로 편집합니다. 이전 JSON 편집기는 선택적으로 남겨 두었습니다. 과거의 제한과 현재 지원 범위는 [대조표](PARITY-1.4.md)를 확인하세요.

```powershell
python -B -X utf8 native/desktop/tests/service-smoke.py $exe --advanced
```

추가 Windows 시험은 신뢰할 수 있는 NTFS 임시 폴더에서 실행합니다. 별도 시험의 Red → Green 예제에는 기존 Node, Python unittest, pytest 검사기와 Windows Job 도우미가 필요합니다. 앱의 일반 실행에는 필요하지 않습니다.

```powershell
$env:TEMP = (Resolve-Path .\.tmp).Path
$env:TMP = $env:TEMP
$env:DAYDREAM_SIGNED_NODE = (Get-Command node.exe -CommandType Application | Select-Object -First 1).Source
cd native
cargo build --offline --locked --bin daydream-pty --bin daydream-job
cargo test --offline --locked -p dd-owner -p dd-pty -p dd-host --lib -- --ignored --test-threads=1
```

`web-presets.json`은 웹판의 `web/graph.js`에서 빈 템플릿을 제외하고 추출한 고정 예제입니다. 배포본은 데이터를 직접 포함합니다. 사용자 폴더와 파일은 실행 전에 새로 선택합니다. `web_template_imports_cover_every_runnable_fixture`에서 모든 예제의 화면, 배선과 호스트 검사를 수행합니다.

## 1.3.0 이관 범위

| 영역 | 실행 경로 | 경계 |
|---|---|---|
| 캔버스와 참여 CLI | 실행 목록에서 고급 JSON과 예제를 불러오거나 작성합니다. 캔버스에서 횟수, 종료 조건, 전체 호출 한도와 검사 정책을 편집합니다. 실행 중 질문, 조건, 분할, 병합, 반복 및 재시도는 같은 실행 이력을 갱신합니다. | 고급 분기와 하위 그래프 구성은 JSON 편집기와 버전 목록을 사용합니다. 재시작 시 종료된 터미널에 재접속하지 않습니다. |
| 하위 그래프 및 후보 | 버전과 요약값을 확인한 하위 그래프를 실행 전 고정합니다. 후보 그룹별 사본, 검사 결과, 선택과 최종 검사, 승인 키를 분리합니다. | 지원하지 않는 순환, 범위 확대, 검사 정책은 오류로 반환합니다. |
| 기존 실행과 세션 | v1.2의 실행 디렉터리를 읽습니다. SQLite의 지원 가능한 그래프, 단일 작업, 계획·구현, 구현·테스트, 대안 비교, 로컬 검토를 새 실행으로 전환합니다. 기억·제외·분기·체크포인트·대기열을 관리합니다. | 기존 기기 권한, 승인, API 비용 동의, 프로세스, 비밀값을 계승하지 않습니다. 이전 범위·비용·도구 세부 조건을 지킬 수 없는 작업은 검토가 필요합니다. |
| Git과 파일 | Windows NTFS에서 연결된 작업 트리의 메타데이터를 대조합니다. 로컬 브랜치 또는 작업 트리의 커밋에서 선택한 UTF-8 파일을 비교하고 해당 역할과 시도에만 가져옵니다. | 브랜치를 전환하거나 커밋하지 않습니다. 선택 범위 밖 파일이나 다른 작업 트리의 미커밋 내용은 가져오지 않습니다. |
| 검사와 훅 | PC가 승인한 훅 한 번, 후보 검사와 적용 후 검사를 독립적인 사본에서 실행합니다. 테스트가 입력 파일을 바꾸거나 적용된 원본이 일치하지 않으면 성공으로 기록하지 않습니다. | 작업 사본은 Windows 사용자의 권한을 제한하지 않습니다. 설정 JSON과 자동화 입력을 셸 명령으로 실행하지 않습니다. |
| 사용량 | 5시간·7일 구간, 타임라인, 35일 히트맵, 매트릭스, 텔레메트리와 호출 조회를 제공합니다. PC의 명시적인 요청이 있을 때 공식 CLI로 한도를 확인합니다. | 대화형 CLI 개별 토큰, 비용과 캐시는 제공되지 않는 경우 미상입니다. 이전 실행 통계와 신규 호출은 수집 범위가 다릅니다. |
| 모바일·봇 | 권한별 실행, 봇 관리, 기기 재연결, 예약·서명 이벤트와 선택형 푸시를 지원합니다. | 한 번에 한 기기와 연결합니다. 실제 푸시는 HTTPS 프록시와 기기 권한이 필요합니다. 이전 규칙은 검토를 위해 정지된 상태로 가져옵니다. |

- [동적 그래프와 후보 비교](../../native/host/WORKFLOW.md)
- [웹훅·푸시·기기 및 봇 이전](../../native/host/REMOTE.md)
- [실행기 안내](portable.md)

ZIP 안의 README.md와 두 가이드 파일은 상대 위치를 유지하세요. 세부 기능의 동등성 판단은 위 표와 실제 시험 환경에 한정합니다. 구버전 HTTP API 전체와 외부 플러그인 호환, 네트워크·제공사 계정, 실기기, CPU·메모리 개선율은 별도 확인 대상입니다.

## v1.3.0 로컬 배포 기록

Windows x64 ZIP은 3,399,411바이트입니다. SHA-256은 `433aecea50f36f82013d4be94903f570081140ebd1c085ab5c78f4a6a991a5e0`입니다. ZIP 무결성, 내부 체크섬 11개와 `doctor`의 Rust 엔진·Node 미포함 결과를 확인했습니다. 이 파일은 로컬 배포본입니다.

| 실제 시험 | 결과 |
|---|---|
| Rust | 전체 워크스페이스 185개와 별도 Windows 환경 시험 4개 통과. Clippy 경고 없음 |
| 구버전 전환 | v1.2.0 실행기로 만든 임시 사본의 수정 내용을 v1.3.0에서 유지 |
| 워크플로우 | 질문·병렬 계획·병합·분기·반복·후보 격리·선택·재검사·재시작·Undo 통과 |
| 파일과 세션 | 실제 Git 연결 작업 트리에서 비교와 초안 반영, 훅 재사용 거부, 지점 복원·분기·지시 대기·사후 검사 확인 |
| Windows 화면 | 실제 창에서 캔버스와 참여 출력 선택, 질문·편집·리뷰·승인·Undo, 기억 고정과 새 실행, 사용량 필터·차트 확인 |
| 로컬 모델 | 기존 Ollama와 Gemma 4 12B에서 합성 코드 생성, 참여 ConPTY 크기 변경·입력·종료, Python unittest, 승인·적용·바이트 단위 Undo 통과 |
| 모바일 | 로컬 루프백에서 페어링, 푸시 구독 동의·취소, 권한 제한, 봇 및 서명 이벤트, 승인·Undo·새 사본·해제 확인 |

실제 사용자 데이터베이스에는 변경을 가하지 않았습니다. 실제 구독 한도, 외부 결제 API, LM Studio, 휴대폰 HTTPS와 푸시 전달은 이번 통합 시험에 포함하지 않았습니다.
