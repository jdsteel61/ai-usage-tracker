@echo off
powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "%~dp0scripts\open-windows.ps1"
if errorlevel 1 pause
