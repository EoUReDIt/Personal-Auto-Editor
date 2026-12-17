@echo off
rem Double-click to build and start the Personal Auto Editor desktop app (Go).
rem The log starts on the lines below, before PowerShell is used, so a log is
rem written even when PowerShell itself fails. The window always waits for a
rem key press before it closes.
rem To start the app without rebuilding:  Run-PersonalAutoEditor-Desktop.bat skipbuild
setlocal EnableExtensions DisableDelayedExpansion
set "ROOT=%~dp0"
set "STAMP=%DATE%_%TIME%"
set "STAMP=%STAMP:/=-%"
set "STAMP=%STAMP:\=-%"
set "STAMP=%STAMP::=-%"
set "STAMP=%STAMP:.=-%"
set "STAMP=%STAMP:,=-%"
set "STAMP=%STAMP: =_%"
set "LOGDIR=%ROOT%logs"
if not exist "%LOGDIR%\" mkdir "%LOGDIR%" >nul 2>nul
set "LOG=%LOGDIR%\launcher-%STAMP%.log"
>"%LOG%" echo Personal Auto Editor launcher log
if exist "%LOG%" goto logready
set "LOGDIR=%TEMP%\PersonalAutoEditor-logs"
if not exist "%LOGDIR%\" mkdir "%LOGDIR%" >nul 2>nul
set "LOG=%LOGDIR%\launcher-%STAMP%.log"
>"%LOG%" echo Personal Auto Editor launcher log
if exist "%LOG%" goto logready
echo Could not write a log file in "%ROOT%logs" or in "%TEMP%".
pause
exit /b 8

:logready
echo Log file: "%LOG%"
>>"%LOG%" echo Started: %DATE% %TIME%
>>"%LOG%" echo Launcher: "%~f0"
>>"%LOG%" echo Arguments: %*
>>"%LOG%" ver
path >>"%LOG%"

pushd "%ROOT%" >>"%LOG%" 2>&1
if errorlevel 1 goto nofolder
>>"%LOG%" echo Folder: "%CD%"

if not exist "scripts\run-desktop.ps1" goto noscripts
if not exist "go.mod" goto nobranch
if not exist "main.go" goto nobranch

>>"%LOG%" echo.
>>"%LOG%" echo ---- git ----
where git >nul 2>nul
if errorlevel 1 goto nogit
git rev-parse --abbrev-ref HEAD >>"%LOG%" 2>&1
git log -1 --oneline >>"%LOG%" 2>&1
goto gitdone
:nogit
>>"%LOG%" echo git not found on PATH
:gitdone

>>"%LOG%" echo.
>>"%LOG%" echo ---- pwsh ----
where pwsh >>"%LOG%" 2>&1
if errorlevel 1 goto nopwsh
pwsh --version >>"%LOG%" 2>&1

set "SKIP="
if /i "%~1"=="skipbuild" set "SKIP=-SkipBuild"
set "ERRFILE=%LOG%.errors.txt"
>>"%LOG%" echo.
>>"%LOG%" echo ---- Starting scripts\run-desktop.ps1 %SKIP% ----
echo Building and starting Personal Auto Editor. This can take a few minutes the first time.
pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%ROOT%scripts\run-desktop.ps1" -LogPath "%LOG%" %SKIP% 2>"%ERRFILE%"
set "CODE=%ERRORLEVEL%"
>>"%LOG%" echo.
>>"%LOG%" echo ---- PowerShell exit code: %CODE% ----

if not exist "%ERRFILE%" goto noerrors
for %%F in ("%ERRFILE%") do if %%~zF GTR 0 goto haserrors
goto noerrors
:haserrors
>>"%LOG%" echo ---- Errors that PowerShell printed ----
type "%ERRFILE%" >>"%LOG%"
echo.
echo PowerShell printed these errors:
type "%ERRFILE%"
:noerrors
if exist "%ERRFILE%" del "%ERRFILE%" >nul 2>nul

if "%CODE%"=="0" goto success
>>"%LOG%" echo RESULT: failed, exit code %CODE%
echo.
echo Something failed. The log is opening in Notepad.
echo Please send this file: "%LOG%"
start "" notepad "%LOG%"
goto finish

:success
>>"%LOG%" echo RESULT: finished without errors
echo.
echo Done. Log file: "%LOG%"
goto finish

:nofolder
set "CODE=3"
>>"%LOG%" echo ERROR: could not open the folder "%ROOT%"
echo ERROR: could not open the folder "%ROOT%"
goto stopped

:noscripts
set "CODE=4"
>>"%LOG%" echo ERROR: scripts\run-desktop.ps1 is missing next to this launcher.
>>"%LOG%" echo Run this file from the project folder itself. If it was opened from inside
>>"%LOG%" echo a ZIP file, extract the ZIP first, then run it from the extracted folder.
echo ERROR: scripts\run-desktop.ps1 is missing next to this launcher.
echo Run this file from the project folder. If you opened it inside a ZIP, extract the ZIP first.
goto stopped

:nobranch
set "CODE=5"
>>"%LOG%" echo ERROR: go.mod or main.go is missing, so this folder is not on the go-port branch.
>>"%LOG%" echo Switch with:  git fetch  then  git switch go-port
echo ERROR: this folder is not on the go-port branch, so there is no Go app to build.
echo Switch with:  git fetch  then  git switch go-port
goto stopped

:nopwsh
set "CODE=9009"
>>"%LOG%" echo ERROR: pwsh (PowerShell 7) was not found, so nothing was built or started.
>>"%LOG%" echo Install it with:  winget install --id Microsoft.PowerShell --source winget
>>"%LOG%" echo Then open a new window and run this file again.
echo ERROR: pwsh (PowerShell 7) was not found, so nothing was built or started.
echo Install it with:  winget install --id Microsoft.PowerShell --source winget
goto stopped

:stopped
echo.
echo The log opens in Notepad. Please send this file: "%LOG%"
start "" notepad "%LOG%"

:finish
popd >nul 2>nul
echo.
pause
exit /b %CODE%
