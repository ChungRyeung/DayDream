@echo off
setlocal DisableDelayedExpansion
if not defined LOCALAPPDATA exit /b 1
node --no-addons -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a===26&&b>=13&&process.arch==='x64'?0:1)" >nul 2>&1
if errorlevel 1 goto neednode
set "DAYDREAM_M6=1"
set "DAYDREAM_M7=1"
set "DAYDREAM_M8=1"
set "DAYDREAM_M8_LAUNCH=1"
set "AC_HOME=%LOCALAPPDATA%\DayDream-M8\profile"
set "DAYDREAM_M6_ROOT=%LOCALAPPDATA%\DayDream-M8\projects"
set "AC_STUDIO_PREVIEW=1"
set "AC_EDITION=full"
set "AC_REMOTE_ORIGIN="
set "AC_REMOTE_PORT="
set "AC_BOT_WEBHOOK="
if "%DAYDREAM_M8_WEBHOOK%"=="1" set "AC_BOT_WEBHOOK=1"
if not exist "%DAYDREAM_M6_ROOT%\." mkdir "%DAYDREAM_M6_ROOT%" || exit /b 1
node "%~dp0cli\main.ts" %*
exit /b %errorlevel%

:neednode
echo DayDream M8 requires x64 Node.js 26.13 or later in the 26.x series. 1>&2
echo No software has been installed. See migration\m8\windows.md 1>&2
exit /b 1
