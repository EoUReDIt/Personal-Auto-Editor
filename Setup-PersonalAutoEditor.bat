@echo off
:: Double-click launcher for Install-PersonalAutoEditor.ps1 (the browser version's installer).
:: Uses PowerShell 7 (pwsh), bypasses the script execution policy and asks for
:: Administrator rights (UAC) automatically.
where pwsh >nul 2>nul
if errorlevel 1 (
  echo ERROR: pwsh ^(PowerShell 7^) was not found.
  echo Install it with: winget install --id Microsoft.PowerShell --source winget
  pause
  exit /b 9009
)
pwsh -NoProfile -ExecutionPolicy Bypass -File "%~dp0Install-PersonalAutoEditor.ps1"
