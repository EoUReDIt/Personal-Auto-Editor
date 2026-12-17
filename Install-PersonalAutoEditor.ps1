<#
.SYNOPSIS
    Personal Auto Editor - Windows Local Runner, Installer, Uninstaller, and Usage Guide.

.DESCRIPTION
    Self-elevating Windows PowerShell utility for Personal Auto Editor (no GitHub Actions required).
    Lets you:
      [1] Start the local web server directly from the current project folder
      [2] Install or update the app into C:\Program Files\Personal Auto Editor (with shortcuts & Windows Uninstall entry)
      [3] Launch the installed app from Program Files
      [4] Check what is already installed (Node.js 18+, npm, winget, FFmpeg, GPUs, node_modules packages, dist build)
      [5] Uninstall cleanly from Program Files
      [6] View paginated Help & Usage Instructions pulled from README.md

.PARAMETER Action
    Optional non-interactive action: Menu (default), RunLocal, Install, Launch, Check, Uninstall, Help.

.PARAMETER InstallDir
    Target installation directory. Defaults to "C:\Program Files\Personal Auto Editor".

.PARAMETER BinaryPath
    Optional explicit path to a pre-built standalone .exe if you ever compile one separately.
#>

[CmdletBinding()]
param(
    [ValidateSet("Menu", "RunLocal", "Install", "Launch", "Check", "Uninstall", "Help")]
    [string]$Action = "Menu",

    [string]$InstallDir = "$env:ProgramFiles\Personal Auto Editor",

    [string]$BinaryPath = ""
)

$ErrorActionPreference = "Stop"

# --- Application Constants ---
$AppName      = "Personal Auto Editor"
$AppVersion   = "1.0.0"
$AppPublisher = "Personal Auto Editor"
$RegKeyPath   = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PersonalAutoEditor"
$StartMenuDir = Join-Path $env:ProgramData "Microsoft\Windows\Start Menu\Programs\$AppName"
$DesktopDir   = [Environment]::GetFolderPath("CommonDesktopDirectory")
$ScriptRoot   = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }
# The PowerShell that is running this script (pwsh.exe when started from Setup-PersonalAutoEditor.bat),
# reused for the elevated window, the uninstall entry and the Setup shortcut.
$PwshExe      = (Get-Process -Id $PID).Path

