@echo off
setlocal DisableDelayedExpansion
if "%~1"=="" goto ui
node "%~dp0cli\main.ts" %*
exit /b %errorlevel%

:ui
node "%~dp0cli\main.ts" ui
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
