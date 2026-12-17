@echo off
:: Double-click to build and start the Personal Auto Editor desktop app (Go).
:: Everything is written to a log in the "logs" folder next to this file.
:: To start the app without rebuilding:  Run-PersonalAutoEditor-Desktop.bat skipbuild
setlocal
cd /d "%~dp0"
if /i "%~1"=="skipbuild" (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\run-desktop.ps1" -SkipBuild
) else (
  powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\run-desktop.ps1"
)
set CODE=%ERRORLEVEL%
echo.
if not "%CODE%"=="0" (
  echo Something failed. Send the newest file in the "logs" folder.
) else (
  echo Done.
)
echo Logs folder: %~dp0logs
pause
exit /b %CODE%