# --- Self-Elevation to Administrator ---
function Test-IsAdmin {
    $identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-IsAdmin)) {
    Write-Host ""
    Write-Host "Administrator privileges are requested so Install/Uninstall options work seamlessly." -ForegroundColor Yellow
    Write-Host "Launching elevated PowerShell via Windows UAC..." -ForegroundColor Cyan

    $argList = @(
        "-NoProfile",
        "-ExecutionPolicy", "Bypass",
        "-File", "`"$PSCommandPath`"",
        "-Action", $Action,
        "-InstallDir", "`"$InstallDir`""
    )
    if ($BinaryPath) {
        $argList += @("-BinaryPath", "`"$BinaryPath`"")
    }

    try {
        Start-Process -FilePath $PwshExe -ArgumentList $argList -Verb RunAs
    } catch {
        Write-Host "Elevation cancelled or failed: $($_.Exception.Message)" -ForegroundColor Red
        Read-Host "Press Enter to exit"
    }
    exit
}

# --- Core Helpers ---
function Refresh-SessionPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath    = [Environment]::GetEnvironmentVariable("Path", "User")
    $env:Path    = "$machinePath;$userPath"
}

function Get-ConfiguredPort {
    param([string]$Folder)
    $envFile = Join-Path $Folder ".env"
    if (Test-Path $envFile) {
        foreach ($line in (Get-Content -Path $envFile -Encoding UTF8 -ErrorAction SilentlyContinue)) {
            if ($line -match '^\s*PORT\s*=\s*(\d+)\s*$') {
                return [int]$Matches[1]
            }
        }
    }
    return 3000
}

function Write-RunLogEntry {
    param(
        [string]$Category,
        [string]$Level = "info",
        [string]$Summary,
        [hashtable]$Details = @{},
        [string]$TargetDir = $ScriptRoot
    )
    try {
        if (-not (Test-Path $TargetDir)) { return }
        $logFile = Join-Path $TargetDir "run-log.json"
        $now = (Get-Date).ToUniversalTime().ToString("yyyy-MM-ddTHH:mm:ss.fffZ")

        $doc = $null
        if (Test-Path $logFile) {
            try {
                $doc = Get-Content -Path $logFile -Raw -Encoding UTF8 | ConvertFrom-Json
            } catch {
                $doc = $null
            }
        }

        if (-not $doc) {
            $doc = [PSCustomObject]@{
                app            = $AppName
                schema_version = "1.0"
                log_file       = $logFile
                created_at     = $now
                updated_at     = $now
                environment    = [PSCustomObject]@{
                    platform     = "win32"
                    arch         = $env:PROCESSOR_ARCHITECTURE
                    node_version = "powershell-$($PSVersionTable.PSVersion)"
                    cwd          = $TargetDir
                }
                summary        = [PSCustomObject]@{
                    total_events     = 0
                    completed_runs   = 0
                    blocked_runs     = 0
                    error_count      = 0
                    last_mode        = $null
                    last_provider    = $null
                    total_tokens_in  = 0
                    total_tokens_out = 0
                }
                entries        = @()
            }
        }

        $entry = [PSCustomObject]@{
            id        = "log_$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
            timestamp = $now
            source    = "installer"
            category  = $Category
            level     = $Level
            summary   = $Summary
            details   = $Details
        }

        $existingEntries = @()
        if ($doc.entries) { $existingEntries = @($doc.entries) }
        $existingEntries += $entry
        if ($existingEntries.Count -gt 500) {
            $existingEntries = $existingEntries[($existingEntries.Count - 500)..($existingEntries.Count - 1)]
        }

        $doc.updated_at = $now
        $doc.log_file = $logFile
        $doc.summary.total_events = [int]$doc.summary.total_events + 1
        if ($Level -eq "error") {
            $doc.summary.error_count = [int]$doc.summary.error_count + 1
        }
        $doc.entries = $existingEntries

        $json = $doc | ConvertTo-Json -Depth 8
        Set-Content -Path $logFile -Value $json -Encoding UTF8
    } catch {
        # Never block user workflow on log write errors
    }
}

function Get-NodeToolchainStatus {
    $minNodeMajor = 18
    $nodeCmd   = Get-Command node -ErrorAction SilentlyContinue
    $npmCmd    = Get-Command npm -ErrorAction SilentlyContinue
    $wingetCmd = Get-Command winget -ErrorAction SilentlyContinue

    $nodeVerRaw = ""
    $nodeMajor  = 0
    if ($nodeCmd) {
        $nodeVerRaw = ((& node -v) 2>$null | Out-String).Trim()
        if ($nodeVerRaw -match '^v?(\d+)') {
            $nodeMajor = [int]$Matches[1]
        }
    }

    $npmVerRaw = ""
    if ($npmCmd) {
        $npmVerRaw = ((& npm -v) 2>$null | Out-String).Trim()
    }

    return [PSCustomObject]@{
        NodeFound    = [bool]$nodeCmd
        NodeSource   = if ($nodeCmd) { $nodeCmd.Source } else { "" }
        NodeVersion  = $nodeVerRaw
        NodeMajor    = $nodeMajor
        NodeMeetsMin = ($nodeMajor -ge $minNodeMajor)
        MinNodeMajor = $minNodeMajor
        NpmFound     = [bool]$npmCmd
        NpmVersion   = $npmVerRaw
        WingetFound  = [bool]$wingetCmd
    }
}

function Install-NodeViaWinget {
    Write-Host ""
    Write-Host "  Installing Node.js LTS via Windows Package Manager (winget)..." -ForegroundColor Cyan
    & winget install --id OpenJS.NodeJS.LTS -e --accept-source-agreements --accept-package-agreements
    if ($LASTEXITCODE -ne 0) {
        Write-Host "  winget install exited with code $LASTEXITCODE." -ForegroundColor Red
        return $false
    }
    Refresh-SessionPath
    $check = Get-NodeToolchainStatus
    if ($check.NodeFound -and $check.NodeMeetsMin -and $check.NpmFound) {
        Write-Host "  [OK] Node.js $($check.NodeVersion) and npm v$($check.NpmVersion) are now ready." -ForegroundColor Green
        return $true
    }
    Write-Host "  Node.js was installed, but PATH may require opening a fresh PowerShell window." -ForegroundColor Yellow
    return $false
}

function Ensure-NodeToolchain {
    $toolchain = Get-NodeToolchainStatus
    if ($toolchain.NodeFound -and $toolchain.NodeMeetsMin -and $toolchain.NpmFound) {
        return $true
    }

    Write-Host ""
    if (-not $toolchain.NodeFound) {
        Write-Host "  Node.js v$($toolchain.MinNodeMajor)+ and npm are required to run or build locally." -ForegroundColor Red
    } else {
        Write-Host "  Detected Node.js $($toolchain.NodeVersion), but v$($toolchain.MinNodeMajor)+ is required." -ForegroundColor Red
    }

    if ($toolchain.WingetFound) {
        $autoNode = Read-Host "  Install Node.js LTS automatically using winget now? [Y/n]"
        if (-not ($autoNode -match '^[Nn]')) {
            return (Install-NodeViaWinget)
        }
    }

    Write-Host "  Please install Node.js LTS from https://nodejs.org and re-run this script." -ForegroundColor Yellow
    return $false
}

function Test-LocalNpmPackages {
    param([string]$ProjectDir)

    $pkgJsonPath = Join-Path $ProjectDir "package.json"
    $serverTs    = Join-Path $ProjectDir "server.ts"
    $nodeModsDir = Join-Path $ProjectDir "node_modules"
    $distIndex   = Join-Path $ProjectDir "dist\index.html"

    $result = [PSCustomObject]@{
        ProjectDir        = $ProjectDir
        HasPackageJson    = (Test-Path $pkgJsonPath)
        HasServerTs       = (Test-Path $serverTs)
        HasNodeModules    = (Test-Path $nodeModsDir)
        HasDistBuild      = (Test-Path $distIndex)
        TotalRequired     = 0
        InstalledPackages = @()
        MissingPackages   = @()
        MissingBinaries   = @()
        AllPresent        = $false
    }

    if (-not $result.HasPackageJson) {
        return $result
    }

    try {
        $pkg = Get-Content -Path $pkgJsonPath -Raw -Encoding UTF8 | ConvertFrom-Json
    } catch {
        return $result
    }

    $required = New-Object System.Collections.Generic.List[string]
    if ($pkg.dependencies) {
        foreach ($prop in $pkg.dependencies.PSObject.Properties) {
            if (-not $required.Contains($prop.Name)) { $required.Add($prop.Name) }
        }
    }
    if ($pkg.devDependencies) {
        foreach ($prop in $pkg.devDependencies.PSObject.Properties) {
            if (-not $required.Contains($prop.Name)) { $required.Add($prop.Name) }
        }
    }

    $installed = @()
    $missing   = @()

    foreach ($pkgName in $required) {
        $segments = $pkgName -split '/'
        $pkgPath  = $nodeModsDir
        foreach ($seg in $segments) {
            $pkgPath = Join-Path $pkgPath $seg
        }
        $pkgManifest = Join-Path $pkgPath "package.json"
        if (Test-Path $pkgManifest) {
            $installed += $pkgName
        } else {
            $missing += $pkgName
        }
    }

    $missingBins = @()
    foreach ($binName in @("vite.cmd", "tsx.cmd")) {
        $binPath = Join-Path $nodeModsDir ".bin\$binName"
        if (-not (Test-Path $binPath)) {
            $missingBins += $binName
        }
    }

    $result.TotalRequired     = $required.Count
    $result.InstalledPackages = $installed
    $result.MissingPackages   = $missing
    $result.MissingBinaries   = $missingBins
    $result.AllPresent        = ($result.HasNodeModules -and $required.Count -gt 0 -and $missing.Count -eq 0 -and $missingBins.Count -eq 0)
    return $result
}

function Copy-DirectoryMirror {
    param(
        [string]$SourceDir,
        [string]$DestDir
    )
    if (-not (Test-Path $DestDir)) {
        New-Item -ItemType Directory -Path $DestDir -Force | Out-Null
    }
    # /MIR ensures clean sync with zero nested src\src duplication on updates.
    # Robocopy exit codes 0..7 represent successful operations.
    & robocopy $SourceDir $DestDir /MIR /MT:8 /NFL /NDL /NJH /NJS /NP /R:2 /W:1 | Out-Null
    return ($LASTEXITCODE -le 7)
}

function New-AppShortcut {
    param(
        [string]$ShortcutPath,
        [string]$TargetPath,
        [string]$Arguments = "",
        [string]$WorkingDirectory,
        [string]$Description
    )
    $parent = Split-Path -Parent $ShortcutPath
    if (-not (Test-Path $parent)) {
        New-Item -ItemType Directory -Path $parent -Force | Out-Null
    }
    $shell = New-Object -ComObject WScript.Shell
    $shortcut = $shell.CreateShortcut($ShortcutPath)
    $shortcut.TargetPath = $TargetPath
    if ($Arguments) { $shortcut.Arguments = $Arguments }
    $shortcut.WorkingDirectory = $WorkingDirectory
    $shortcut.Description = $Description
    $shortcut.Save()
}

function New-LocalLauncherCmd {
    param(
        [string]$TargetFolder,
        [string]$DefaultNodeEnv = "production"
    )
    $launcherPath = Join-Path $TargetFolder "Launch-PersonalAutoEditor.cmd"
    $launcherContent = @"
@echo off
setlocal EnableDelayedExpansion
cd /d "$TargetFolder"
set PORT=3000
if exist ".env" (
  for /f "usebackq tokens=1,2 delims==" %%A in (".env") do (
    if /i "%%A"=="PORT" set PORT=%%B
  )
)
title Personal Auto Editor (http://localhost:!PORT!)
echo Starting Personal Auto Editor on http://localhost:!PORT! ...
echo Run log file: "$TargetFolder\run-log.json"
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:!PORT!"
set NODE_ENV=$DefaultNodeEnv
if exist ".\node_modules\.bin\tsx.cmd" (
  call ".\node_modules\.bin\tsx.cmd" server.ts
) else (
  call npx tsx server.ts
)
echo.
echo Server stopped.
pause
"@
    Set-Content -Path $launcherPath -Value $launcherContent -Encoding ASCII
    return $launcherPath
}

function Stop-RunningAppServers {
    param([string]$TargetFolder)
    Get-Process -Name "PersonalAutoEditor" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    try {
        $nodeProcs = Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue
        foreach ($proc in $nodeProcs) {
            if ($proc.CommandLine -and ($proc.CommandLine -like "*$TargetFolder*" -or $proc.CommandLine -like "*server.ts*")) {
                Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
            }
        }
    } catch {
        # Best-effort process cleanup
    }
}

# --- UI Helpers ---
function Write-Banner {
    Clear-Host
    $installedLauncher = Test-Path (Join-Path $InstallDir "Launch-PersonalAutoEditor.cmd")
    $installedExe      = Test-Path (Join-Path $InstallDir "PersonalAutoEditor.exe")
    $isInstalled       = $installedLauncher -or $installedExe
    $statusText        = if ($isInstalled) { "Installed ($InstallDir)" } else { "Not Installed to Program Files (Ready to run from folder)" }
    $statusColor       = if ($isInstalled) { "Green" } else { "DarkYellow" }

    $folderAudit = Test-LocalNpmPackages -ProjectDir $ScriptRoot
    $pkgSummary  = if (-not $folderAudit.HasPackageJson) {
        "No package.json in current folder"
    } elseif ($folderAudit.AllPresent) {
        "$($folderAudit.InstalledPackages.Count)/$($folderAudit.TotalRequired) packages ready locally"
    } else {
        "$($folderAudit.InstalledPackages.Count)/$($folderAudit.TotalRequired) packages present ($($folderAudit.MissingPackages.Count) missing)"
    }

    Write-Host "======================================================================" -ForegroundColor DarkCyan
    Write-Host "  $AppName  |  Local Server & Windows Setup (v$AppVersion)" -ForegroundColor White
    Write-Host "======================================================================" -ForegroundColor DarkCyan
    Write-Host -NoNewline "  Install  : " -ForegroundColor Gray
    Write-Host $statusText -ForegroundColor $statusColor
    Write-Host -NoNewline "  Folder   : " -ForegroundColor Gray
    Write-Host $ScriptRoot -ForegroundColor DarkGray
    Write-Host -NoNewline "  Packages : " -ForegroundColor Gray
    Write-Host $pkgSummary -ForegroundColor $(if ($folderAudit.AllPresent) { "Green" } else { "Yellow" })
    Write-Host -NoNewline "  Rights   : " -ForegroundColor Gray
    Write-Host "Administrator" -ForegroundColor Green
    Write-Host "----------------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host ""
}

function Pause-Menu {
    Write-Host ""
    Read-Host "Press Enter to return to the menu" | Out-Null
}

function Invoke-SafeNpmInstall {
    param(
        [Parameter(Mandatory = $true)][string]$ProjectDir
    )
    Push-Location $ProjectDir
    try {
        & npm install --prefer-offline --no-audit --no-fund | Out-Host
        $firstExit = $LASTEXITCODE
        if ($firstExit -eq 0) {
            return "npm_install_verified"
        }

        Write-Host ""
        Write-Host "        Standard npm install exited with code $firstExit (likely a peer dependency conflict such as ERESOLVE)." -ForegroundColor Yellow
        Write-Host "        Retrying automatically with --legacy-peer-deps --prefer-offline..." -ForegroundColor Cyan

        Write-RunLogEntry -Category "installer_npm_retry" -Summary "Retrying npm install with --legacy-peer-deps after exit code $firstExit." -Details @{
            project_dir = $ProjectDir
            first_exit  = $firstExit
        } -TargetDir $ProjectDir -Level "warn"

        & npm install --prefer-offline --legacy-peer-deps --no-audit --no-fund | Out-Host
        $retryExit = $LASTEXITCODE
        if ($retryExit -ne 0) {
            throw "npm install failed even with --legacy-peer-deps (exit code $retryExit)."
        }
        return "npm_install_legacy_peer_deps"
    } finally {
        Pop-Location
    }
}

# --- Action 1: Start Server Locally Directly from Current Folder ---
function Start-LocalServerFromFolder {
    Write-Banner
    Write-Host "  Start $AppName Locally from Current Folder" -ForegroundColor Cyan
    Write-Host "  Folder: $ScriptRoot" -ForegroundColor Gray
    Write-Host ""

    $audit = Test-LocalNpmPackages -ProjectDir $ScriptRoot
    if (-not $audit.HasPackageJson -or -not $audit.HasServerTs) {
        Write-Host "  Could not find package.json and server.ts in $ScriptRoot." -ForegroundColor Red
        Write-Host "  Place this PowerShell file in the Personal Auto Editor project folder and try again." -ForegroundColor Yellow
        return
    }

    if (-not (Ensure-NodeToolchain)) {
        return
    }

    # Check existing packages in current folder before running npm install
    Write-Host "  [1/3] Checking existing packages in $ScriptRoot..." -ForegroundColor Cyan
    if ($audit.AllPresent) {
        Write-Host "        All $($audit.TotalRequired)/$($audit.TotalRequired) required packages are already installed (skipping npm install)." -ForegroundColor Green
    } else {
        Write-Host "        Found $($audit.InstalledPackages.Count)/$($audit.TotalRequired) packages ($($audit.MissingPackages.Count) missing)." -ForegroundColor Yellow
        if ($audit.MissingPackages.Count -gt 0) {
            $preview = ($audit.MissingPackages | Select-Object -First 8) -join ", "
            Write-Host "        Missing: $preview" -ForegroundColor DarkGray
        }
        Write-Host "        Installing missing packages locally (npm install --prefer-offline)..." -ForegroundColor Cyan
        $null = Invoke-SafeNpmInstall -ProjectDir $ScriptRoot
        $audit = Test-LocalNpmPackages -ProjectDir $ScriptRoot
        if (-not $audit.AllPresent) {
            Write-Host "        Package verification failed. Still missing: $($audit.MissingPackages -join ', ')" -ForegroundColor Red
            return
        }
        Write-Host "        Verified $($audit.TotalRequired)/$($audit.TotalRequired) packages ready." -ForegroundColor Green
    }

    # Create .env in current folder if missing
    $envFile = Join-Path $ScriptRoot ".env"
    if (-not (Test-Path $envFile)) {
        Write-Host ""
        $fullModeChoice = Read-Host "  Start with 50 GB local Full Mode unlocked by default? [Y/n] (Default: Y)"
        $defaultTestMode = if ($fullModeChoice -match '^[Nn]') { "true" } else { "false" }
        @(
            "PORT=3000"
            "DEFAULT_TEST_MODE=$defaultTestMode"
            "CUTBENCH_LOCK_FULL_MODE=false"
            "# Optional: set GEMINI_API_KEY here if you plan to use Server Gemini mode"
            "GEMINI_API_KEY="
        ) | Set-Content -Path $envFile -Encoding UTF8
    }

    Write-Host ""
    $runModeChoice = Read-Host "  Run in [D]ev mode (instant Vite middleware) or [P]roduction build (dist\)? (Default: D)"
    $useProd = ($runModeChoice -match '^[Pp]')
    $nodeEnv = if ($useProd) { "production" } else { "development" }

    if ($useProd) {
        if ($audit.HasDistBuild) {
            $rebuild = Read-Host "  Existing dist\ build found. Rebuild with npm run build? [y/N] (Default: N)"
            if ($rebuild -match '^[Yy]') {
                Push-Location $ScriptRoot
                try {
                    Write-Host "  [2/3] Building production frontend bundle..." -ForegroundColor Cyan
                    & npm run build
                    if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE." }
                } finally {
                    Pop-Location
                }
            } else {
                Write-Host "  [2/3] Reusing existing dist\ build." -ForegroundColor Green
            }
        } else {
            Push-Location $ScriptRoot
            try {
                Write-Host "  [2/3] Building production frontend bundle..." -ForegroundColor Cyan
                & npm run build
                if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE." }
            } finally {
                Pop-Location
            }
        }
    } else {
        Write-Host "  [2/3] Dev mode selected (no pre-build required)." -ForegroundColor Green
    }

    $port = Get-ConfiguredPort -Folder $ScriptRoot
    $launcherPath = New-LocalLauncherCmd -TargetFolder $ScriptRoot -DefaultNodeEnv $nodeEnv

    Write-RunLogEntry -Category "installer_run_local" -Summary "Started local server directly from $ScriptRoot ($nodeEnv mode, port $port)." -Details @{
        folder        = $ScriptRoot
        node_env      = $nodeEnv
        port          = $port
        packages_ok   = $audit.AllPresent
        has_dist      = (Test-Path (Join-Path $ScriptRoot "dist\index.html"))
    } -TargetDir $ScriptRoot

    Write-Host "  [3/3] Launching local server on http://localhost:$port ..." -ForegroundColor Green
    Write-Host "        Run log : $(Join-Path $ScriptRoot 'run-log.json')" -ForegroundColor Gray
    Start-Process -FilePath $launcherPath -WorkingDirectory $ScriptRoot
}

# --- Action 2: Install / Update to Program Files ---
function Register-WindowsUninstallEntry {
    param(
        [string]$DisplayIcon,
        [string]$InstalledPath
    )
    if (-not (Test-Path $RegKeyPath)) {
        New-Item -Path $RegKeyPath -Force | Out-Null
    }
    $uninstallCmd = "`"$PwshExe`" -NoProfile -ExecutionPolicy Bypass -File `"$InstalledPath\Install-PersonalAutoEditor.ps1`" -Action Uninstall -InstallDir `"$InstalledPath`""

    Set-ItemProperty -Path $RegKeyPath -Name "DisplayName" -Value $AppName
    Set-ItemProperty -Path $RegKeyPath -Name "DisplayVersion" -Value $AppVersion
    Set-ItemProperty -Path $RegKeyPath -Name "Publisher" -Value $AppPublisher
    Set-ItemProperty -Path $RegKeyPath -Name "InstallLocation" -Value $InstalledPath
    Set-ItemProperty -Path $RegKeyPath -Name "UninstallString" -Value $uninstallCmd
    Set-ItemProperty -Path $RegKeyPath -Name "NoModify" -Value 1 -Type DWord
    Set-ItemProperty -Path $RegKeyPath -Name "NoRepair" -Value 1 -Type DWord
    if ($DisplayIcon) {
        Set-ItemProperty -Path $RegKeyPath -Name "DisplayIcon" -Value $DisplayIcon
    }
}

function Install-Application {
    Write-Banner
    Write-Host "  Installing / Updating $AppName to:" -ForegroundColor Cyan
    Write-Host "  $InstallDir" -ForegroundColor White
    Write-Host ""

    $hasSourceProject = (Test-Path (Join-Path $ScriptRoot "package.json")) -and (Test-Path (Join-Path $ScriptRoot "server.ts"))
    $explicitBinary   = ($BinaryPath -and (Test-Path $BinaryPath))

    if (-not $hasSourceProject -and -not $explicitBinary) {
        Write-Host "  Could not find package.json and server.ts in $ScriptRoot." -ForegroundColor Red
        Write-Host "  Place Install-PersonalAutoEditor.ps1 inside the project root folder and re-run." -ForegroundColor Yellow
        return
    }

    $installMode = if ($explicitBinary) { "binary" } else { "source" }

    if ($installMode -eq "source") {
        if (-not (Ensure-NodeToolchain)) {
            return
        }
    }

    # Stop any running server from InstallDir before updating files
    Stop-RunningAppServers -TargetFolder $InstallDir

    if (-not (Test-Path $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }

    # Package installer script, launcher bat, and README.md into InstallDir
    if ($PSCommandPath -ne (Join-Path $InstallDir "Install-PersonalAutoEditor.ps1")) {
        Copy-Item -Path $PSCommandPath -Destination (Join-Path $InstallDir "Install-PersonalAutoEditor.ps1") -Force
    }
    $readmeSrc = Join-Path $ScriptRoot "README.md"
    if ((Test-Path $readmeSrc) -and ($readmeSrc -ne (Join-Path $InstallDir "README.md"))) {
        Copy-Item -Path $readmeSrc -Destination (Join-Path $InstallDir "README.md") -Force
    }
    $batSrc = Join-Path $ScriptRoot "Setup-PersonalAutoEditor.bat"
    if ((Test-Path $batSrc) -and ($batSrc -ne (Join-Path $InstallDir "Setup-PersonalAutoEditor.bat"))) {
        Copy-Item -Path $batSrc -Destination (Join-Path $InstallDir "Setup-PersonalAutoEditor.bat") -Force
    }

    $launchTarget = ""
    $packageInstallStrategy = "n/a"

    if ($installMode -eq "binary") {
        Write-Host "  [1/3] Copying specified binary $BinaryPath..." -ForegroundColor Cyan
        $destExe = Join-Path $InstallDir "PersonalAutoEditor.exe"
        Copy-Item -Path $BinaryPath -Destination $destExe -Force
        $launchTarget = $destExe
        Write-Host "  [2/3] Creating Start Menu & Desktop shortcuts..." -ForegroundColor Cyan
    } else {
        Write-Host "  [1/4] Syncing project source files to $InstallDir..." -ForegroundColor Cyan
        if ($ScriptRoot -ne $InstallDir) {
            $rootFiles = @(
                "package.json",
                "package-lock.json",
                "bun.lock",
                "index.html",
                "metadata.json",
                "server.ts",
                "tsconfig.json",
                "vite.config.ts",
                ".env.example"
            )
            foreach ($file in $rootFiles) {
                $srcPath = Join-Path $ScriptRoot $file
                if (Test-Path $srcPath) {
                    Copy-Item -Path $srcPath -Destination (Join-Path $InstallDir $file) -Force
                }
            }
            $srcFolder = Join-Path $ScriptRoot "src"
            if (Test-Path $srcFolder) {
                $mirrored = Copy-DirectoryMirror -SourceDir $srcFolder -DestDir (Join-Path $InstallDir "src")
                if (-not $mirrored) {
                    throw "Failed to mirror src\ directory into $InstallDir\src."
                }
            }
        }

        # Create default .env if missing (preserve existing user .env on updates)
        $envFile = Join-Path $InstallDir ".env"
        if (-not (Test-Path $envFile)) {
            $fullModeChoice = Read-Host "  Start with 50 GB local Full Mode unlocked by default? [Y/n] (Default: Y)"
            $defaultTestMode = if ($fullModeChoice -match '^[Nn]') { "true" } else { "false" }
            @(
                "PORT=3000"
                "NODE_ENV=production"
                "DEFAULT_TEST_MODE=$defaultTestMode"
                "CUTBENCH_LOCK_FULL_MODE=false"
                "# Optional: set GEMINI_API_KEY here if you plan to use Server Gemini mode"
                "GEMINI_API_KEY="
            ) | Set-Content -Path $envFile -Encoding UTF8
        }

        # Audit existing packages BEFORE running npm install
        Write-Host "  [2/4] Checking existing packages (package.json vs node_modules)..." -ForegroundColor Cyan
        $targetAudit = Test-LocalNpmPackages -ProjectDir $InstallDir
        $sourceAudit = Test-LocalNpmPackages -ProjectDir $ScriptRoot

        $needNpmInstall = $true
        if ($targetAudit.AllPresent) {
            Write-Host "        All $($targetAudit.TotalRequired)/$($targetAudit.TotalRequired) required packages are already installed in $InstallDir." -ForegroundColor Green
            $reuseTarget = Read-Host "        Reuse installed packages and skip npm install? [Y/n] (Default: Y)"
            if (-not ($reuseTarget -match '^[Nn]')) {
                $needNpmInstall = $false
                $packageInstallStrategy = "reused_target_node_modules"
            }
        } elseif ($sourceAudit.AllPresent -and ($ScriptRoot -ne $InstallDir)) {
            Write-Host "        All $($sourceAudit.TotalRequired)/$($sourceAudit.TotalRequired) required packages are already present in source folder." -ForegroundColor Green
            $copySrc = Read-Host "        Copy existing local node_modules instead of downloading? [Y/n] (Default: Y)"
            if (-not ($copySrc -match '^[Nn]')) {
                Write-Host "        Copying node_modules via robocopy..." -ForegroundColor Gray
                $copied = Copy-DirectoryMirror -SourceDir (Join-Path $ScriptRoot "node_modules") -DestDir (Join-Path $InstallDir "node_modules")
                $postCopyAudit = Test-LocalNpmPackages -ProjectDir $InstallDir
                if ($copied -and $postCopyAudit.AllPresent) {
                    Write-Host "        Verified $($postCopyAudit.TotalRequired)/$($postCopyAudit.TotalRequired) packages copied locally." -ForegroundColor Green
                    $needNpmInstall = $false
                    $packageInstallStrategy = "copied_source_node_modules"
                } else {
                    Write-Host "        Partial copy ($($postCopyAudit.MissingPackages.Count) missing); running npm install --prefer-offline..." -ForegroundColor Yellow
                }
            }
        } else {
            Write-Host "        Found $($targetAudit.InstalledPackages.Count)/$($targetAudit.TotalRequired) packages in target folder ($($targetAudit.MissingPackages.Count) missing)." -ForegroundColor Yellow
            if ($targetAudit.MissingPackages.Count -gt 0) {
                $missingPreview = ($targetAudit.MissingPackages | Select-Object -First 8) -join ", "
                Write-Host "        Missing: $missingPreview" -ForegroundColor DarkGray
            }
        }

        Push-Location $InstallDir
        try {
            if ($needNpmInstall) {
                Write-Host "        Running npm install --prefer-offline (local build, zero CI cost)..." -ForegroundColor Cyan
                $packageInstallStrategy = Invoke-SafeNpmInstall -ProjectDir $InstallDir

                $verifyAudit = Test-LocalNpmPackages -ProjectDir $InstallDir
                if (-not $verifyAudit.AllPresent) {
                    $stillMissing = ($verifyAudit.MissingPackages -join ", ")
                    throw "Package verification failed after npm install. Still missing: $stillMissing"
                }
                Write-Host "        Verified $($verifyAudit.TotalRequired)/$($verifyAudit.TotalRequired) required packages installed." -ForegroundColor Green
            }

            $skipBuild = $false
            $srcDist = Join-Path $ScriptRoot "dist"
            if ($sourceAudit.HasDistBuild -and ($ScriptRoot -ne $InstallDir)) {
                $reuseDist = Read-Host "        Existing production build (dist\) found in source folder. Reuse it instead of rebuilding? [y/N]"
                if ($reuseDist -match '^[Yy]') {
                    $mirroredDist = Copy-DirectoryMirror -SourceDir $srcDist -DestDir (Join-Path $InstallDir "dist")
                    if ($mirroredDist -and (Test-Path (Join-Path $InstallDir "dist\index.html"))) {
                        Write-Host "        Copied existing dist\ bundle." -ForegroundColor Green
                        $skipBuild = $true
                    }
                }
            }

            if (-not $skipBuild) {
                Write-Host "  [3/4] Building production frontend bundle (npm run build)..." -ForegroundColor Cyan
                & npm run build
                if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE." }
                if (-not (Test-Path (Join-Path $InstallDir "dist\index.html"))) {
                    throw "Build completed but dist\index.html was not generated."
                }
            } else {
                Write-Host "  [3/4] Reused pre-built dist\ bundle." -ForegroundColor Green
            }
        } finally {
            Pop-Location
        }

        $launchTarget = New-LocalLauncherCmd -TargetFolder $InstallDir -DefaultNodeEnv "production"
        Write-Host "  [4/4] Creating Start Menu & Desktop shortcuts..." -ForegroundColor Cyan
    }

    # Create Start Menu & Desktop Shortcuts
    New-AppShortcut `
        -ShortcutPath (Join-Path $StartMenuDir "$AppName.lnk") `
        -TargetPath $launchTarget `
        -WorkingDirectory $InstallDir `
        -Description "Launch $AppName"

    New-AppShortcut `
        -ShortcutPath (Join-Path $StartMenuDir "Setup & Help ($AppName).lnk") `
        -TargetPath $PwshExe `
        -Arguments "-NoProfile -ExecutionPolicy Bypass -File `"$InstallDir\Install-PersonalAutoEditor.ps1`"" `
        -WorkingDirectory $InstallDir `
        -Description "Run locally, Install, Uninstall, or view Help for $AppName"

    New-AppShortcut `
        -ShortcutPath (Join-Path $DesktopDir "$AppName.lnk") `
        -TargetPath $launchTarget `
        -WorkingDirectory $InstallDir `
        -Description "Launch $AppName"

    Write-Host "  Registering Windows Installed Apps entry..." -ForegroundColor Cyan
    Register-WindowsUninstallEntry -DisplayIcon $launchTarget -InstalledPath $InstallDir

    # Initialize run-log.json in InstallDir and grant standard Users modify permission for non-admin launches
    Write-RunLogEntry -Category "installer_install" -Summary "Installed $AppName ($installMode mode) to $InstallDir." -Details @{
        install_mode     = $installMode
        install_dir      = $InstallDir
        launch_target    = $launchTarget
        package_strategy = $packageInstallStrategy
    } -TargetDir $InstallDir

    if ($ScriptRoot -ne $InstallDir) {
        Write-RunLogEntry -Category "installer_install" -Summary "Installed $AppName ($installMode mode) to $InstallDir." -Details @{
            install_mode     = $installMode
            install_dir      = $InstallDir
            package_strategy = $packageInstallStrategy
        } -TargetDir $ScriptRoot
    }

    $installedLogFile = Join-Path $InstallDir "run-log.json"
    if (Test-Path $installedLogFile) {
        & icacls $installedLogFile /grant "*S-1-5-32-545:(M)" /Q | Out-Null
    }

    Write-Host ""
    Write-Host "  Installation completed successfully!" -ForegroundColor Green
    Write-Host "  Location : $InstallDir" -ForegroundColor Gray
    Write-Host "  Launcher : $launchTarget" -ForegroundColor Gray
    Write-Host "  Run Log  : $installedLogFile" -ForegroundColor Gray
    Write-Host "  Shortcut : Desktop & Start Menu -> $AppName" -ForegroundColor Gray
    Write-Host ""

    $launchNow = Read-Host "  Launch $AppName now? [Y/n]"
    if (-not ($launchNow -match '^[Nn]')) {
        Start-InstalledApplication
    }
}

# --- Action 3: Launch Installed App (from Program Files) ---
function Start-InstalledApplication {
    $launcherPath = Join-Path $InstallDir "Launch-PersonalAutoEditor.cmd"
    $exePath      = Join-Path $InstallDir "PersonalAutoEditor.exe"

    if (Test-Path $launcherPath) {
        $port = Get-ConfiguredPort -Folder $InstallDir
        Write-Host "  Starting installed server on http://localhost:$port ..." -ForegroundColor Green
        Write-RunLogEntry -Category "installer_launch" -Summary "Launched installed server via Launch-PersonalAutoEditor.cmd (port $port)." -TargetDir $InstallDir
        Start-Process -FilePath $launcherPath -WorkingDirectory $InstallDir
    } elseif (Test-Path $exePath) {
        Write-Host "  Launching $exePath..." -ForegroundColor Green
        Write-RunLogEntry -Category "installer_launch" -Summary "Launched $exePath." -TargetDir $InstallDir
        Start-Process -FilePath $exePath -WorkingDirectory $InstallDir
    } else {
        Write-Host "  $AppName is not installed in $InstallDir yet." -ForegroundColor Yellow
        Write-Host "  Use option [1] to run directly from the current folder, or [2] to install to Program Files." -ForegroundColor Gray
    }
}

# --- Action 4: Full System & Package Installation Audit ---
function Test-Prerequisites {
    Write-Banner
    Write-Host "  Checking What Is Already Installed" -ForegroundColor Cyan
    Write-Host ""

    $toolchain = Get-NodeToolchainStatus
    if ($toolchain.NodeFound -and $toolchain.NodeMeetsMin) {
        Write-Host "  [OK]   Node.js          : $($toolchain.NodeVersion) ($($toolchain.NodeSource))" -ForegroundColor Green
    } elseif ($toolchain.NodeFound) {
        Write-Host "  [WARN] Node.js too old  : $($toolchain.NodeVersion) (need v$($toolchain.MinNodeMajor)+)" -ForegroundColor Yellow
    } else {
        Write-Host "  [MISS] Node.js          : Not found on PATH (need v$($toolchain.MinNodeMajor)+)" -ForegroundColor Yellow
    }

    if ($toolchain.NpmFound) {
        Write-Host "  [OK]   npm              : v$($toolchain.NpmVersion)" -ForegroundColor Green
    } else {
        Write-Host "  [MISS] npm              : Not found on PATH" -ForegroundColor Yellow
    }

    if ($toolchain.WingetFound) {
        Write-Host "  [OK]   winget           : Available (can auto-install Node.js LTS if missing)" -ForegroundColor Green
    } else {
        Write-Host "  [OPT]  winget           : Not available" -ForegroundColor DarkGray
    }

    $ffmpegCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if ($ffmpegCmd) {
        Write-Host "  [OK]   FFmpeg           : $($ffmpegCmd.Source)" -ForegroundColor Green
    } else {
        Write-Host "  [OPT]  FFmpeg           : Not on PATH (optional for future native AMD AMF export)" -ForegroundColor DarkGray
    }

    Write-Host ""
    Write-Host "  Project Packages (Current Folder: $ScriptRoot):" -ForegroundColor Cyan
    $srcAudit = Test-LocalNpmPackages -ProjectDir $ScriptRoot
    if ($srcAudit.HasPackageJson) {
        if ($srcAudit.AllPresent) {
            Write-Host "  [OK]   node_modules     : $($srcAudit.InstalledPackages.Count)/$($srcAudit.TotalRequired) required packages present (vite.cmd + tsx.cmd OK)" -ForegroundColor Green
        } elseif ($srcAudit.HasNodeModules) {
            Write-Host "  [WARN] node_modules     : $($srcAudit.InstalledPackages.Count)/$($srcAudit.TotalRequired) packages present" -ForegroundColor Yellow
            if ($srcAudit.MissingPackages.Count -gt 0) {
                $preview = ($srcAudit.MissingPackages | Select-Object -First 8) -join ", "
                Write-Host "         Missing packages : $preview" -ForegroundColor Yellow
            }
            if ($srcAudit.MissingBinaries.Count -gt 0) {
                Write-Host "         Missing CLI bins : $($srcAudit.MissingBinaries -join ', ')" -ForegroundColor Yellow
            }
        } else {
            Write-Host "  [MISS] node_modules     : Not installed yet ($($srcAudit.TotalRequired) packages required)" -ForegroundColor Yellow
        }
        $distLabel = if ($srcAudit.HasDistBuild) { "Built (dist\index.html present)" } else { "Not built yet (dev mode still works immediately)" }
        Write-Host "  [INFO] dist\ build      : $distLabel" -ForegroundColor Gray
    } else {
        Write-Host "  [INFO] package.json     : Not found in $ScriptRoot" -ForegroundColor DarkGray
    }

    Write-Host ""
    Write-Host "  Program Files Installation ($InstallDir):" -ForegroundColor Cyan
    $instAudit = $null
    if (Test-Path (Join-Path $InstallDir "package.json")) {
        $instAudit = Test-LocalNpmPackages -ProjectDir $InstallDir
        $hasLauncher = Test-Path (Join-Path $InstallDir "Launch-PersonalAutoEditor.cmd")
        Write-Host "  [OK]   App Installed    : Yes (Launcher present: $hasLauncher)" -ForegroundColor Green
        if ($instAudit.AllPresent) {
            Write-Host "  [OK]   node_modules     : $($instAudit.InstalledPackages.Count)/$($instAudit.TotalRequired) packages installed" -ForegroundColor Green
        } else {
            Write-Host "  [WARN] node_modules     : $($instAudit.InstalledPackages.Count)/$($instAudit.TotalRequired) packages installed ($($instAudit.MissingPackages.Count) missing)" -ForegroundColor Yellow
        }
        $instDist = if ($instAudit.HasDistBuild) { "Built (dist\index.html present)" } else { "Missing (re-run Install to build)" }
        Write-Host "  [INFO] dist\ build      : $instDist" -ForegroundColor Gray
    } else {
        Write-Host "  [INFO] App Installed    : Not installed in Program Files yet" -ForegroundColor Gray
    }

    Write-Host ""
    try {
        $gpus = Get-CimInstance Win32_VideoController -ErrorAction Stop | Select-Object -ExpandProperty Name
        foreach ($gpu in $gpus) {
            Write-Host "  [GPU]  Detected         : $gpu" -ForegroundColor Gray
        }
    } catch {
        Write-Host "  [GPU]  Unable to query GPU adapter." -ForegroundColor DarkGray
    }

    Write-RunLogEntry -Category "installer_prereq_check" -Summary "Checked installed tools, packages, and build state." -Details @{
        node_installed           = $toolchain.NodeFound
        node_version             = $toolchain.NodeVersion
        node_meets_min           = $toolchain.NodeMeetsMin
        npm_installed            = $toolchain.NpmFound
        npm_version              = $toolchain.NpmVersion
        winget_available         = $toolchain.WingetFound
        ffmpeg_installed         = [bool]$ffmpegCmd
        source_packages_total    = $srcAudit.TotalRequired
        source_packages_present  = $srcAudit.InstalledPackages.Count
        source_packages_missing  = $srcAudit.MissingPackages
        source_has_dist_build    = $srcAudit.HasDistBuild
        install_present          = [bool]$instAudit
        install_packages_present = if ($instAudit) { $instAudit.InstalledPackages.Count } else { 0 }
    }
}

# --- Action 5: Clean Uninstall ---
function Uninstall-Application {
    Write-Banner
    Write-Host "  Uninstall $AppName" -ForegroundColor Yellow
    Write-Host ""

    if (-not (Test-Path $InstallDir) -and -not (Test-Path $RegKeyPath)) {
        Write-Host "  $AppName is not currently installed in $InstallDir." -ForegroundColor Gray
        return
    }

    $confirm = Read-Host "  Remove $AppName from Program Files, shortcuts, and Windows Registry? [y/N]"
    if (-not ($confirm -match '^[Yy]')) {
        Write-Host "  Uninstall cancelled." -ForegroundColor Gray
        return
    }

    Write-Host ""
    Write-Host "  [1/3] Stopping any running $AppName server processes..." -ForegroundColor Cyan
    Stop-RunningAppServers -TargetFolder $InstallDir

    Write-Host "  [2/3] Removing Start Menu & Desktop shortcuts..." -ForegroundColor Cyan
    $desktopLnk = Join-Path $DesktopDir "$AppName.lnk"
    if (Test-Path $desktopLnk) { Remove-Item -Path $desktopLnk -Force -ErrorAction SilentlyContinue }
    if (Test-Path $StartMenuDir) { Remove-Item -Path $StartMenuDir -Recurse -Force -ErrorAction SilentlyContinue }

    Write-Host "  [3/3] Removing Windows Registry entry & installation folder..." -ForegroundColor Cyan
    if (Test-Path $RegKeyPath) {
        Remove-Item -Path $RegKeyPath -Recurse -Force -ErrorAction SilentlyContinue
    }

    if ($ScriptRoot -ne $InstallDir) {
        Write-RunLogEntry -Category "installer_uninstall" -Summary "Uninstalled $AppName from $InstallDir." -Details @{
            install_dir = $InstallDir
        } -TargetDir $ScriptRoot
    }

    if (Test-Path $InstallDir) {
        if ($PSCommandPath -like "$InstallDir*") {
            Write-Host "  Scheduling final folder removal after script exit..." -ForegroundColor Gray
            Start-Process -FilePath "cmd.exe" -ArgumentList "/c timeout /t 2 /nobreak >nul & rmdir /s /q `"$InstallDir`"" -WindowStyle Hidden
        } else {
            Remove-Item -Path $InstallDir -Recurse -Force
        }
    }

    Write-Host ""
    Write-Host "  $AppName has been uninstalled cleanly." -ForegroundColor Green
}

