#Requires -Version 7.0
# Runs the desktop app with live-reloading screens: Vite serves the screens on
# a local port (5173 unless you choose another) and the Go app shows them,
# answering /api itself. The built .exe opens no port at all; only this
# developer mode does.
#
# Pick another port:  .\scripts\dev-desktop.ps1 -Port 5180
# or set PAE_DEV_PORT=5180 in your .env (or as an environment variable).
#
# Stop with Ctrl+C. Needs Go 1.26+, Node.js and the npm packages (npm install).
param(
    [int]$Port = 0
)
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)

if ($Port -eq 0 -and $env:PAE_DEV_PORT) { $Port = [int]$env:PAE_DEV_PORT }
if ($Port -eq 0 -and (Test-Path '.env')) {
    foreach ($line in Get-Content '.env') {
        if ($line -match '^\s*PAE_DEV_PORT\s*=\s*(\d+)\s*$') { $Port = [int]$Matches[1] }
    }
}
if ($Port -eq 0) { $Port = 5173 }
if ($Port -lt 1024 -or $Port -gt 65535) {
    throw "Port $Port is outside 1024-65535. Pick another with -Port."
}

# Check the port is free before starting, so a clash gives a clear message.
try {
    $probe = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $Port)
    $probe.Start()
    $probe.Stop()
}
catch {
    throw "Port $Port is already in use by another program. Run again with another port, for example: .\scripts\dev-desktop.ps1 -Port $($Port + 7)"
}

Write-Host "Screens served on http://127.0.0.1:$Port (developer mode only)"
$vite = Start-Process -FilePath 'npx' -ArgumentList 'vite', '--host', '127.0.0.1', '--port', "$Port", '--strictPort' -PassThru -NoNewWindow
try {
    $env:FRONTEND_DEVSERVER_URL = "http://127.0.0.1:$Port"
    $env:PAE_DATA_DIR = (Get-Location).Path   # use this folder's .env and run-log.json
    go run .
}
finally {
    if ($vite -and -not $vite.HasExited) { taskkill /PID $vite.Id /T /F | Out-Null }
}
