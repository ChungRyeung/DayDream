@echo off
setlocal DisableDelayedExpansion
if defined AC_STUDIO_PREVIEW goto legacy
if defined DD_COMPATIBILITY goto previous
set "DD_NATIVE=%~dp0dist\DayDream-1.11.0-native-windows-x64\DayDream.exe"
if not exist "%DD_NATIVE%" goto previous
if /i "%~1"=="ui" goto board
if /i "%~1"=="native" goto board
"%DD_NATIVE%" %*
exit /b %errorlevel%
:board
"%DD_NATIVE%"
exit /b %errorlevel%
:previous
set "DD_NATIVE=%~dp0dist\DayDream-1.1.0-windows-x64\DayDream.exe"
if not exist "%DD_NATIVE%" goto legacy
if not "%~1"=="" goto native_args
"%DD_NATIVE%"
exit /b %errorlevel%
:native_args
"%DD_NATIVE%" cli %*
exit /b %errorlevel%
:legacy
if "%~1"=="" goto ui
node "%~dp0cli\main.ts" %*
exit /b %errorlevel%

:ui
node "%~dp0cli\main.ts" ui
set "result=%errorlevel%"
if not "%result%"=="0" pause
exit /b %result%
