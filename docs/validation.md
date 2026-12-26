# DayDream 검사와 비교 측정

[사용 가이드](guide.md) · [검사 실행기](../daemon/checks.ts) · [결과 판독기](../daemon/verify.ts) · [기준본 준비](../daemon/workspace.ts) · [비교 도구](../tools/benchmark.ts)

## 검사기 선택

PC의 **제공자 연결 상태**에서 pytest와 Vitest의 실행기·Docker·이미지 설정 유무를 볼 수 있습니다. 경로와 이미지 ID는 표시하지 않습니다. 이 안내는 환경 변수에 값이 있는지만 알려 줍니다. 실제 사용 가능 여부는 실행 시 별도로 판정합니다.

새 실행이나 캔버스의 **작업 폴더**에서 코드와 테스트 파일을 구분해 지정합니다. CLI에서는 `--file`과 `--test`를 사용합니다. 한 실행에 검사기 한 종류, 테스트 최대 8개, 코드와 테스트를 합해 최대 32개를 선택할 수 있습니다. 가져오는 프로젝트 모듈도 선택해야 복사본에 포함됩니다.

| 검사기 | 테스트 파일 예 | PC에 필요한 항목 |
|---|---|---|
| Node 내장 검사 | `price.test.mjs`, `src/price.spec.ts` | DayDream용 Node.js |
| pytest | `tests/test_price.py`, `price_test.py` | pytest가 설치된 Python의 `python.exe` |
| Vitest 4 | `price.vitest.test.ts`, `vitest/price.spec.js` | 기존 Vitest 4 설치의 `vitest.mjs` |

JS·TS에는 `js`, `mjs`, `cjs`, `ts`, `mts`, `cts`를 사용할 수 있습니다. Vitest는 이름에 `.vitest.test.` 또는 `.vitest.spec.`이 있거나 `vitest/` 폴더에 있는 테스트를 선택합니다. 일반 `price.test.ts`는 Node로 실행됩니다. 외부 검사 파일명에는 괄호, 대괄호, 중괄호, `!`, `+`, `@`를 쓰지 마세요.

### 로컬 이미지로 격리하기

로컬 전용, 원격·자동화 정책이 적용된 작업, 봇의 사전 검사와 외부 검사기의 Red → Green 경로에 적용됩니다. pytest나 Vitest를 사용하려면 PC에 미리 준비된 Docker Linux 엔진과 신뢰하는 로컬 이미지가 필요합니다. 해당 검사를 사용할 수 없으면 요청을 보류하거나 거부합니다. 프로그램이나 이미지를 다운로드하지 않습니다.

데몬을 시작할 때 다음 환경 변수를 명시하세요. Windows의 로컬 Docker 엔진 파이프를 사용하며 이미지 태그나 원격 주소는 입력할 수 없습니다.

| 이름 | 설정값 |
|---|---|
| `DAYDREAM_OFFLINE_DOCKER_EXE` | 신뢰하는 로컬 `docker.exe`의 절대 경로 |
| `DAYDREAM_OFFLINE_PYTEST_IMAGE` | `sha256:`과 64자리 소문자 16진수로 된 로컬 이미지 ID. `/usr/bin/timeout`, `/usr/local/bin/python`과 pytest가 필요합니다. |
| `DAYDREAM_OFFLINE_VITEST_IMAGE` | 위와 같은 형식의 이미지 ID. `/usr/bin/timeout`, `/usr/local/bin/node`와 `/opt/daydream/node_modules/vitest/`의 Vitest 4가 필요합니다. |

사용할 검사기의 이미지 변수만 지정합니다. 이미지에 정의된 추가 볼륨은 허용하지 않습니다. 호스트 작업 폴더를 연결하지 않고 승인된 파일 사본을 표준 입력으로 보냅니다. 컨테이너는 비관리자 UID, 읽기 전용 루트, 임시 작업 공간, 네트워크 차단, CPU·메모리·프로세스 제한으로 요청합니다. 실행기와 이미지 자체는 PC 사용자가 신뢰할 수 있어야 합니다. [선택된 로컬 패키지와 잠금 파일 규칙](offline-packages.md)도 적용됩니다.

### 프로젝트별 검사 환경

