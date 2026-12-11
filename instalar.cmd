@echo off
rem Instalador de la app del plantel: pide permiso de administrador y ejecuta instalar.ps1.
fltmc >nul 2>&1 || (powershell -NoProfile -Command "Start-Process -FilePath '%~f0' -Verb RunAs" & exit /b)
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0instalar.ps1"
