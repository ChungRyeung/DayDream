@echo off
setlocal DisableDelayedExpansion
set "CanvasPS=%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe"
set "CanvasPolicy="
for %%I in (pwsh.exe) do if not "%%~$PATH:I"=="" set "CanvasPS=%%~$PATH:I"
if not "%~2"=="" goto usage
set "CanvasMode="
if /i "%~1"=="--check" set "CanvasMode=-CheckOnly"
if /i "%~1"=="-CheckOnly" set "CanvasMode=-CheckOnly"
if defined CanvasMode goto run
if not "%~1"=="" goto usage

:run
set "PSModulePath="
if defined CanvasMode set "COREPACK_ENABLE_NETWORK=0"
rem Respect any configured policy. On a stock Windows client allow local
rem scripts for this process only. No registry or profile changes.
"%CanvasPS%" -NoLogo -NoProfile -NonInteractive -Command "if (Get-ExecutionPolicy -List | Where-Object { $_.ExecutionPolicy -ne 'Undefined' }) { exit 1 }"
if not errorlevel 1 set "CanvasPolicy=-ExecutionPolicy RemoteSigned"
"%CanvasPS%" -NoLogo -NoProfile -NonInteractive %CanvasPolicy% -File "%~dp0tools\setup.ps1" %CanvasMode%
exit /b %errorlevel%

:usage
echo setup.cmd [--check]
exit /b 2
