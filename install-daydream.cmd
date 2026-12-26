@echo off
setlocal DisableDelayedExpansion
if not "%~2"=="" goto usage
set "Mode="
if /i "%~1"=="--check" set "Mode=-CheckOnly"
if /i "%~1"=="--versions" set "Mode=-ListVersions"
if /i "%~1"=="--switch" set "Mode=-SelectVersion"
if /i "%~1"=="--rollback" set "Mode=-Rollback"
if /i "%~1"=="--clear-selection" set "Mode=-ClearSelection"
if not "%~1"=="" if not defined Mode goto usage
set "PSModulePath="
set "Core=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "Policy="
"%Core%" -NoLogo -NoProfile -NonInteractive -Command "if (Get-ExecutionPolicy -List | Where-Object { $_.ExecutionPolicy -ne 'Undefined' }) { exit 1 }"
if not errorlevel 1 set "Policy=-ExecutionPolicy RemoteSigned"
"%Core%" -NoLogo -NoProfile %Policy% -File "%~dp0tools\installer.ps1" %Mode%
set "Result=%errorlevel%"
if not defined Mode pause
exit /b %Result%

:usage
echo install-daydream.cmd [--check ^| --versions ^| --switch ^| --rollback ^| --clear-selection]
exit /b 2
