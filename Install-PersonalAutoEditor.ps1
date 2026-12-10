<#
.SYNOPSIS
    Personal Auto Editor - Windows Local Installer, Uninstaller, and Usage Guide.

.DESCRIPTION
    Self-elevating Administrator installer for Windows that avoids GitHub Actions costs.
    Supports installing a pre-built binary (.exe) if found locally OR building/installing
    the Node.js + React web app directly on the machine, creating Start Menu & Desktop
    shortcuts, registering Add/Remove Programs entries, uninstalling cleanly, and
    rendering README.md usage instructions on screen.

.PARAMETER Action
    Optional non-interactive action: Menu (default), Install, Uninstall, Launch, Help, Check.

.PARAMETER BinaryPath
    Optional explicit path to a pre-built Personal Auto Editor .exe binary.

.PARAMETER InstallDir
    Target installation directory. Defaults to "C:\Program Files\Personal Auto Editor".
#>

[CmdletBinding()]
param(
    [ValidateSet("Menu", "Install", "Uninstall", "Launch", "Help", "Check")]
    [string]$Action = "Menu",

    [string]$BinaryPath = "",

    [string]$InstallDir = "$env:ProgramFiles\Personal Auto Editor"
)

$ErrorActionPreference = "Stop"

# --- Application Constants ---
$AppName        = "Personal Auto Editor"
$AppVersion     = "1.0.0"
$AppPublisher   = "Personal Auto Editor"
$RegKeyPath     = "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PersonalAutoEditor"
$StartMenuDir   = Join-Path $env:ProgramData "Microsoft\Windows\Start Menu\Programs\$AppName"
$DesktopDir     = [Environment]::GetFolderPath("CommonDesktopDirectory")
$ScriptRoot     = if ($PSScriptRoot) { $PSScriptRoot } else { (Get-Location).Path }

# --- Self-Elevation to Administrator ---
function Test-IsAdmin {
    $identity  = [Security.Principal.WindowsIdentity]::GetCurrent()
    $principal = New-Object Security.Principal.WindowsPrincipal($identity)
    return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if (-not (Test-IsAdmin)) {
    Write-Host ""
    Write-Host "Administrator privileges are required to install or uninstall $AppName." -ForegroundColor Yellow
    Write-Host "Requesting elevation via Windows UAC..." -ForegroundColor Cyan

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
        Start-Process -FilePath "powershell.exe" -ArgumentList $argList -Verb RunAs
    } catch {
        Write-Host "Elevation cancelled or failed: $($_.Exception.Message)" -ForegroundColor Red
        Read-Host "Press Enter to exit"
    }
    exit
}

# --- UI Helpers ---
function Write-Banner {
    Clear-Host
    $installed = Test-Path $InstallDir
    $statusText = if ($installed) { "Installed ($InstallDir)" } else { "Not Installed" }
    $statusColor = if ($installed) { "Green" } else { "DarkYellow" }

    Write-Host "======================================================================" -ForegroundColor DarkCyan
    Write-Host "  $AppName  |  Windows Setup & Utility (v$AppVersion)" -ForegroundColor White
    Write-Host "======================================================================" -ForegroundColor DarkCyan
    Write-Host -NoNewline "  Status : " -ForegroundColor Gray
    Write-Host $statusText -ForegroundColor $statusColor
    Write-Host -NoNewline "  Source : " -ForegroundColor Gray
    Write-Host $ScriptRoot -ForegroundColor DarkGray
    Write-Host -NoNewline "  Rights : " -ForegroundColor Gray
    Write-Host "Administrator" -ForegroundColor Green
    Write-Host "----------------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host ""
}

function Pause-Menu {
    Write-Host ""
    Read-Host "Press Enter to return to the menu" | Out-Null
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
        # Never block installer UX on log write failure
    }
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

function Find-LocalBinary {
    param([string]$ExplicitPath)

    if ($ExplicitPath -and (Test-Path $ExplicitPath)) {
        return (Resolve-Path $ExplicitPath).Path
    }

    $candidates = @(
        (Join-Path $ScriptRoot "PersonalAutoEditor.exe"),
        (Join-Path $ScriptRoot "Personal Auto Editor.exe"),
        (Join-Path $ScriptRoot "dist\PersonalAutoEditor.exe"),
        (Join-Path $ScriptRoot "dist\Personal Auto Editor.exe"),
        (Join-Path $ScriptRoot "bin\PersonalAutoEditor.exe"),
        (Join-Path $ScriptRoot "src-tauri\target\release\PersonalAutoEditor.exe"),
        (Join-Path $ScriptRoot "src-tauri\target\release\CutBench.exe")
    )

    foreach ($candidate in $candidates) {
        if (Test-Path $candidate) {
            return (Resolve-Path $candidate).Path
        }
    }
    return $null
}

