@echo off
setlocal
cd /d "%~dp0"

if "%~1"=="" goto menu
if /I "%~1"=="aktif" goto aktif
if /I "%~1"=="start" goto aktif
if /I "%~1"=="dev" goto dev
if /I "%~1"=="stop" goto stop

echo Perintah tidak dikenal: %~1
echo Gunakan: Altair.cmd [aktif^|dev^|stop]
exit /b 2

:menu
call npm run manage
exit /b %errorlevel%

:aktif
call npm run aktif
exit /b %errorlevel%

:dev
call npm run dev
exit /b %errorlevel%

:stop
call npm run stop
exit /b %errorlevel%