# --- Action 6: Paginated README.md Help & Usage Viewer ---
function Show-HelpAndInstructions {
    Write-Banner
    Write-Host "  Help & Usage Instructions (Loaded from README.md)" -ForegroundColor Cyan
    Write-Host ""

    $readmePaths = @(
        (Join-Path $ScriptRoot "README.md"),
        (Join-Path $InstallDir "README.md")
    )
    $readmeFile = $readmePaths | Where-Object { Test-Path $_ } | Select-Object -First 1

    $lines = @()
    if ($readmeFile) {
        Write-Host "  Source: $readmeFile" -ForegroundColor DarkGray
        Write-Host ""
        $lines = Get-Content -Path $readmeFile -Encoding UTF8
    } else {
        $lines = @(
            "# Personal Auto Editor - Quick Guide",
            "",
            "README.md was not found next to the installer. Built-in summary:",
            "- Choose [1] to start the local web server directly from this folder on http://localhost:3000.",
            "- Choose [2] to install/update into C:\Program Files\Personal Auto Editor with shortcuts.",
            "- Choose [4] to verify Node.js 18+, npm, and required packages in node_modules.",
            "- Use Dry Run Lab to verify 1 GB Test Mode and 50 GB local Full Mode with 0 tokens.",
            "- Open Settings to unlock Full Mode (50 GB local), set Custom Base URL + API Key, or download run-log.json.",
            "- Choose [5] anytime to cleanly uninstall from Program Files."
        )
    }

    $pageSize = 26
    $lineCount = 0

    foreach ($rawLine in $lines) {
        $line = $rawLine -replace '\*\*(.*?)\*\*', '$1' -replace '`([^`]+)`', '$1'

        if ($line -match '^#\s+(.+)$') {
            Write-Host ""
            Write-Host ("  " + $Matches[1].ToUpper()) -ForegroundColor Cyan
            Write-Host ("  " + ("=" * [Math]::Min(66, $Matches[1].Length))) -ForegroundColor DarkCyan
        } elseif ($line -match '^##\s+(.+)$') {
            Write-Host ""
            Write-Host ("  " + $Matches[1]) -ForegroundColor Yellow
            Write-Host ("  " + ("-" * [Math]::Min(66, $Matches[1].Length))) -ForegroundColor DarkGray
        } elseif ($line -match '^###\s+(.+)$') {
            Write-Host ("  " + $Matches[1]) -ForegroundColor White
        } elseif ($line -match '^---+$') {
            Write-Host "  ------------------------------------------------------------------" -ForegroundColor DarkGray
        } elseif ($line -match '^\s*[-*]\s+(.+)$') {
            Write-Host ("    * " + $Matches[1]) -ForegroundColor Gray
        } elseif ($line -match '^\s*\d+\.\s+(.+)$') {
            Write-Host ("    " + $line.Trim()) -ForegroundColor Gray
        } else {
            Write-Host ("  " + $line) -ForegroundColor Gray
        }

        $lineCount++
        if ($lineCount -ge $pageSize) {
            $lineCount = 0
            Write-Host ""
            $nav = Read-Host "  -- Press Enter for more, or type Q to return to menu --"
            if ($nav -match '^[Qq]') {
                return
            }
            Write-Host ""
        }
    }
}