function Test-Prerequisites {
    Write-Banner
    Write-Host "  Checking System Prerequisites" -ForegroundColor Cyan
    Write-Host ""

    $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
    if ($nodeCmd) {
        $nodeVer = (& node -v) 2>$null
        Write-Host "  [OK]   Node.js detected : $nodeVer ($($nodeCmd.Source))" -ForegroundColor Green
    } else {
        Write-Host "  [MISS] Node.js not found on PATH (needed for source install; download from https://nodejs.org)" -ForegroundColor Yellow
    }

    $npmCmd = Get-Command npm -ErrorAction SilentlyContinue
    if ($npmCmd) {
        $npmVer = (& npm -v) 2>$null
        Write-Host "  [OK]   npm detected     : v$npmVer" -ForegroundColor Green
    } else {
        Write-Host "  [MISS] npm not found on PATH" -ForegroundColor Yellow
    }

    $ffmpegCmd = Get-Command ffmpeg -ErrorAction SilentlyContinue
    if ($ffmpegCmd) {
        Write-Host "  [OK]   FFmpeg detected  : $($ffmpegCmd.Source)" -ForegroundColor Green
    } else {
        Write-Host "  [OPT]  FFmpeg not found on PATH (optional; required only for native AMD AMF export)" -ForegroundColor DarkGray
    }

    $localBin = Find-LocalBinary -ExplicitPath $BinaryPath
    if ($localBin) {
        Write-Host "  [OK]   Local binary     : $localBin" -ForegroundColor Green
    } else {
        Write-Host "  [INFO] No standalone .exe binary found; installer can build the local Node/React package directly." -ForegroundColor Cyan
    }

    try {
        $gpus = Get-CimInstance Win32_VideoController -ErrorAction Stop | Select-Object -ExpandProperty Name
        foreach ($gpu in $gpus) {
            Write-Host "  [GPU]  Detected         : $gpu" -ForegroundColor Gray
        }
    } catch {
        Write-Host "  [GPU]  Unable to query GPU adapter." -ForegroundColor DarkGray
    }

    Write-RunLogEntry -Category "installer_prereq_check" -Summary "Checked Windows prerequisites." -Details @{
        node_installed   = [bool]$nodeCmd
        npm_installed    = [bool]$npmCmd
        ffmpeg_installed = [bool]$ffmpegCmd
        binary_found     = [bool]$localBin
    }
}

