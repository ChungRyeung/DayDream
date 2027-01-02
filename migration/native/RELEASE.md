# Windows ZIP 전환 및 선택적 코드 서명

## 사용자용 버전 전환

[버전 전환 도구](switch_release.ps1)는 사용자가 직접 준비한 **기존 로컬 폴더** 아래에 ZIP을 버전별로 풉니다. 새 폴더를 만들 때마다 별도의 경로를 사용합니다. 앱 자체를 실행하거나 PATH, 작업 폴더, 사용자 프로필, 서비스와 바로가기를 변경하지 않습니다. ZIP을 직접 풀어 실행해도 됩니다.

1. 일반 사용자 권한으로 쓰기 가능한 개인용 폴더를 선택합니다. 공유 폴더, 네트워크 경로, 링크와 기존 프로젝트 폴더는 피합니다.
2. 신뢰하는 배포 경로에서 받은 SHA-256을 준비합니다. 출처를 확인하세요. 같은 위치의 ZIP과 합계 파일을 함께 바꿀 수 있으면 두 값의 일치만으로 발행자를 확인할 수 없습니다.
3. PowerShell에서 아래처럼 첫 버전을 등록하고 같은 방법으로 새 버전을 등록합니다. 반환된 경로를 직접 확인한 뒤 실행합니다. 프로필 충돌을 피하려면 이전 버전의 작업과 서비스를 먼저 정상 종료하세요.

```powershell
$store = 'D:\Apps\DayDream'
$zip = 'D:\Downloads\DayDream-1.19.0-native-windows-x64.zip'
$sha = Read-Host '확인한 64자리 ZIP SHA-256'
.\migration\native\switch_release.ps1 -Action Stage -Store $store -Zip $zip -ExpectedSha256 $sha
.\migration\native\switch_release.ps1 -Action Current -Store $store
.\migration\native\switch_release.ps1 -Action Rollback -Store $store
```

- `Stage`는 ZIP 해시와 12개 경로, 용량, 내부 파일별 해시를 대조합니다. 검사에 실패하면 현재 선택을 변경하지 않습니다. 중단된 준비 폴더는 사용자 확인을 위해 그대로 둡니다.
- `Current`는 파일과 목록을 다시 검사하고 현재 선택한 실행 파일 경로를 출력합니다. `Rollback`은 직전에 등록한 버전을 다시 검사하고 경로를 전환합니다. 최소 두 버전을 등록해야 합니다. 원래 폴더는 유지됩니다.
- 선택 정보는 전용 폴더의 `DayDream-release.json`에 저장됩니다. 이 정보와 백업은 프로필 데이터와 독립적입니다. 이미 열린 프로필과 작업 기록은 변경되지 않으므로 필요한 경우 별도 백업을 마련하고 버전 호환성을 확인하세요.
- 서명된 배포본의 발행자를 확인하려면 `Stage`에 `-SignerThumbprint`와 사전에 확인한 인증서 지문 40자리를 추가합니다. 다섯 실행 파일의 Authenticode 신뢰 상태와 발행자 지문을 확인합니다. 이후 새 버전도 같은 지문을 요구합니다. 발행자가 바뀌면 별도 폴더에서 다시 확인합니다. Windows 신뢰 상태 확인 중 인증 기관 통신이 발생할 수 있습니다.

## 개발자용 서명

`python -B migration/native/package.py`는 기본적으로 서명 없이 동작합니다. 서명은 사용자가 이미 보유한 현재 사용자 인증서 저장소의 코드 서명 인증서와 Windows SDK SignTool이 있을 때만 선택할 수 있습니다.

```powershell
$cert = Read-Host 'CurrentUser/My 코드 서명 인증서 40자리 지문'
python -B migration/native/package.py --sign-thumbprint $cert
```

필요하면 인증 기관이 제공하는 HTTPS RFC 3161 주소를 `--timestamp-url`로 지정합니다. 타임스탬프를 요청하면 해당 서버와 통신합니다. 인증서 지문은 인증서를 고르는 값이며 파일 서명과 타임스탬프 다이제스트는 SHA-256입니다. 서명된 파일에 공개 발행자 정보가 포함됩니다. 개인 키나 인증서 암호를 소스 코드, 명령 인수 또는 저장소에 넣지 마세요.

빌드 도구는 앱 구성 실행 파일 4개를 임시 복사본에서 서명·확인하고 그 결과를 바탕으로 실행기 안의 무결성 목록을 만듭니다. 마지막으로 실행기를 서명·확인하고 ZIP의 내부 합계와 외부 체크섬을 생성합니다. 서명 실패 시 배포를 중단합니다. 도구 설치나 인증서 자동 발급은 수행하지 않습니다.

## English

Use `switch_release.ps1` with an existing, trusted private local directory. Stage your current Windows ZIP first and then its replacement using the verified 64-character SHA-256 for each archive. The script verifies the archive, file list and per-file hashes before switching its own release pointer. `Current` verifies and prints the selected launcher path. `Rollback` verifies and switches to the previously staged path. Start the resulting executable yourself after closing the previous application and service. This process leaves previous versions, profiles, shortcuts and PATH alone. It cannot roll back changes to user data.

For signed builds, pass a separately verified `-SignerThumbprint` to Stage. It verifies the trusted signer of all five programs and pins it for updates. To produce a signed build, supply `--sign-thumbprint` to `package.py` and optionally an HTTPS RFC 3161 endpoint via `--timestamp-url`. This requires an existing certificate in the current user's My store and Windows SDK SignTool. The identity on the public signing certificate is visible to recipients. Signatures cover the final programs before package hashes are generated. Default builds remain unsigned.
