@echo off
title Pasang Autostart D2D Update Server
setlocal
set "STARTUP_DIR=%APPDATA%\Microsoft\Windows\Start Menu\Programs\Startup"
set "VBS_PATH=%STARTUP_DIR%\D2D-Multimedia-Update-Server.vbs"
set "SERVER_SCRIPT=%~dp0server\updateServer.cjs"

(
  echo Set WshShell = CreateObject("WScript.Shell"^)
  echo WshShell.CurrentDirectory = "%~dp0"
  echo WshShell.Run "node """ ^& "%SERVER_SCRIPT%" ^& """", 0, False
) > "%VBS_PATH%"

echo Autostart berhasil dipasang di:
echo %VBS_PATH%
echo.
echo Server update D2D Multimedia akan otomatis berjalan di latar belakang saat Windows dinyalakan.
echo Untuk menghapus autostart, cukup hapus file .vbs tersebut.
echo.
pause
