# DayDream M6 · Windows x64 격리 전환판

## 시작

1. Windows x64와 PATH에 있는 Node.js x64 26.13.0 이상 26.x가 필요합니다. 실행 스크립트는 도구와 모델을 설치하지 않습니다. 압축본의 SHA-256을 별도 체크섬과 비교하고, 기존 설치와 다른 새 폴더에 전부 풉니다.
2. **DayDream-M6.cmd**를 실행합니다. 처음 열면 전용 폴더 두 개가 생성됩니다. 작업실 상단에 M6 Rust가 표시되는지 확인합니다. EXE를 단독으로 실행하면 작업실에 연결되지 않습니다.
3. 탐색기 주소창에 `%LOCALAPPDATA%\DayDream-M6\projects`를 입력합니다. 그 아래에 개인 키·환경 설정을 빼고 준비한 **별도 프로젝트 사본**을 둡니다. 예를 들어 projects\demo를 새 작업의 폴더로 선택합니다. projects 자체, 원래 폴더를 가리키는 정션이나 심볼릭 링크는 사용할 수 없습니다.
4. 캔버스에서 역할과 연결을 편집합니다. 직접 참여는 역할 설정에서 고릅니다. 전송 계획과 권한을 확인한 후 실행합니다. **Alt+7**에서 역할·대기열을 열고 작업을 선택하면 해당 노드로 돌아갑니다. 참여 CLI의 입력은 권한을 보유한 주 창에서 합니다. F11은 읽기 전용 분리 창입니다.
5. 테스트 실행과 검토가 가능합니다. **원본 적용·파일 일괄 변경·복원·Undo는 M6에서 잠겨 있습니다.** 이 단계에서는 후보와 최종 변경 내용을 확인합니다. 이 제한을 외부 프로그램 전체에 대한 OS 샌드박스로 해석하지 마세요. 실행 권한이 있는 훅과 외부 도구는 별도로 검토합니다.

## 같은 엔진으로 웹 보기

작업실의 웹 복귀 기능 또는 `DayDream-M6.cmd web`을 사용합니다. 참여 CLI 입력권은 같은 실행과 역할에서 일회용 코드를 이용해 넘깁니다. 프로필은 `%LOCALAPPDATA%\DayDream-M6\profile`, PC 주소는 로컬 8768 포트입니다. 이전 전환 시험 데몬이 이 포트를 사용 중이면 해당 작업을 정상 종료하세요. M6 프로필과 기존 프로필을 병합하지 마세요.

## 종료와 기존 버전

작업과 입력을 마친 뒤 `DayDream-M6.cmd down`으로 정상 종료합니다. 기존 프로필을 사용하는 M5 호환 경로는 DayDream-Native.cmd와 DayDream-Web.cmd입니다. M6 실행을 그쪽에서 다시 시작하거나 적용하지 마세요. M6에서 진행 중인 실행·후보·승인을 기존 프로필로 이전하지 않습니다. DayDream-Recovery.cmd는 기존 프로필용입니다. 종료 불명 메시지가 보이면 기존 자식 프로세스와 격리 작업을 확인하고 임의로 재시도하지 마세요.

## 구성

SHA256SUMS.txt에서 포함 파일을 확인할 수 있습니다. 코드 서명 전의 개발용 전환본입니다. 이용 조건은 LICENSE, 외부 모듈은 THIRD_PARTY_NOTICES.md 및 각 라이선스를 참조하세요. CLI 로그인과 유료 API 사용 동의는 이전과 동일하게 별도입니다. 로그인에 실패하면 다른 경로로 자동 전송하지 않습니다.

## English

Verify the SHA-256, extract the entire archive to a fresh folder and start DayDream-M6.cmd. Use an existing x64 Node.js 26.13 or newer 26.x runtime on Windows x64. Select a separate project copy inside %LOCALAPPDATA%\DayDream-M6\projects. Alt+7 opens resources and the queue. The preview runs workflows and checks and shows final changes. Original writes, restore and Undo are disabled. Use DayDream-M6.cmd web for the same daemon and DayDream-M6.cmd down to stop it. DayDream-Native.cmd and DayDream-Web.cmd use the separate M5 profile. Do not replay work or transfer approvals between profiles.
