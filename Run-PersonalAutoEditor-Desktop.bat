@echo off
:: Double-click to build and start the Personal Auto Editor desktop app (Go).
:: Uses PowerShell 7 (pwsh). Everything is written to a log in the "logs"
:: folder next to this file.
:: To start the app without rebuilding:  Run-PersonalAutoEditor-Desktop.bat skipbuild
setlocal
cd /d "%~dp0"
if not exist "%~dp0logs" mkdir "%~dp0logs"

where pwsh >nul 2>nul
if errorlevel 1 goto nopwsh

if /i "%~1"=="skipbuild" (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\run-desktop.ps1" -SkipBuild
) else (
  pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\run-desktop.ps1"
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

:nopwsh
set "ERRLOG=%~dp0logs\launcher-error.log"
> "%ERRLOG%" echo Personal Auto Editor launcher, %DATE% %TIME%
>> "%ERRLOG%" echo ERROR: pwsh (PowerShell 7) was not found, so nothing was built or started.
>> "%ERRLOG%" echo This launcher only uses PowerShell 7, not the older Windows PowerShell.
>> "%ERRLOG%" echo Install it with: winget install --id Microsoft.PowerShell --source winget
>> "%ERRLOG%" echo Then open a new window and run this file again.
>> "%ERRLOG%" echo PATH=%PATH%
type "%ERRLOG%"
echo.
echo This message was saved to: %ERRLOG%
pause
exit /b 9009
