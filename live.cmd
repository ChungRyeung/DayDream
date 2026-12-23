@echo off
setlocal
if not defined LOCALAPPDATA exit /b 1
set "AC_HOME=%LOCALAPPDATA%\ac-participant-096"
set "AC_STUDIO_PREVIEW=1"
set "AC_REMOTE_ORIGIN="
set "AC_BOT_WEBHOOK="
if "%~1"=="" (
  call "%~dp0ac.cmd" ui
) else (
  call "%~dp0ac.cmd" %*
)
exit /b %errorlevel%
