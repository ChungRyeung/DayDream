@echo off
setlocal DisableDelayedExpansion
if defined DD_COMPATIBILITY goto legacy
set "DD_NATIVE=%~dp0dist\DayDream-1.11.0-native-windows-x64\DayDream.exe"
if not exist "%DD_NATIVE%" goto legacy
"%DD_NATIVE%" %*
exit /b %errorlevel%
:legacy
node "%~dp0cli\main.ts" %*
exit /b %errorlevel%
