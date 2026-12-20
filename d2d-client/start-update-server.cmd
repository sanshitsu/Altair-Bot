@echo off
title D2D Multimedia — LAN OTA Update Server
cd /d "%~dp0"
node server\updateServer.cjs
if errorlevel 1 (
  echo.
  echo Server berhenti dengan kode error %errorlevel%.
  pause
)
