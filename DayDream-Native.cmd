@echo off
setlocal DisableDelayedExpansion
set "DD_NATIVE=%~dp0dist\DayDream-1.12.0-native-windows-x64\DayDream.exe"
if not exist "%DD_NATIVE%" goto missing
"%DD_NATIVE%" %*
exit /b %errorlevel%
:missing
echo Build the portable Windows package with python migration\native\package.py or open an extracted DayDream.exe.
exit /b 1