function Register-WindowsUninstallEntry {
    param(
        [string]$DisplayIcon,
        [string]$InstalledPath
    )
    if (-not (Test-Path $RegKeyPath)) {
        New-Item -Path $RegKeyPath -Force | Out-Null
    }
    $uninstallCmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File `"$InstalledPath\Install-PersonalAutoEditor.ps1`" -Action Uninstall -InstallDir `"$InstalledPath`""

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
    Write-Host "  Installing $AppName to:" -ForegroundColor Cyan
    Write-Host "  $InstallDir" -ForegroundColor White
    Write-Host ""

    $foundBinary = Find-LocalBinary -ExplicitPath $BinaryPath
    $hasSourceProject = (Test-Path (Join-Path $ScriptRoot "package.json")) -and (Test-Path (Join-Path $ScriptRoot "server.ts"))

    $installMode = ""
    if ($foundBinary) {
        Write-Host "  Found pre-built binary on this computer:" -ForegroundColor Green
        Write-Host "  $foundBinary" -ForegroundColor White
        Write-Host ""
        if ($hasSourceProject) {
            $choice = Read-Host "  Install this [B]inary or build from [S]ource project? (Default: B)"
            if ($choice -match '^[Ss]') {
                $installMode = "source"
            } else {
                $installMode = "binary"
            }
        } else {
            $installMode = "binary"
        }
    } elseif ($hasSourceProject) {
        Write-Host "  No standalone .exe binary detected. Found local source package (package.json + server.ts)." -ForegroundColor Cyan
        $customPath = Read-Host "  Press Enter to build & install locally, or paste a path to an .exe binary"
        if ($customPath -and (Test-Path $customPath.Trim('"'))) {
            $foundBinary = (Resolve-Path $customPath.Trim('"')).Path
            $installMode = "binary"
        } else {
            $installMode = "source"
        }
    } else {
        $customPath = Read-Host "  Enter full path to the Personal Auto Editor .exe binary"
        if (-not $customPath -or -not (Test-Path $customPath.Trim('"'))) {
            Write-Host "  Binary not found. Place this installer inside the project folder or provide a valid .exe path." -ForegroundColor Red
            return
        }
        $foundBinary = (Resolve-Path $customPath.Trim('"')).Path
        $installMode = "binary"
    }

    # Create target install directory
    if (-not (Test-Path $InstallDir)) {
        New-Item -ItemType Directory -Path $InstallDir -Force | Out-Null
    }

    # Always package installer script and README.md into the install folder
    Copy-Item -Path $PSCommandPath -Destination (Join-Path $InstallDir "Install-PersonalAutoEditor.ps1") -Force
    $readmeSrc = Join-Path $ScriptRoot "README.md"
    if (Test-Path $readmeSrc) {
        Copy-Item -Path $readmeSrc -Destination (Join-Path $InstallDir "README.md") -Force
    }
    $batSrc = Join-Path $ScriptRoot "Setup-PersonalAutoEditor.bat"
    if (Test-Path $batSrc) {
        Copy-Item -Path $batSrc -Destination (Join-Path $InstallDir "Setup-PersonalAutoEditor.bat") -Force
    }

    $launchTarget = ""
    $launchArgs   = ""

    if ($installMode -eq "binary") {
        Write-Host ""
        Write-Host "  [1/3] Copying application binary..." -ForegroundColor Cyan
        $destExe = Join-Path $InstallDir "PersonalAutoEditor.exe"
        Copy-Item -Path $foundBinary -Destination $destExe -Force

        # Copy optional ffmpeg.exe or assets alongside the binary if present
        $binDir = Split-Path -Parent $foundBinary
        $localFfmpeg = Join-Path $binDir "ffmpeg.exe"
        if (Test-Path $localFfmpeg) {
            Copy-Item -Path $localFfmpeg -Destination (Join-Path $InstallDir "ffmpeg.exe") -Force
            Write-Host "        Bundled ffmpeg.exe copied." -ForegroundColor Gray
        }
        $assetsDir = Join-Path $ScriptRoot "assets"
        if (Test-Path $assetsDir) {
            Copy-Item -Path $assetsDir -Destination (Join-Path $InstallDir "assets") -Recurse -Force
        }

        $launchTarget = $destExe
        Write-Host "  [2/3] Creating Start Menu & Desktop shortcuts..." -ForegroundColor Cyan
    } else {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue
        $npmCmd  = Get-Command npm -ErrorAction SilentlyContinue
        if (-not $nodeCmd -or -not $npmCmd) {
            Write-Host ""
            Write-Host "  Node.js 18+ and npm are required to install from source." -ForegroundColor Red
            Write-Host "  Install Node.js LTS from https://nodejs.org and re-run this installer." -ForegroundColor Yellow
            return
        }

        Write-Host ""
        Write-Host "  [1/4] Copying project files to $InstallDir..." -ForegroundColor Cyan
        $itemsToCopy = @(
            "package.json",
            "package-lock.json",
            "index.html",
            "metadata.json",
            "server.ts",
            "tsconfig.json",
            "vite.config.ts",
            ".env.example",
            "src"
        )
        foreach ($item in $itemsToCopy) {
            $srcPath = Join-Path $ScriptRoot $item
            if (Test-Path $srcPath) {
                Copy-Item -Path $srcPath -Destination (Join-Path $InstallDir $item) -Recurse -Force
            }
        }

        # Create default .env if missing
        $envFile = Join-Path $InstallDir ".env"
        if (-not (Test-Path $envFile)) {
            $fullModeChoice = Read-Host "  Start with 10 GB Full Mode unlocked by default? [Y/n] (Default: Y)"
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

        Write-Host "  [2/4] Installing npm dependencies (local build, zero CI cost)..." -ForegroundColor Cyan
        Push-Location $InstallDir
        try {
            & npm install --no-audit --no-fund
            if ($LASTEXITCODE -ne 0) { throw "npm install failed with exit code $LASTEXITCODE." }

            Write-Host "  [3/4] Building production frontend bundle..." -ForegroundColor Cyan
            & npm run build
            if ($LASTEXITCODE -ne 0) { throw "npm run build failed with exit code $LASTEXITCODE." }
        } finally {
            Pop-Location
        }

        # Create local localhost launcher script
        $launcherPath = Join-Path $InstallDir "Launch-PersonalAutoEditor.cmd"
        $launcherContent = @"
@echo off
title Personal Auto Editor (http://localhost:3000)
cd /d "$InstallDir"
echo Starting Personal Auto Editor on http://localhost:3000 ...
start "" /b cmd /c "timeout /t 2 /nobreak >nul & start http://localhost:3000"
set NODE_ENV=production
npx tsx server.ts
pause
"@
        Set-Content -Path $launcherPath -Value $launcherContent -Encoding ASCII

        $launchTarget = $launcherPath
        Write-Host "  [4/4] Creating Start Menu & Desktop shortcuts..." -ForegroundColor Cyan
    }

    # Create Start Menu & Desktop Shortcuts
    New-AppShortcut `
        -ShortcutPath (Join-Path $StartMenuDir "$AppName.lnk") `
        -TargetPath $launchTarget `
        -Arguments $launchArgs `
        -WorkingDirectory $InstallDir `
        -Description "Launch $AppName"

    New-AppShortcut `
        -ShortcutPath (Join-Path $StartMenuDir "Setup & Help ($AppName).lnk") `
        -TargetPath "powershell.exe" `
        -Arguments "-NoProfile -ExecutionPolicy Bypass -File `"$InstallDir\Install-PersonalAutoEditor.ps1`"" `
        -WorkingDirectory $InstallDir `
        -Description "Install, Uninstall, or view Help for $AppName"

    New-AppShortcut `
        -ShortcutPath (Join-Path $DesktopDir "$AppName.lnk") `
        -TargetPath $launchTarget `
        -Arguments $launchArgs `
        -WorkingDirectory $InstallDir `
        -Description "Launch $AppName"

    # Register in Windows Add/Remove Programs
    Write-Host "  Registering Windows Installed Apps entry..." -ForegroundColor Cyan
    Register-WindowsUninstallEntry -DisplayIcon $launchTarget -InstalledPath $InstallDir

    # Initialize run-log.json inside InstallDir and grant standard Users modify permission so non-admin runs can log cleanly
    Write-RunLogEntry -Category "installer_install" -Summary "Installed $AppName ($installMode mode) to $InstallDir." -Details @{
        install_mode = $installMode
        install_dir  = $InstallDir
        launch_target = $launchTarget
    } -TargetDir $InstallDir
    Write-RunLogEntry -Category "installer_install" -Summary "Installed $AppName ($installMode mode) to $InstallDir." -Details @{
        install_mode = $installMode
        install_dir  = $InstallDir
    } -TargetDir $ScriptRoot

    $installedLogFile = Join-Path $InstallDir "run-log.json"
    if (Test-Path $installedLogFile) {
        & icacls $installedLogFile /grant "*S-1-5-32-545:(M)" /Q | Out-Null
    }

    Write-Host ""
    Write-Host "  Installation completed successfully!" -ForegroundColor Green
    Write-Host "  Location : $InstallDir" -ForegroundColor Gray
    Write-Host "  Run Log  : $installedLogFile" -ForegroundColor Gray
    Write-Host "  Shortcut : Desktop & Start Menu -> $AppName" -ForegroundColor Gray
    Write-Host ""

    $launchNow = Read-Host "  Launch $AppName now? [Y/n]"
    if (-not ($launchNow -match '^[Nn]')) {
        Start-Application
    }
}

