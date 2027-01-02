# M1 · Windows 접근성과 입력 점검

Windows x64의 DayDream 저장소 루트에서 실행한다. [스크립트](uia-smoke.ps1)는 Windows에 포함된 .NET Framework 4.x 컴파일러와 UI Automation 어셈블리로 [검사기](UiaSmoke.cs)를 빌드한다. 추가 패키지, 네트워크 연결, 로그인, 입력기 전환, 실행 정책 변경은 필요 없다.

```powershell
$env:PATH = (Join-Path $HOME '.cargo/bin') + ';' + $env:PATH
cargo build --offline --locked --manifest-path native/Cargo.toml --bin daydream-preview --target-dir native/target/m1
pwsh.exe -NoProfile -NonInteractive -STA -File .\migration\m1\uia-smoke.ps1
```

배포본을 직접 검사할 때는 저장소 루트에서 다음 명령을 사용한다.

```powershell
pwsh.exe -NoProfile -NonInteractive -STA -File .\migration\m1\uia-smoke.ps1 -Executable .\dist\DayDream-Native-windows-x64.exe
```

검사기는 전용 빌드를 `--uia-smoke`로 실행한다. 새 프로세스 소유의 창과 자식 컨트롤에만 메시지를 보낸다. UI Automation은 관찰에만 사용한다. 미리보기 창은 화면 뒤쪽에 열렸다가 종료된다. 실행 도중 해당 창에 직접 입력하면 결과가 달라질 수 있다.

## 2026-12-27 관측

초기 디버그 검사에서 16개 조건이 통과했다. 화면 이동과 종료 검사를 추가한 뒤 최종 로컬 빌드에서 18개 조건이 모두 통과했다. 시험한 실행 파일의 SHA-256은 `859677828DEE17A151D839CD27CA620DB385D5E7891C60ABA45CF2B37408138F`다.

표시된 시험 창에서 `--frame-check`를 3회 실행했다. 100개 노드, 4개 패널에서 매회 한글을 포함한 모의 입력 40회와 분할선 이동 40회를 따로 재생했다. [각 회차의 95백분위수](timing.json)를 보면 EDIT 값 변경부터 모의 에코를 그리고 DwmFlush가 끝날 때까지 중앙값 17.884ms, 최댓값 21.114ms였다. 분할선 이동 간격은 각각 18.591ms와 32.019ms였다. 물리 키 입력 지연이나 모니터 표시 시점은 측정하지 않았다. 세 번 모두 그리기 대상을 강제로 해제한 다음 다시 그리는 데 성공했다. 그래픽 드라이버는 재설정하지 않았다.

| 대상 | 확인한 동작 |
| --- | --- |
| Windows 창 | 144 DPI, 150% 배율에서 780×560 및 1240×780 DIP로 크기를 바꾼 뒤 두 컨트롤의 직사각형이 부모 창 안에 위치했다. |
| 실제 모니터 이동 | 활성 데스크톱 화면 2개가 연결되어 있었다. 미리보기 창만 두 화면에 차례로 옮겼다. 각 화면에서 창에 보고된 DPI가 해당 화면의 배율인 120 DPI(125%), 144 DPI(150%)와 일치했고 두 컨트롤의 영역이 부모 창 안에 유지됐다. 최초 144 DPI로 복귀했다. 기기 식별자는 저장하지 않았다. |
| 크기 변경 메시지 | 실제 배율을 유지한 상태에서 창 자체가 임시 사각형과 원래 사각형을 가리키는 WM_DPICHANGED를 3쌍 보냈다. 6회 모두 요청한 사각형과 실제 창 크기가 일치했다. |
| 접근성 | F2로 영어 전환 후 EDIT 이름은 `Local echo · Code`, LISTBOX 이름은 `Workflow nodes`였다. F8 목록에서 4개 항목과 현재 선택을 읽었다. 아래쪽 화살표로 이동하고 Enter로 적용하면 EDIT 이름이 테스트 역할로 바뀌었다. |
| 문자 입력 | UTF-16으로 보낸 한글과 이모지의 값이 UI Automation을 통해 그대로 읽혔다. |
| 조합과 반복 | 조합 시작, Enter, 조합 종료, 키를 떼기 전 Enter, 반복 플래그가 있는 Enter 순서로 보냈다. 대기열 끝 표시가 도달해도 입력이 남았다. 새 Enter 후 입력이 비고 선택 역할의 모의 입력 횟수가 1이었다. |
| 종료 | 시작 시점과 종료 직전에 검사 대상이 전면 창이 아니었다. 미리보기 프로세스는 정상 종료했고 부모, EDIT, LISTBOX의 기존 HWND가 더 이상 해당 프로세스에 연결되어 있지 않았다. |

## 수정 근거와 한계

- 첫 기동에서 `0xc0000139`가 발생했다. 이 환경의 기본 공용 컨트롤 DLL에 `GetWindowSubclass`가 없어 조합 상태를 편집 컨트롤 소유 스레드에 보관한다.
- 속성 주석만으로는 표준 컨트롤의 이름이 안정적으로 노출되지 않았다. 각 컨트롤 앞에 별도 STATIC 레이블을 두었다. 관찰 전용 모드에는 입력 레이블을 만들지 않는다.
- 기본 Windows PowerShell의 로컬 스크립트 실행 제한은 유지했다. 설치된 PowerShell 7의 관리형 프록시에서 목록 자식이 노출되지 않아 설치된 .NET Framework 클라이언트를 이용했다. 초기 UI Automation 변경 명령이 미리보기 창을 전면에 표시한 문제는 전용 창 메시지와 읽기 전용 관찰로 해결했다.
- 실제 자모 조합, 후보 선택, 물리 키 반복, 내레이터 음성, 125%·150% 이외의 배율은 이 시험 범위 밖이다. 합성 메시지는 IME 처리 순서를 검사한다. 외부 CLI와 실제 워크플로우에는 입력하지 않는다.
