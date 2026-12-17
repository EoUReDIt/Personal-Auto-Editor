# Personal Auto Editor

Automated video auto-cutter and highlight studio built for **1 GB Test Mode**, **50 GB Local Full Mode** streaming safety, **aspect-ratio reframing (`16:9`, `9:16`, `9:30`, `4:5`, `1:1`) with burned-in captions**, **zero-token dry-run verification**, and **Custom AI Provider** support (local Ollama / LM Studio or OpenAI-compatible cloud endpoints).

Designed to run cleanly on **Windows (`localhost:3000`)** without needing GitHub Actions build minutes.

---

## Windows Installation (No GitHub Actions Required)

1. Download or clone this repository to your Windows PC.
2. Double-click **`Setup-PersonalAutoEditor.bat`** (recommended), or right-click **`Install-PersonalAutoEditor.ps1`** and choose **Run with PowerShell**.
3. Approve the Windows Administrator (UAC) prompt if installing to Program Files.
4. Use the interactive PowerShell menu:
   - **`[1] Start Server Locally (Run from Current Folder)`** — Checks Node.js 18+ and existing `node_modules` packages right inside the current folder (skipping downloads if already installed), starts `server.ts` locally, and opens `http://localhost:3000` in your browser—no Program Files install or `.exe` needed.
   - **`[2] Install / Update (to Program Files)`** — Syncs the app into `C:\Program Files\Personal Auto Editor`, reuses/copies existing local `node_modules` packages or installs missing ones, runs `npm run build`, creates Desktop & Start Menu shortcuts, and registers Windows Uninstall.
   - **`[3] Launch Installed App`** — Starts the installed local server from `C:\Program Files\Personal Auto Editor` and opens it in your default browser.
   - **`[4] Check What's Already Installed`** — Audits Node.js 18+, npm, `winget`, FFmpeg, GPUs, `package.json` vs. `node_modules` in both the current folder and Program Files, and `dist\` build status.
   - **`[5] Uninstall`** — Stops any running Node server from Program Files and removes shortcuts, registry keys, and program files.
   - **`[6] Help & Usage Instructions`** — Displays this `README.md` guide formatted and paginated directly on screen.

### Prerequisites
- **Windows 10 or Windows 11** (64-bit)
- **Node.js 18+** (includes `npm`) — verified automatically (can auto-install via `winget` if missing)
- **Optional:** `ffmpeg.exe` on `PATH` (for running the generated hardware-accelerated AMD `h264_amf` / CPU `libx264` batch `.bat` cutter scripts)
- **Optional:** Ollama or LM Studio running locally (Vulkan backend recommended on AMD GPUs)

---

## How to Use Personal Auto Editor

### 1. Choose Your Mode (1 GB Test Mode vs. 50 GB Local Full Mode)
Use the segmented toggle in the workspace toolbar (or **Settings**):
- **Test Mode (1 GB):** Caps video selection at **1 GB** and limits analysis to the top **5 candidates**. Ideal for quick testing while protecting tokens and memory.
- **Full Mode (50 GB Local):** Unlocks **50 GB** local streaming support, up to **25 candidates**, **Custom Mode (Base URL + API Key)**, multimodal keyframes, and **Batch Auto-Cut Video Export**. *(Note: 50 GB Full Mode is intended for your local PC installation, not hosted cloud previews.)*

### 2. Cut, Reframe & Export Real Video Clips (Auto-Cut Workspace)
Open **Auto-Cut Workspace** (the default screen):
- Click **Load Local Video** to attach a local `.mp4`, `.webm`, `.mov`, or `.mkv` file via zero-copy `URL.createObjectURL` streaming.
- Choose your output aspect ratio (**`16:9`**, **`9:16`**, **`9:30`**, **`4:5`**, or **`1:1`**) and stretch-free **1:1 PAR** framing mode (**Smart Center Crop**, **Blurred Backdrop Fit**, **Exact Fit Matte Bars**, or **Split Facecam + Gameplay**).
- Configure **Burned-In Captions** (`Bold Gaming Subtitles`, `Clean Lower-Third`, or `Off`), optional **3.5s Hook Title** banner, audio leveling, and clip Start/End trim adjustments while inspecting the **Live Framing & Caption Preview**.
- Click **Cut & Export Clip Video** (or **Auto-Cut All Selected Clips** in Full Mode) to render and download real `.mp4`/`.webm` video files, `.srt` subtitles, or a Windows FFmpeg `.bat` batch cutter script.

### 3. Verify Large-File Safety in the Dry Run Lab
Open **Dry Run Lab**:
- Select any of the **6 built-in virtual profiles** (`720 MB`, `1.00 GB`, `3.40 GB`, `10.00 GB`, `50.00 GB`, `52.50 GB`) or switch to **Custom Size** (`0.5 GB` – `55.0 GB`).
- Click **Run Dry Run** (or **Run All 6 Cases**) to verify 64-bit byte offsets, 4 MB sliding-window memory budgets (`<= 128 MB` peak heap), `WORKERFS` clip output ceilings, and candidate caps—with **0 files read and 0 API tokens spent**.
- If you test a file between `1 GB` and `50 GB` while Test Mode is active, click **Disable Test Mode & Run** in the amber banner to unlock Full Mode immediately.

### 4. Customize Presets & Weights
Open **Presets & Weights** to tune `Default / Generic`, `FPS Clutch / Ranked`, or `Co-op Chaos / Funny Moments`:
- Adjust scoring weights, signal weights, high-value trigger keywords, and fallback `title_templates`.
- Changes persist locally in browser **IndexedDB**; click **Re-Score** in the workspace to immediately update highlight cuts with your new weights.

### 5. Configure AI Providers (Settings)
Click **Settings** in the top-right bar:
- **Dry Run Only Lock (Default ON):** Guarantees 0 outbound AI calls and 0 token usage.
- **Dry Run Simulator / Offline Heuristic Fallback:** Zero-token scoring and template title generation.
- **Custom Mode (Base URL + API Key):** Available in **Full Mode (50 GB)**. Pick a quick preset (`Ollama Local`, `LM Studio Local`, `Groq`, `OpenRouter`) or enter any OpenAI-compatible Base URL, Model ID, and optional session-only API key.
- **Server Gemini API:** Uses `GEMINI_API_KEY` from your server `.env` file when Dry Run Only is disabled.

### 6. Debugging & Run History (`run-log.json`)
Whenever Personal Auto Editor runs (or when you use the Windows PowerShell installer), it automatically creates or updates **`run-log.json`** right inside the folder the program is running from:
- Captures server startup, active mode (`1 GB Test Mode` vs. `50 GB Local Full Mode`), dry-run invariant checks, local file probes, video exports (aspect ratio, duration, output size), live Custom Provider / Server Gemini requests, and full error diagnostics.
- **API keys and secrets are automatically redacted** before writing to disk.
- You can inspect `run-log.json` directly in the folder, or open **Settings -> JSON Run Log** in the browser UI to download or reset it.

---

## Desktop App (Go, in progress)

The app is moving from "local web server + browser tab" to one Windows program written in Go. The screens stay the same; they now run inside a window (Microsoft Edge WebView2, built into Windows 10 and 11), and the old `server.ts` routes are answered by Go inside the program, so **no network port is opened**. Later steps move video reading, analysis and export to Go and FFmpeg so your graphics card does the encoding.

**What you install (once):**

| Install | Why | How |
| --- | --- | --- |
| Go 1.26 or newer | Builds the app | Installer from https://go.dev/dl/ |
| PowerShell 7 (`pwsh`) | Runs the build and launch scripts (the older Windows PowerShell isn't used) | `winget install --id Microsoft.PowerShell --source winget` |
| Node.js (LTS) | Builds the screens; not needed by people who only run the .exe | Installer from https://nodejs.org/ |

The build script also installs this project's npm packages into `node_modules` on its first run (this folder only). Nothing else is installed system-wide. The Wails command-line tool is **not** needed for now.

**First, the self-test:** double-click `Test-Launcher-Logging.bat`. It builds and starts nothing. It writes `logs\selftest-<date>_<time>.log` from the command window and then from PowerShell 7, checks that the project files are there, checks every script for syntax errors without running it, and lists the tools a build needs. The log opens in Notepad.

**Then:** double-click `Run-PersonalAutoEditor-Desktop.bat`. It builds the app, starts it, and writes everything to `logs\launcher-<date>_<time>.log`. The log is started by the .bat itself, before PowerShell runs, so a log exists even when PowerShell fails; errors PowerShell prints are added to it too. If the `logs` folder can't be written, the log goes to `%TEMP%\PersonalAutoEditor-logs` instead. The window always waits for a key press, and on a failure the log opens in Notepad. Add `skipbuild` to start without rebuilding. The log never includes your `.env` or API keys. Run it from the project folder on the `go-port` branch, not from inside a ZIP.

The app also keeps its own log, `pae-app.log`, next to the .exe, and shows a message box if it can't start.

**Build:** `.\scripts\build-desktop.ps1` → `build\PersonalAutoEditor.exe`. Put your `.env` next to the .exe (the script copies it the first time); `run-log.json` is written there too. Set `PAE_DATA_DIR` to keep them somewhere else.

**Work on the screens with live reload:** `.\scripts\dev-desktop.ps1`. This developer mode serves the screens on port 5173; pick another with `-Port 5180` or `PAE_DEV_PORT=5180` in `.env`.

**Ports:** the built .exe opens no network port, so port 3000 (or any other) can't clash with it. Only the older browser version (`npm run dev`) uses a port, `PORT` in `.env` (3000 if not set).

**Checks:** `go test ./...` runs the Go tests, including a comparison against answers recorded from the TypeScript code (`node --experimental-strip-types scripts/record-go-parity.ts` re-records them).

The browser version (`npm run dev`) still works while the port is under way.

## Troubleshooting

- **PowerShell says running scripts is disabled:** Double-click `Setup-PersonalAutoEditor.bat`, or run `pwsh -ExecutionPolicy Bypass -File .\Install-PersonalAutoEditor.ps1`.
- **Port 3000 is already in use:** Close any other local dev server or set `PORT=3001` in `C:\Program Files\Personal Auto Editor\.env`.
- **Opening the editor from another PC shows "not allowed":** By default only this computer can open the editor, because the local server has no login and uses your Gemini key. To allow another device on your network, set `HOST=0.0.0.0` and `ALLOWED_HOSTS` to this PC's network address (for example `192.168.1.20`) in `.env`, then restart.
- **Reset saved runs:** Open **Settings** in the web UI and click **Clear Jobs** to clear IndexedDB, or **Reset Log** to clear `run-log.json`.
