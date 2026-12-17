#Requires -Version 7.0
# Called by Test-Launcher-Logging.bat. Builds and starts nothing: it adds
# PowerShell's side to the self-test log, checks that the project files are
# there, checks every script for syntax errors without running it, and lists
# the tools a build needs. It never reads .env or any API key.
param(
    [Parameter(Mandatory)][string]$LogPath
)
$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
$problems = 0

function Log([string]$text) {
    Write-Host $text
    Add-Content -LiteralPath $LogPath -Value $text -Encoding UTF8
}

Log ''
Log 'Step 2 of 2: PowerShell 7 wrote this line, so logging works from PowerShell too.'
Log "PowerShell $($PSVersionTable.PSVersion) ($($PSVersionTable.PSEdition)) at $((Get-Process -Id $PID).Path)"
Log 'Execution policy:'
Get-ExecutionPolicy -List | ForEach-Object { Log ("  {0}: {1}" -f $_.Scope, $_.ExecutionPolicy) }

Log ''
Log '---- Project files ----'
foreach ($f in 'go.mod', 'main.go', 'package.json', 'scripts\run-desktop.ps1', 'scripts\build-desktop.ps1', 'internal\webassets\dist\.keep') {
    if (Test-Path -LiteralPath (Join-Path $root $f)) { Log "  ok       $f" } else { Log "  MISSING  $f"; $problems++ }
}

Log ''
Log '---- Script syntax check (the scripts are read, not run) ----'
$scripts = @(Get-ChildItem -LiteralPath (Join-Path $root 'scripts') -Filter '*.ps1') +
           @(Get-ChildItem -LiteralPath $root -Filter '*.ps1')
foreach ($s in $scripts) {
    $tokens = $null; $errors = $null
    [System.Management.Automation.Language.Parser]::ParseFile($s.FullName, [ref]$tokens, [ref]$errors) | Out-Null
    if ($errors.Count -gt 0) {
        $problems++
        foreach ($e in $errors) { Log ("  ERROR    {0} line {1}: {2}" -f $s.Name, $e.Extent.StartLineNumber, $e.Message) }
    } else {
        Log "  ok       $($s.Name)"
    }
}

Log ''
Log '---- Tools a build needs ----'
foreach ($tool in 'go', 'node', 'npm', 'git') {
    $cmd = Get-Command $tool -ErrorAction SilentlyContinue
    if ($cmd) { Log "  ok       $tool -> $($cmd.Source)" } else { Log "  MISSING  $tool"; $problems++ }
}
if (Get-Command go -ErrorAction SilentlyContinue) { Log ('  ' + (go version)) }
if (Get-Command node -ErrorAction SilentlyContinue) { Log ('  node ' + (node --version)) }

Log ''
Log '---- Git ----'
if (Get-Command git -ErrorAction SilentlyContinue) {
    Push-Location $root
    Log ('  branch: ' + (git rev-parse --abbrev-ref HEAD 2>&1))
    Log ('  commit: ' + (git log -1 --oneline 2>&1))
    Pop-Location
}

Log ''
Log '---- Can the build folder be written ----'
try {
    $build = Join-Path $root 'build'
    New-Item -ItemType Directory -Force $build | Out-Null
    $probe = Join-Path $build 'selftest-write-check.txt'
    Set-Content -LiteralPath $probe -Value 'ok' -ErrorAction Stop
    Remove-Item -LiteralPath $probe -ErrorAction Stop
    Log '  ok       build folder can be written'
} catch {
    Log "  ERROR    build folder can't be written: $($_.Exception.Message)"
    $problems++
}

Log ''
if ($problems -gt 0) { Log "Problems found: $problems"; exit 1 }
Log 'No problems found.'
exit 0
