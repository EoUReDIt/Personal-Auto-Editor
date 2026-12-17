@echo off
rem Self-test: run this first. It builds and starts nothing. It proves that a log
rem can be written from this window and from PowerShell 7, and checks the
rem scripts for syntax errors without running them.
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
set "LOG=%LOGDIR%\selftest-%STAMP%.log"
>"%LOG%" echo Personal Auto Editor self-test log
if exist "%LOG%" goto logready
set "LOGDIR=%TEMP%\PersonalAutoEditor-logs"
if not exist "%LOGDIR%\" mkdir "%LOGDIR%" >nul 2>nul
set "LOG=%LOGDIR%\selftest-%STAMP%.log"
>"%LOG%" echo Personal Auto Editor self-test log
if exist "%LOG%" goto logready
echo Could not write a log file in "%ROOT%logs" or in "%TEMP%".
pause
exit /b 8

:logready
echo Self-test log: "%LOG%"
>>"%LOG%" echo Step 1 of 2: this window wrote this line, so logging works before PowerShell.
>>"%LOG%" echo Started: %DATE% %TIME%
>>"%LOG%" echo Launcher: "%~f0"
>>"%LOG%" ver
path >>"%LOG%"
pushd "%ROOT%" >>"%LOG%" 2>&1
>>"%LOG%" echo Folder: "%CD%"
>>"%LOG%" echo.
>>"%LOG%" echo ---- pwsh ----
where pwsh >>"%LOG%" 2>&1
if errorlevel 1 goto nopwsh
pwsh --version >>"%LOG%" 2>&1
if not exist "%ROOT%scripts\selftest.ps1" goto noscript

set "ERRFILE=%LOG%.errors.txt"
pwsh -NoLogo -NoProfile -ExecutionPolicy Bypass -File "%ROOT%scripts\selftest.ps1" -LogPath "%LOG%" 2>"%ERRFILE%"
set "CODE=%ERRORLEVEL%"
>>"%LOG%" echo.
>>"%LOG%" echo ---- PowerShell exit code: %CODE% ----
if not exist "%ERRFILE%" goto noerrors
for %%F in ("%ERRFILE%") do if %%~zF GTR 0 goto haserrors
goto noerrors
:haserrors
>>"%LOG%" echo ---- Errors that PowerShell printed ----
type "%ERRFILE%" >>"%LOG%"
:noerrors
if exist "%ERRFILE%" del "%ERRFILE%" >nul 2>nul
if "%CODE%"=="0" goto passed
>>"%LOG%" echo SELF-TEST: problems found, see above
goto show

:passed
>>"%LOG%" echo SELF-TEST: passed
goto show

:nopwsh
set "CODE=9009"
>>"%LOG%" echo SELF-TEST: pwsh (PowerShell 7) was not found.
>>"%LOG%" echo Install it with:  winget install --id Microsoft.PowerShell --source winget
goto show

:noscript
set "CODE=4"
>>"%LOG%" echo SELF-TEST: scripts\selftest.ps1 is missing. Run this from the project folder on the go-port branch, not from inside a ZIP.
goto show

:show
popd >nul 2>nul
echo.
type "%LOG%"
echo.
echo The log is opening in Notepad. Please send this file: "%LOG%"
start "" notepad "%LOG%"
echo.
pause
exit /b %CODE%
