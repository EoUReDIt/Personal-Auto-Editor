#Requires -Version 7.0
# Builds (unless -SkipBuild) and starts the Personal Auto Editor desktop app,
# writing everything to a time-stamped log in the logs folder, so a failure can
# be read afterwards. Run-PersonalAutoEditor-Desktop.bat calls this.
#
# The log holds: Windows and tool versions, the git branch and commit, the
# graphics card, every build step's output and exit code, the app's exit code
# and the end of the app's own log (build\pae-app.log). It never copies .env
# or any API key.
param(
    [switch]$SkipBuild,
    # The launcher passes the log it already started, so both write to one file.
    [string]$LogPath
)
$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
Set-Location $root

if ($LogPath) {
    $log = $LogPath
} else {
    New-Item -ItemType Directory -Force (Join-Path $root 'logs') | Out-Null
    $stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
    $log = Join-Path $root "logs\run-desktop-$stamp.log"
}
$failed = $false

function Write-Log([string]$text) {
    Write-Host $text
    Add-Content -LiteralPath $log -Value $text -Encoding UTF8
}

# Any error that nothing else caught still goes into the log before the script stops.
trap {
    Write-Log ''
    Write-Log "UNEXPECTED ERROR: $($_.Exception.Message)"
    Write-Log "At: $($_.InvocationInfo.PositionMessage)"
    Write-Log "Log saved to: $log"
    exit 1
}

# Runs one step, logging its output and exit code. Returns the exit code.
function Invoke-Step([string]$name, [scriptblock]$step) {
    Write-Log ''
    Write-Log "---- $name ----"
    $global:LASTEXITCODE = 0
    try {
        & $step 2>&1 | ForEach-Object { Write-Log ("$_") }
        $code = $LASTEXITCODE
        if ($null -eq $code) { $code = 0 }
    }
    catch {
        Write-Log "ERROR: $($_.Exception.Message)"
        $code = 1
    }
    Write-Log "---- ${name}: exit code $code ----"
    return $code
}

Write-Log "Personal Auto Editor desktop run log"
Write-Log "Started: $(Get-Date -Format 'yyyy-MM-dd HH:mm:ss zzz')"
Write-Log "Folder: $root"
Write-Log "Log file: $log"

Invoke-Step 'Windows' {
    $os = Get-CimInstance Win32_OperatingSystem
    "$($os.Caption) $($os.Version) build $($os.BuildNumber), $($os.OSArchitecture)"
    "PowerShell $($PSVersionTable.PSVersion)"
} | Out-Null

Invoke-Step 'Graphics card' {
    Get-CimInstance Win32_VideoController | ForEach-Object { "$($_.Name), driver $($_.DriverVersion)" }
} | Out-Null

Invoke-Step 'WebView2 (needed for the app window)' {
    $keys = @(
        'HKLM:\SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKLM:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}',
        'HKCU:\SOFTWARE\Microsoft\EdgeUpdate\Clients\{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}'
    )
    $found = $false
    foreach ($k in $keys) {
        $pv = (Get-ItemProperty -Path $k -Name pv -ErrorAction SilentlyContinue).pv
        if ($pv -and $pv -ne '0.0.0.0') { "WebView2 Runtime $pv ($k)"; $found = $true }
    }
    if (-not $found) { 'WebView2 Runtime NOT found in the registry.' }
} | Out-Null

Invoke-Step 'Tools on PATH' {
    foreach ($tool in 'go', 'node', 'npm', 'git') {
        $cmd = Get-Command $tool -ErrorAction SilentlyContinue
        if ($cmd) { "$tool -> $($cmd.Source)" } else { "$tool -> NOT FOUND" }
    }
    if (Get-Command go -ErrorAction SilentlyContinue) { go version }
    if (Get-Command node -ErrorAction SilentlyContinue) { 'node ' + (node --version) }
    if (Get-Command npm -ErrorAction SilentlyContinue) { 'npm ' + (npm --version) }
} | Out-Null

Invoke-Step 'Git branch and commit' {
    if (Get-Command git -ErrorAction SilentlyContinue) {
        'branch: ' + (git rev-parse --abbrev-ref HEAD)
        'commit: ' + (git log -1 --format='%h %s')
        git status --short
    } else { 'git not found' }
} | Out-Null

Invoke-Step 'Settings file' {
    if (Test-Path '.env') { '.env found in the project folder (contents not logged)' } else { 'no .env in the project folder' }
    if (Test-Path 'build\.env') { '.env found next to the app (contents not logged)' } else { 'no .env next to the app' }
} | Out-Null

if (-not $SkipBuild) {
    $code = Invoke-Step 'Build (scripts\build-desktop.ps1)' {
        & (Get-Process -Id $PID).Path -NoProfile -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\build-desktop.ps1')
    }
    if ($code -ne 0) { $failed = $true; Write-Log 'BUILD FAILED. The app was not started.' }
}

$exe = Join-Path $root 'build\PersonalAutoEditor.exe'
$appLog = Join-Path $root 'build\pae-app.log'
if (-not $failed) {
    if (-not (Test-Path $exe)) {
        Write-Log "App not found: $exe"
        $failed = $true
    } else {
        $before = 0
        if (Test-Path $appLog) { $before = (Get-Content $appLog -ErrorAction SilentlyContinue | Measure-Object -Line).Lines }
        $code = Invoke-Step 'Run the app (close its window to finish)' {
            $p = Start-Process -FilePath $exe -WorkingDirectory (Split-Path $exe) -PassThru
            $null = $p.Handle   # keeps the exit code readable after the app closes
            $p.WaitForExit()
            "app exit code: $($p.ExitCode)"
            $global:LASTEXITCODE = $p.ExitCode
        }
        if ($code -ne 0) { $failed = $true }

        Write-Log ''
        Write-Log '---- App log for this run (build\pae-app.log) ----'
        if (Test-Path $appLog) {
            Get-Content $appLog | Select-Object -Skip $before | ForEach-Object { Write-Log $_ }
        } else {
            Write-Log 'No app log was written, so the app stopped before it could start logging.'
        }
    }
}

Write-Log ''
if ($failed) { Write-Log 'RESULT: something failed (see above).' } else { Write-Log 'RESULT: finished without errors.' }
Write-Log "Log saved to: $log"
if ($failed) { exit 1 }
