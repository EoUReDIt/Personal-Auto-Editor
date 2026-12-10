@echo off
:: Double-click launcher for Install-PersonalAutoEditor.ps1
:: Bypasses PowerShell execution policy and triggers Administrator UAC elevation automatically.
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-PersonalAutoEditor.ps1"