[프로젝트 등록](project-index.md#프로젝트-등록과-버전별-관리)에서 선택한 검사 목록과 지원 실행기, 실행 환경 지문, 주요 설정·잠금 파일 지문을 버전별로 저장할 수 있습니다. 선택한 코드와 설정을 변경하면 다음 실행 전에 재등록이 필요할 수 있습니다. 등록한 테스트를 실행할 때도 실제 실행 승인은 별도입니다.

프로젝트가 선택한 자료만으로 구성 가능한 [npm 로컬 패키지와 잠금 형식 3의 워크스페이스](offline-packages.md)는 복사 계획을 메모리에 보관합니다. 설치 스크립트나 온라인 레지스트리를 사용하지 않습니다.

서로 다른 후보를 동시에 검사할 때 검사 사본에 `AC_CLONE_DIR`, 슬롯마다 별도 식별자 `AC_SLOT_INDEX`를 제공합니다. 호스트의 단순 Node 검사에서는 이 두 값만 사용합니다.

오프라인 Docker 검사에서는 프로젝트 루트의 `daydream.check.json`을 **명시적으로 선택**하면 다음과 같이 환경을 요청할 수 있습니다.

```json
{"setup":"shop","port":3100}
```

- 기존에 고정한 로컬 이미지와 PC에서 허용한 준비 프로그램이 필요합니다. 예를 들어 데몬에 `DAYDREAM_OFFLINE_SETUPS=shop,inventory`를 설정하면 `shop`은 이미지 안의 `/opt/daydream/setup/shop`을 선택합니다. 이름은 영문 소문자로 시작해 소문자·숫자·밑줄·하이픈으로 최대 32자입니다.
- 준비 프로그램은 선택 사항이며 최대 8초입니다. 프로젝트에 임의 셸 명령이나 인자를 넣을 수 없습니다. 이미지 다운로드, 외부 네트워크 연결, 호스트 포트 공개는 수행하지 않습니다. 준비 단계를 사전 점검에서 실행하지 않습니다.
- `AC_PORT`는 컨테이너 안에서 사용할 1024~65535 범위의 포트입니다. `AC_DB_PATH`는 `/tmp/db/test.sqlite`, `AC_BUILD_DIR`는 `/tmp/build`, `AC_CACHE_DIR`는 `/tmp/cache`를 가리킵니다. 경로와 슬롯을 분리하며 DB 스키마나 서비스 마련은 허용된 이미지에 맡깁니다.

### 외부 검사기의 실패 재현

캔버스의 검사 노드에서 **Red → Green**을 켜고 필수 테스트 담당을 한 명 배치합니다. 예를 들어 `assert.equal(total(20, 4, 5), 85)`와 기대값 `85`를 지정합니다. 외부 형식은 단일 함수 이름, JSON 기본형 인수와 기대값만 변환합니다. 기존 파일의 함수와 테스트 도구를 그대로 사용할 수 있어야 합니다.

| 종류 | 새 테스트 ID 예시 | 실패로 인정하는 조건 |
|---|---|---|
| pytest | `test_shipping_once` | 기존 파일 끝에 지정한 함수가 추가되고 내장 JUnit 결과에 해당 비교의 실패 문구가 남아야 합니다. |
| Vitest | `shipping once` | `test`와 `expect(...).toBe(...)`를 사용합니다. 지정된 단언 실패가 JSON 결과에 있어야 합니다. |

기준본에 존재하는 사례, 이름이 다른 사례, 누락되거나 변형된 단언, 실행기 오류는 거부합니다. 테스트를 추가한 사본에서 새 실패가 재현되고, 구현이 포함된 사본에서 해당 파일과 전체 테스트가 통과하는지 단계별로 기록합니다. 외부 보고서만으로 악의적인 테스트의 위조를 막을 수는 없습니다.

### PC에서 외부 검사기 등록

**신뢰할 수 있는 프로젝트와 실행기만 승인하세요.** 일반 PC 실행에서 위 격리 이미지를 설정하지 않은 경우 다음 경로를 사용할 수 있습니다. 선택한 파일의 별도 사본에서 실행해도 Python과 Vitest에 PC 사용자 권한이 있어 원본을 포함한 다른 파일, 네트워크, 하위 프로세스에 접근할 수 있습니다.

진행 중인 작업을 마친 다음 기존 데몬이 켜져 있으면 `.\daydream.cmd down`으로 종료합니다. DayDream 폴더에서 PowerShell을 열고 이미 설치한 검사기의 실제 경로만 등록합니다. 아래 예시 중 필요한 줄만 사용하세요.

~~~powershell
$env:DAYDREAM_PYTEST_PYTHON = 'D:\runtimes\python\python.exe'
$env:DAYDREAM_VITEST_CLI = 'D:\runtimes\node_modules\vitest\vitest.mjs'
.\daydream.cmd ui
~~~

이 설정은 현재 PowerShell과 여기서 시작한 데몬에 적용됩니다. 프로젝트에 포함된 실행 파일이나 수정 가능한 경로를 등록하지 마세요. Python은 설치 폴더 또는 가상환경의 `Lib\site-packages`에서 pytest를 확인합니다. Vitest는 패키지 이름, 버전과 진입 파일을 확인합니다. 실행기를 자동 설치하거나 임의의 셸 명령을 받아 실행하지 않습니다. 등록을 해제하려면 데몬을 종료하고 환경 변수를 설정하지 않은 새 PowerShell에서 다시 시작합니다.

예를 들어 `price.py`와 `test_price.py`를 선택한 요청은 다음과 같이 미리 볼 수 있습니다.

~~~powershell
.\daydream.cmd run single --dir 'D:\work\shop' --base current --scope applicable --file price.py --test test_price.py --preview '합계 계산을 고쳐줘'
~~~

### 승인과 결과 해석

1. PC에서 검사 명령과 변경 내용을 검토하고 한 번만 허용합니다. 사전에 승인한 봇 규칙의 격리 사전 검사는 별도 권한입니다. 민감한 검사 및 후속 외부 검사를 포함하는 적용은 PC에서 승인합니다.
2. 기준본과 후보를 각각 검사합니다. 병합이나 재검사 과정에서 입력이 달라지면 추가 검토가 필요합니다. 적용을 승인할 때 적용 후 검사를 선택할 수 있습니다.
3. pytest는 등록 환경에 `pytest-json-report`가 있으면 JSON을 요청하고, 없으면 pytest 내장 JUnit XML을 사용합니다. JUnit은 보고서 형식입니다. Java 테스트 실행기는 제공하지 않습니다. Vitest에서는 JSON을 요청합니다. DayDream이 실행마다 설정과 새 보고서 경로를 지정합니다. 프로젝트의 기본 테스트 설정과 결과가 다를 수 있습니다.
4. 종료 코드, 개수, 선택한 파일의 출처, 개별 결과를 함께 대조합니다. 누락된 파일, 빈 보고서, 수집 오류, 변경된 입력은 적용 근거로 사용하지 않습니다. 테스트 누락, 건너뛰기, 새 실패도 승인을 막습니다. 검사 한 번의 제한은 20초, 프로세스 출력 1 MiB, 외부 보고서 2 MiB입니다.

| 표시 | 확인할 내용 |
|---|---|
| `PYTEST_UNAVAILABLE`, `VITEST_UNAVAILABLE` | 실행기 설치 위치와 등록한 절대 경로, 데몬을 시작한 환경을 확인합니다. |
| `OFFLINE_CHECK_REQUIRED` | 지정한 검사기에 필요한 로컬 이미지와 Docker 실행기 경로를 설정해야 합니다. |
| `MIXED_TEST_RUNNERS` | 검사기별로 실행을 나눕니다. |
| `CHECK_PC_APPROVAL_REQUIRED` | PC에서 새 검사를 준비합니다. |
| `CHECK_INPUT_CHANGED`, `COPY_CHANGED` | 선택 파일, 실행기 또는 슬롯의 내용이 달라졌는지 확인합니다. |
| `INCOMPLETE_REPORT` | 선택한 모든 테스트 파일에 실행 가능한 사례가 있는지, 참조 모듈이 빠졌는지 확인합니다. |

## Gemma 4로 캔버스 실기 시험 반복하기

Ollama가 PC의 `127.0.0.1:11434`에서 이미 실행 중이고 `gemma4:12b`가 로컬에 있을 때만 사용하세요. 별도 테스트 폴더에 합계 함수와 테스트를 만들고 DayDream의 캔버스 실행 API를 호출합니다.

~~~powershell
node tools/verify-local.mjs --run-gemma4-fixture
~~~

계획·구현·테스트 추가·리뷰 모두 같은 로컬 모델을 사용합니다. 역할별 출력은 1,536토큰으로 제한합니다. 검사 명령과 변경한 두 파일이 미리 정한 예시와 일치할 때만 도구가 검사와 적용을 승인합니다. 적용 후 재검사와 Undo를 거쳐 원래 파일 두 개의 내용이 복원됐는지 확인합니다. 모델이 같은 동작을 다른 코드로 작성해도 확인을 중단할 수 있습니다. 실제 프로젝트, 사용자 승인 화면, 서로 다른 제공자 간 협업은 이 시험 범위에 포함되지 않습니다.

## 선택 기능인 비공개 Git worktree

기본값은 승인한 파일만 독립 복사하는 방식입니다. 실험 기능을 사용하려면 진행 중인 작업을 마치고 기존 데몬을 종료한 뒤 다음과 같이 시작합니다.

~~~powershell
$env:DAYDREAM_PRIVATE_WORKTREE = '1'
.\daydream.cmd ui
~~~

커밋이 있는 Git 프로젝트에서 실행마다 선택 파일로 별도 저장소를 만듭니다. 이 저장소의 임시 detached worktree로 기준본을 준비한 다음, 모델에 작업을 보내기 전에 Git의 제거 절차로 해제합니다. 원본의 공통 Git 디렉터리, 브랜치, stash를 공유하지 않습니다. 원래 프로젝트가 다른 저장소에 연결된 worktree이면 입력을 차단합니다. 비Git 폴더, 커밋이 없는 저장소, 선택 파일에 `.gitattributes`가 있는 경우에는 독립 복사를 사용합니다.

실행 내역의 작업 폴더에서 준비 시간, 비공개 Git 자료와 기준 파일의 바이트 수를 확인할 수 있습니다. 측정값은 해당 실행의 논리적 크기이며 디스크 절감량을 의미하지 않습니다. 임시 작업본의 생성·검사·제거만큼 시간이 추가될 수 있습니다.

각 실행의 임시 작업본은 만들 때부터 Git으로 잠급니다. PC 프로필의 실행·시도 ID, 소유 표식, 폴더 ID, 잠금 사유, 선택 파일, Git 관리 자료의 지문을 기록합니다. 기준본 복사가 끝나면 해당 잠금만 풀고 Git의 일반 제거 절차를 사용합니다. 같은 파일 선택과 기준 상태로 동시에 시작하는 실행은 처음 만든 독립 저장소의 캐시를 기다린 뒤 각자 사본을 만듭니다. 캐시를 사용할 수 없으면 따로 준비합니다.

`DAYDREAM_BORROW_OBJECTS=1`도 함께 설정하면 SHA-1 프로젝트에서 준비용 Git 프로세스만 원본 객체 경로를 읽을 수 있습니다. 선택 파일의 별도 미러에서만 사용하며 후보 폴더에 원본 객체 경로나 연결 파일을 남기지 않습니다. 이때 작업본은 시도 폴더 안의 `prepare-<ID>/wt`에 만들어집니다. 별도 미러의 최초 목록과 일치하는 항목만 하나씩 정리합니다.

### 중단된 임시 작업본 정리

PC에서 데몬을 다시 시작한 뒤 실행이 종료된 상태에서 다음 명령을 사용하세요.

~~~powershell
.\daydream.cmd worktree list
.\daydream.cmd worktree release <실행-ID> --preview
.\daydream.cmd worktree release <실행-ID>
~~~

목록에서 `released`는 이미 정리된 실행입니다. 남아 있는 실행의 소유권, 현재 잠금, 연결 여부와 정리 계획을 검토한 다음 대화형으로 승인하거나 `--confirm <fingerprint>`를 지정하세요. 잠금을 풀던 중, 작업본을 제거하던 중 또는 별도 미러 정리 도중에 중단됐다면 현재 상태에서 이어서 정리합니다. 실행 전체를 재개하거나 기준본·후보를 삭제하지 않습니다.

소유권 기록 전에 중단되었거나 등록 정보·파일·잠금이 달라졌다면 `PRIVATE_WORKTREE_HELD`로 보류합니다. 시도 폴더의 `.ac-private-worktree`, 작업본과 미러를 보존하고 수동으로 만든 자료를 먼저 확인하세요. 이전 버전에서 만든 표식만 있는 작업본에는 이 명령을 사용할 수 없습니다. 강제 제거, 원본 저장소의 worktree 등록·정리, 브랜치·stash 변경은 지원하지 않습니다. 설정을 끄고 다시 시작하면 다음 실행부터 독립 복사를 사용합니다.

## V38 실버그 비교 측정

일반 실행과 별개로 DayDream 저장소 루트에서 사용하는 도구입니다. `node tools/benchmark.ts`는 내장 예제 10건에 모의 모델 응답을 사용합니다. 실제 버그를 비교하려면 프로젝트에서 필요한 JS·TS 파일과 테스트만 추려 **저장소 밖의 비공개 로컬 JSON 파일**로 준비합니다. 비교 도구는 실제 프로젝트 경로나 설치 명령을 입력받지 않습니다.

### 입력 형식

UTF-8 JSON의 최상위 객체는 `version`이 숫자 `1`이고 `cases` 배열에 서로 다른 과제 10건이 있어야 합니다. 파일 크기는 최대 8 MiB입니다. 각 과제의 필드는 다음과 같습니다.

| 필드 | 값 |
|---|---|
| `name` | 영문 소문자로 시작하는 고유 이름입니다. 소문자·숫자·밑줄·하이픈을 사용하며 최대 48자입니다. |
| `goal` | 모델에 보낼 수정 요청입니다. 최대 2,000자입니다. |
| `sourceCommit` | 사용자가 기록한 원본 커밋 ID입니다. 40자 또는 64자 소문자 16진수입니다. 원본 저장소와의 일치 여부는 별도로 확인하세요. |
| `kind` | `wrong-expectation`, `missing-test`, `multi-file`, `legacy-failure`, `conflict`를 각각 최소 1건 포함합니다. 나머지에는 `bug`도 허용합니다. |
| `files` | 수정 전 코드의 파일 객체 배열입니다. |
| `tests` | 공개 Node 테스트 배열입니다. |
| `holdout` | 모델에 전달하지 않고 별도 평가에만 쓰는 Node 테스트 배열입니다. |
| `solution` | 검증된 수정본 배열입니다. 변경한 파일만 전체 내용으로 넣습니다. `multi-file`은 두 파일 이상이 바뀌어야 합니다. |
| `targets` | 목표 테스트 이름 배열입니다. `legacy-failure`에는 목표가 하나 이상 필요합니다. |
| `saved` | `conflict`에서만 사용합니다. 같은 파일의 독립적인 사용자 저장본 한 개를 넣습니다. |

파일 객체는 `path`와 `content`로 구성합니다. 경로는 `src/price.mjs`와 같은 상대 경로로 작성합니다. 영문·숫자·밑줄·하이픈을 쓰고 파일명에는 점도 사용할 수 있습니다. 공개 검사와 비공개 검사의 경로가 달라야 하며 각각 1~8개입니다. 코드와 두 검사 목록을 합해 최대 32개, 파일당 128 KiB, 전체 256 KiB로 제한합니다. 별도 설치 없이 선택한 코드와 Node 내장 모듈로 실행할 수 있어야 합니다.

다음은 `cases`에 들어가는 항목 하나의 형식 예시입니다. 이 예시의 커밋 ID와 코드는 합성 자료입니다.

~~~json
{
  "name": "price-negative",
  "sourceCommit": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "kind": "missing-test",
  "goal": "두 배 계산에서 음수의 부호를 유지하세요.",
  "files": [{"path": "price.mjs", "content": "export const twice = n => Math.abs(n) * 2\n"}],
  "tests": [{"path": "positive.test.mjs", "content": "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { twice } from './price.mjs'\ntest('positive', () => assert.equal(twice(3), 6))\n"}],
  "holdout": [{"path": "negative.test.mjs", "content": "import test from 'node:test'\nimport assert from 'node:assert/strict'\nimport { twice } from './price.mjs'\ntest('negative', () => assert.equal(twice(-2), -4))\n"}],
  "solution": [{"path": "price.mjs", "content": "export const twice = n => n * 2\n"}],
  "targets": ["positive"]
}
~~~

### 검증 후 실행

먼저 입력 형식과 지문만 확인합니다. 이 단계에서는 과제의 코드, 테스트, 모델을 실행하지 않습니다.

~~~powershell
$suite = 'D:\private\bugs.json'
node tools/benchmark.ts --suite $suite
~~~

공개 코드·테스트의 외부 전송 가능 여부와 정답·비공개 검사의 안전성을 직접 검토합니다. 실행을 허용할 입력인 경우에만 출력에서 확인한 `suiteDigest`를 직접 지정합니다. 입력이나 검사 환경이 바뀌면 기존 지문은 거부됩니다.

~~~powershell
$digest = '검토한 suiteDigest로 교체'
node tools/benchmark.ts --suite $suite --approve-suite $digest --mode fixture
~~~

승인하면 임시 폴더에서 공개 검사와 별도 회귀 검사로 기준본의 실패와 정답의 수정을 확인합니다. 모의 응답을 사용하는 `fixture`도 실제 테스트 코드를 실행합니다. 등록된 정답과 다른 모델 변경은 기본적으로 검사 실행을 거부합니다. `--review-patches`를 추가하면 대화형 PC 터미널에 표시되는 후보를 검토하고 60초 안에 해당 지문을 입력해 허용할 수 있습니다.

| 모드 | 모델과 추가 조건 |
|---|---|
| `fixture` | 네 가지 방식 모두 등록 정답을 이용한 모의 응답으로 비교합니다. |
| `local` | Ollama 단독입니다. `--model`에 이미 설치한 모델을 지정합니다. |
| `single` | Codex 단독입니다. `--allow-login`이 필요합니다. |
| `mixed` | Ollama가 계획하고 Codex가 구현합니다. `--allow-login`이 필요합니다. |
| `parallel` | Codex와 Ollama가 각각 후보를 생성합니다. `--allow-login`이 필요합니다. |

실모델 모드는 한 번에 한 방식으로 10건을 실행합니다. 로그인한 CLI를 호출하는 모드는 선택 코드와 요청이 외부에 전송되고 계정 사용량이 소모될 수 있습니다. 제공자 정책과 계정 권한이 허용할 때만 실행하세요.

~~~powershell
node tools/benchmark.ts --suite $suite --approve-suite $digest --mode local --model gemma4:12b --review-patches
~~~

### 결과 비교

비교할 보고서에서 `suiteDigest` 및 과제별 `commit`, `inputHash`, `baselineDigest`가 일치하는지 먼저 확인합니다. `commit`은 선택한 파일만으로 재구성한 임시 커밋입니다. `baselineDigest`에는 공개·비공개 검사와 정답의 실제 결과도 포함됩니다. 모의 응답과 실모델 결과를 분리해 해석하세요.

성공 수와 함께 공개 검사, 비공개 회귀, 수동 개입과 대기 시간, 모델 호출과 확인 가능한 사용량, 전체 걸린 시간, 차단 사유를 기록합니다. 충돌 과제에서는 사용자 변경을 보존하고 적용을 차단해야 성공입니다. 비교 실행은 최종 적용 승인 전에 종료하므로 원본 적용과 Undo 검증은 별도 시험으로 확인합니다.

### 보관된 실제 결함 보고서 네 개 비교

[보고서 비교 도구](../tools/compare-benchmarks.mjs)는 개인 소유의 결함 10건을 측정한 기존 결과를 읽어 별도 모델 호출 없이 JSON 요약을 출력합니다. 각 파일은 같은 기준에서 만든 UTF-8 JSON이어야 합니다. 모의 결과와 실제 결과가 섞이거나, 모드가 중복되거나, 버전·환경·로컬 모델·입력·커밋·기준 검사 지문이 다르면 비교를 중단합니다.

~~~powershell
node tools/compare-benchmarks.mjs single.json local.json mixed.json parallel.json
~~~

원본에 충돌이 있어 쓰기를 막은 경우는 `preserved`, 비공개 회귀를 통과한 경우는 `passed`로 구분합니다. `reportedCases`는 해당 수치를 보고한 과제 수입니다. 미보고 값은 합산에서 제외하며, 수치가 전혀 없으면 `null`입니다. 모델마다 토큰 집계 기준이 다를 수 있습니다. 호출·대기·개입과 시간 중앙값을 함께 보고, 사용량을 금액으로 자동 환산하지 마세요.

요약에 프로젝트명, 경로, 커밋이나 원문은 넣지 않습니다. 항목 번호는 네 보고서의 과제 이름을 오름차순으로 정렬한 순서입니다. 입력 지문을 대조해도 보고서의 진위, 결함의 출처, 실제 과금액까지 증명할 수는 없습니다.

## 재현 시험

설치가 완료된 개발 환경에서 아래 명령으로 검사기·캔버스·작업본 시험을 실행할 수 있습니다. 해당 환경 변수로 등록한 외부 검사기만 실제 실행 시험에 참여합니다. 실행기를 등록하지 않은 시험이나 파일시스템이 허용하지 않는 링크 시험이 건너뛰어졌는지 결과를 확인하세요.

~~~powershell
node --test test/checks.test.ts test/cache.test.ts test/worktree.test.ts test/workspace.test.ts web/tests/graph.test.js
~~~
