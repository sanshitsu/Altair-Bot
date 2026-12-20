@echo off
cd /d "%~dp0"
if not exist node_modules\electron-builder\cli.js (
  if not exist ..\altair-launcher\node_modules\electron-builder\cli.js (
    echo Menginstal dependensi D2D Member Launcher...
    call npm install
    if errorlevel 1 exit /b 1
  )
)
call npm run build:exe