function Start-Application {
    $exePath      = Join-Path $InstallDir "PersonalAutoEditor.exe"
    $launcherPath = Join-Path $InstallDir "Launch-PersonalAutoEditor.cmd"

    if (Test-Path $exePath) {
        Write-Host "  Launching $exePath..." -ForegroundColor Green
        Write-RunLogEntry -Category "installer_launch" -Summary "Launched $exePath." -TargetDir $InstallDir
        Start-Process -FilePath $exePath -WorkingDirectory $InstallDir
    } elseif (Test-Path $launcherPath) {
        Write-Host "  Starting local server and opening http://localhost:3000 ..." -ForegroundColor Green
        Write-RunLogEntry -Category "installer_launch" -Summary "Launched local server via Launch-PersonalAutoEditor.cmd." -TargetDir $InstallDir
        Start-Process -FilePath $launcherPath -WorkingDirectory $InstallDir
    } else {
        Write-Host "  $AppName is not installed yet. Run option [1] to install first." -ForegroundColor Yellow
    }
}

function Uninstall-Application {
    Write-Banner
    Write-Host "  Uninstall $AppName" -ForegroundColor Yellow
    Write-Host ""

    if (-not (Test-Path $InstallDir) -and -not (Test-Path $RegKeyPath)) {
        Write-Host "  $AppName does not appear to be installed on this computer." -ForegroundColor Gray
        return
    }

    $confirm = Read-Host "  Are you sure you want to completely remove $AppName? [y/N]"
    if (-not ($confirm -match '^[Yy]')) {
        Write-Host "  Uninstall cancelled." -ForegroundColor Gray
        return
    }

    Write-Host ""
    Write-Host "  [1/3] Stopping any running $AppName processes..." -ForegroundColor Cyan
    Get-Process -Name "PersonalAutoEditor" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue

    Write-Host "  [2/3] Removing Start Menu & Desktop shortcuts..." -ForegroundColor Cyan
    $desktopLnk = Join-Path $DesktopDir "$AppName.lnk"
    if (Test-Path $desktopLnk) { Remove-Item -Path $desktopLnk -Force -ErrorAction SilentlyContinue }
    if (Test-Path $StartMenuDir) { Remove-Item -Path $StartMenuDir -Recurse -Force -ErrorAction SilentlyContinue }

    Write-Host "  [3/3] Removing Windows Registry entry & installation folder..." -ForegroundColor Cyan
    if (Test-Path $RegKeyPath) {
        Remove-Item -Path $RegKeyPath -Recurse -Force -ErrorAction SilentlyContinue
    }

    if (Test-Path $InstallDir) {
        # If running directly from inside InstallDir, schedule self-cleanup after exit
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
            "- Run [1] Install to copy or build the app into C:\Program Files\Personal Auto Editor.",
            "- Launch via Desktop shortcut or option [2] to open http://localhost:3000.",
            "- Use Dry Run Lab to verify 1 GB Test Mode and 10 GB Full Mode with 0 tokens.",
            "- Open Settings to toggle Full Mode (10 GB) and configure Custom Base URL + API Key.",
            "- Run [3] Uninstall anytime to cleanly remove shortcuts, registry keys, and program files."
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
    "Install"   { Install-Application; Pause-Menu; exit }
    "Uninstall" { Uninstall-Application; Pause-Menu; exit }
    "Launch"    { Start-Application; exit }
    "Help"      { Show-HelpAndInstructions; Pause-Menu; exit }
    "Check"     { Test-Prerequisites; Pause-Menu; exit }
}

while ($true) {
    Write-Banner
    Write-Host "  Select an option:" -ForegroundColor White
    Write-Host ""
    Write-Host "    [1] Install / Update $AppName" -ForegroundColor Green
    Write-Host "    [2] Launch $AppName (Localhost Browser UI)" -ForegroundColor Cyan
    Write-Host "    [3] Uninstall $AppName" -ForegroundColor Red
    Write-Host "    [4] Help & Usage Instructions (Read README.md)" -ForegroundColor Yellow
    Write-Host "    [5] Check System Prerequisites (Node, npm, FFmpeg, GPU)" -ForegroundColor Gray
    Write-Host "    [Q] Quit" -ForegroundColor DarkGray
    Write-Host ""

    $selection = Read-Host "  Enter choice [1-5, Q]"
    switch ($selection.Trim().ToUpper()) {
        "1" { Install-Application; Pause-Menu }
        "2" { Start-Application; Pause-Menu }
        "3" { Uninstall-Application; Pause-Menu }
        "4" { Show-HelpAndInstructions; Pause-Menu }
        "5" { Test-Prerequisites; Pause-Menu }
        "Q" { Write-Host ""; Write-Host "  Goodbye." -ForegroundColor Gray; exit 0 }
        default {
            Write-Host "  Invalid selection. Please choose 1-5 or Q." -ForegroundColor Yellow
            Start-Sleep -Seconds 1
        }
    }
}
