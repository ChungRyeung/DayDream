@echo off
setlocal DisableDelayedExpansion
node --no-addons -e "const [a,b]=process.versions.node.split('.').map(Number);process.exit(a===26&&b>=13&&process.arch==='x64'?0:1)" >nul 2>&1
if errorlevel 1 goto neednode
node "%~dp0cli\main.ts" native-recovery
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%

:neednode
echo DayDream needs Node.js x64 version 26.13 or later in the 26.x series on PATH.
echo No software has been installed. See migration\m5\windows.md
pause
exit /b 1
