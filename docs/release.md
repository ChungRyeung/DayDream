# 저장소 소유자를 위한 Windows 배포 안내

## 공개 전 확인

1. [이용 조건](../LICENSE)과 [제3자 고지](../THIRD_PARTY_NOTICES.md)를 확인합니다. DayDream 원본에는 개인 비상업적 라이선스가 적용됩니다. GitHub에서 별도의 Apache, MIT 등 라이선스 템플릿을 추가하지 마세요.
2. 공개하려는 파일과 실제 Git 이력을 확인합니다. 처음이라면 아래의 소스 내보내기로 **새 폴더**를 만든 뒤 그 폴더만 저장소로 사용하세요. 상위 작업 폴더, 기존 Git 이력, 개인 검증 자료를 올리지 마세요.
3. 저장소 공개 범위와 연락 창구를 확인하세요. [GitHub 서비스 약관 D항](https://docs.github.com/en/site-policy/github-terms/github-terms-of-service#d-user-generated-content)은 공개 저장소 열람과 GitHub 내 포크 등 서비스별 권리를 정합니다. GitHub 및 계열사의 콘텐츠 이용과 AI 학습 관련 조항도 확인하세요. 소스 공개를 원하지 않는다면 비공개로 유지하세요.

## 패키지 만들기

PowerShell에서 의존성이 준비된 프로젝트 루트로 이동합니다.

~~~powershell
.\setup.cmd --check
pnpm.cmd run typecheck
pnpm.cmd run test
node tools/release.mjs
~~~

- `dist/DayDream-0.10.0-windows-x64.zip`은 Windows용 소스 배포본이며 `.sha256`은 해당 파일의 해시입니다. `Get-FileHash .\dist\DayDream-0.10.0-windows-x64.zip -Algorithm SHA256` 결과로 비교할 수 있습니다. 이 해시는 배포자 신원을 인증하는 전자 서명이 아닙니다.
- `node tools/release.mjs --source ..\DayDream`은 Git 이력 없이 허용된 파일만 빈 새 경로에 내보냅니다. 같은 이름의 폴더가 이미 존재하면 중단합니다. 기존 배포 ZIP의 내용이 달라진 경우에도 덮어쓰지 않습니다.
- 배포에 파일을 추가하려면 [파일 목록](../tools/release-files.json)에 프로젝트 상대 경로를 넣고 검토하세요. 로컬 프로필, 개인 검증 자료, 시험 잔여 폴더, 의존성, 빌드 EXE는 배포하지 않습니다. 새 버전은 모든 패키지, 런타임 상수, 모바일 캐시, 문서의 버전을 맞춥니다.
- [SVG 원본](../web/daydream.svg)을 수정하면 `node tools/icons.mjs`로 아이콘을 내보낼 수 있습니다. 이 디자인 작업에는 Chrome 또는 Edge와 별도의 `playwright-core`가 필요합니다. 일반 실행과 ZIP 생성에는 이미 내보낸 아이콘을 사용합니다.

## 게시

새 GitHub 저장소를 만들 때 제목은 DayDream으로 설정하고 라이선스 자동 추가는 선택하지 마세요. 소유자가 직접 소스와 커밋 작성자 정보, GitHub Actions 설정과 노출 범위를 검토한 후에만 게시합니다. [Windows CI](../.github/workflows/windows.yml)는 PR과 푸시, 수동 실행으로 검사하며 배포 권한을 요청하지 않습니다.

정식 배포 시 검증한 커밋에 `v0.10.0` 태그로 [GitHub Release 초안](https://docs.github.com/en/repositories/releasing-projects-on-github/managing-releases-in-a-repository)을 만들고 ZIP과 SHA-256 파일을 함께 첨부하세요. Windows 요구 환경, 개인 비상업적 이용 조건, 모델과 인증 정보가 포함되지 않는다는 점을 릴리스 설명에 표시하세요. 이 절차는 자동으로 외부 게시하지 않습니다.
