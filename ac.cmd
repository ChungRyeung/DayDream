@echo off
node "%~dp0cli\main.ts" %*
exit /b %errorlevel%
