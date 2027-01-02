@echo off
setlocal DisableDelayedExpansion
if not defined LOCALAPPDATA exit /b 1
node --no-addons -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a===26&&b>=13&&process.arch==='x64'?0:1)" >nul 2>&1
if errorlevel 1 goto neednode
set "DAYDREAM_M6=1"
set "DAYDREAM_M7=1"
set "DAYDREAM_M8="
set "DAYDREAM_M8_LAUNCH="
set "AC_HOME=%LOCALAPPDATA%\DayDream-M7\profile"
set "DAYDREAM_M6_ROOT=%LOCALAPPDATA%\DayDream-M7\projects"
set "AC_STUDIO_PREVIEW=1"
set "AC_EDITION=full"
set "AC_BOT_WEBHOOK="
set "AC_REMOTE_ORIGIN="
set "AC_REMOTE_PORT="
if not exist "%DAYDREAM_M6_ROOT%\." mkdir "%DAYDREAM_M6_ROOT%" || exit /b 1
set "action=native"
if /i "%~1"=="web" set "action=ui"
if /i "%~1"=="down" set "action=down"
if /i "%~1"=="recovery" set "action=native-recovery"
echo M7 isolated preview. Approval writes to the selected project copy.
echo Use a project copy under "%DAYDREAM_M6_ROOT%".
node "%~dp0cli\main.ts" %action%
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%

:neednode
echo DayDream M7 requires x64 Node.js 26.13 or later in the 26.x series.
echo No software has been installed. See migration\m7\windows.md
pause
exit /b 1