# --- Entry Point ---
switch ($Action) {
    "RunLocal"  { Start-LocalServerFromFolder; Pause-Menu; exit }
    "Install"   { Install-Application; Pause-Menu; exit }
    "Launch"    { Start-InstalledApplication; exit }
    "Check"     { Test-Prerequisites; Pause-Menu; exit }
    "Uninstall" { Uninstall-Application; Pause-Menu; exit }
    "Help"      { Show-HelpAndInstructions; Pause-Menu; exit }
}

while ($true) {
    Write-Banner
    Write-Host "  Select an option:" -ForegroundColor White
    Write-Host ""
    Write-Host "    [1] Start Server Locally (Run from Current Folder)" -ForegroundColor Cyan
    Write-Host "    [2] Install / Update $AppName (to Program Files)" -ForegroundColor Green
    Write-Host "    [3] Launch Installed App (from Program Files)" -ForegroundColor White
    Write-Host "    [4] Check What's Already Installed (Node, Packages, Build)" -ForegroundColor Gray
    Write-Host "    [5] Uninstall $AppName (from Program Files)" -ForegroundColor Red
    Write-Host "    [6] Help & Usage Instructions (Read README.md)" -ForegroundColor Yellow
    Write-Host "    [Q] Quit" -ForegroundColor DarkGray
    Write-Host ""

    $selection = Read-Host "  Enter choice [1-6, Q]"
    switch ($selection.Trim().ToUpper()) {
        "1" { Start-LocalServerFromFolder; Pause-Menu }
        "2" { Install-Application; Pause-Menu }
        "3" { Start-InstalledApplication; Pause-Menu }
        "4" { Test-Prerequisites; Pause-Menu }
        "5" { Uninstall-Application; Pause-Menu }
        "6" { Show-HelpAndInstructions; Pause-Menu }
        "Q" { Write-Host ""; Write-Host "  Goodbye." -ForegroundColor Gray; exit 0 }
        default {
            Write-Host "  Invalid selection. Please choose 1-6 or Q." -ForegroundColor Yellow
            Start-Sleep -Seconds 1
        }
    }
}
