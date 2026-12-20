@echo off
title Buka Firewall Port 3847 (D2D Multimedia Update Server)
net session >nul 2>&1
if errorlevel 1 (
  echo Meminta izin Administrator untuk membuka port TCP 3847 di Windows Firewall...
  powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs"
  exit /b
)

echo Menambahkan rule Windows Firewall untuk D2D Multimedia LAN Update Server (TCP 3847)...
netsh advfirewall firewall delete rule name="D2D Multimedia OTA Update Server" >nul 2>&1
netsh advfirewall firewall add rule name="D2D Multimedia OTA Update Server" dir=in action=allow protocol=TCP localport=3847 profile=private,domain
if errorlevel 1 (
  echo Gagal menambahkan rule Firewall.
) else (
  echo BERHASIL! PC member di LAN kantor sekarang bisa mengakses port 3847.
)
echo.
pause
