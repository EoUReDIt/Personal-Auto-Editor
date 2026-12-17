# Runs the desktop app with live-reloading screens: Vite serves the screens on
# localhost:5173 and the Go app shows them, answering /api itself.
# Stop with Ctrl+C. Needs Go 1.26+, Node.js and the npm packages (npm install).
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)

$vite = Start-Process -FilePath 'npx' -ArgumentList 'vite', '--host', '127.0.0.1', '--port', '5173', '--strictPort' -PassThru -NoNewWindow
try {
    $env:FRONTEND_DEVSERVER_URL = 'http://127.0.0.1:5173'
    $env:PAE_DATA_DIR = (Get-Location).Path   # use this folder's .env and run-log.json
    go run .
}
finally {
    if ($vite -and -not $vite.HasExited) { taskkill /PID $vite.Id /T /F | Out-Null }
}
