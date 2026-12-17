#Requires -Version 7.0
# Builds the Personal Auto Editor desktop app (Go + WebView2) into build\PersonalAutoEditor.exe.
# Needs Go 1.26 or newer and Node.js. The first run installs the project's npm
# packages into node_modules (in this folder only, not system-wide).
$ErrorActionPreference = 'Stop'
Set-Location (Split-Path $PSScriptRoot -Parent)

foreach ($tool in 'go', 'npm') {
    if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) {
        throw "$tool isn't installed or isn't on PATH. See 'Desktop app' in README.md."
    }
}

if (-not (Test-Path node_modules)) {
    Write-Host 'Installing the npm packages listed in package.json (first run only)...'
    npm install
    if ($LASTEXITCODE -ne 0) {
        # Some package versions disagree about what they need from each other.
        # This retry is what the browser installer already did in that case.
        Write-Host 'npm install failed. Trying again with --legacy-peer-deps...'
        npm install --legacy-peer-deps
        if ($LASTEXITCODE -ne 0) { throw 'npm install failed, also with --legacy-peer-deps.' }
    }
}

Write-Host 'Building the screens with Vite...'
npm run build
if ($LASTEXITCODE -ne 0) { throw 'Vite build failed.' }

$dest = 'internal\webassets\dist'
Get-ChildItem $dest -Force | Where-Object Name -ne '.keep' | Remove-Item -Recurse -Force
Copy-Item 'dist\*' $dest -Recurse

Write-Host 'Building the desktop app with Go...'
New-Item -ItemType Directory -Force build | Out-Null
$version = 'local'
if (Get-Command git -ErrorAction SilentlyContinue) {
    $commit = git rev-parse --short HEAD 2>$null
    if ($LASTEXITCODE -eq 0 -and $commit) { $version = $commit.Trim() }
}
go build -tags production -trimpath -ldflags "-H windowsgui -s -w -X main.version=$version" -o build\PersonalAutoEditor.exe .
if ($LASTEXITCODE -ne 0) { throw 'Go build failed.' }

# The app reads .env from the folder it runs in.
if ((Test-Path .env) -and -not (Test-Path build\.env)) {
    Copy-Item .env build\.env
    Write-Host 'Copied .env next to the app.'
}
Write-Host 'Done: build\PersonalAutoEditor.exe'
