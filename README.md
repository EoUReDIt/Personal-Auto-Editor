# Personal Auto Editor

Automated game clip highlight studio built for **1 GB Test Mode**, **10 GB Full Mode** streaming safety, **zero-token dry-run verification**, and **Custom AI Provider** support (local Ollama / LM Studio or OpenAI-compatible cloud endpoints).

Designed to run cleanly on **Windows (`localhost:3000`)** without needing GitHub Actions build minutes.

---

## Windows Installation (No GitHub Actions Required)

1. Download or clone this repository to your Windows PC.
2. Double-click **`Setup-PersonalAutoEditor.bat`** (recommended), or right-click **`Install-PersonalAutoEditor.ps1`** and choose **Run with PowerShell**.
3. Approve the Windows Administrator (UAC) prompt.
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
- **Optional:** `ffmpeg.exe` on `PATH` (for future native AMD `d3d11va` + `h264_amf` clipping)
- **Optional:** Ollama or LM Studio running locally (Vulkan backend recommended on AMD GPUs)

---

## How to Use Personal Auto Editor

### 1. Choose Your Mode (1 GB Test Mode vs. 10 GB Full Mode)
Use the segmented toggle in the workspace toolbar (or **Settings**):
- **Test Mode (1 GB):** Caps video selection at **1 GB** and limits analysis to the top **5 candidates**. Ideal for quick testing while protecting tokens and memory.
- **Full Mode (10 GB):** Unlocks **10 GB** streaming support, up to **25 candidates**, **Custom Mode (Base URL + API Key)**, multimodal keyframes, and **Batch Cutlist Export**.

### 2. Verify Large-File Safety in the Dry Run Lab
Open **Dry Run Lab** (the default screen):
- Select any of the **6 built-in virtual profiles** (`720 MB`, `1.00 GB`, `3.40 GB`, `6.00 GB`, `10.00 GB`, `10.80 GB`) or switch to **Custom Size** (`0.1 GB` – `12.0 GB`).
- Click **Run Dry Run** (or **Run All 6 Cases**) to verify 64-bit byte offsets, 4 MB sliding-window memory budgets (`<= 128 MB` peak heap), `WORKERFS` clip output ceilings, and candidate caps—with **0 files read and 0 API tokens spent**.
- If you test a file between `1 GB` and `10 GB` while Test Mode is active, click **Disable Test Mode & Run** in the amber banner to unlock Full Mode immediately.

### 3. Inspect Timelines, Probe Local Video, & Export Cutlists
Open **Job Workspace**:
- Click any highlight marker on the loudness spike timeline to inspect `hook_strength`, `payoff_strength`, `reaction_strength`, transcript segments, and generated clip titles.
- Click **Probe Local Video** to preview an actual `.mp4`, `.mkv`, or `.webm` file locally via `URL.createObjectURL` (only a 64 KB header slice is read; the video is never uploaded).
- Click **Export Single** (or **Batch Export** in Full Mode) to download a JSON cutlist manifest.

### 4. Customize Presets
Open **Presets** to tune `Default / Generic`, `FPS Clutch / Ranked`, or `Co-op Chaos / Funny Moments`:
- Adjust scoring weights, signal weights, high-value trigger keywords, and fallback `title_templates`.
- Changes persist locally in browser **IndexedDB** and immediately apply to your next run.

### 5. Configure AI Providers (Settings)
Click **Settings** in the top-right bar:
- **Dry Run Only Lock (Default ON):** Guarantees 0 outbound AI calls and 0 token usage.
- **Dry Run Simulator / Offline Heuristic Fallback:** Zero-token scoring and template title generation.
- **Custom Mode (Base URL + API Key):** Available in **Full Mode (10 GB)**. Pick a quick preset (`Ollama Local`, `LM Studio Local`, `Groq`, `OpenRouter`) or enter any OpenAI-compatible Base URL, Model ID, and optional session-only API key.
- **Server Gemini API:** Uses `GEMINI_API_KEY` from your server `.env` file when Dry Run Only is disabled.

### 6. Debugging & Run History (`run-log.json`)
Whenever Personal Auto Editor runs (or when you use the Windows PowerShell installer), it automatically creates or updates **`run-log.json`** right inside the folder the program is running from:
- Captures server startup, active mode (`1 GB Test Mode` vs. `10 GB Full Mode`), dry-run invariant checks, local file probes, live Custom Provider / Server Gemini request latency, token usage, and full error diagnostics.
- **API keys and secrets are automatically redacted** before writing to disk.
- You can inspect `run-log.json` directly in the folder, or open **Settings -> JSON Run Log** in the browser UI to download or reset it.

---

## Troubleshooting

- **PowerShell says running scripts is disabled:** Double-click `Setup-PersonalAutoEditor.bat`, or run `powershell -ExecutionPolicy Bypass -File .\Install-PersonalAutoEditor.ps1`.
- **Port 3000 is already in use:** Close any other local dev server or set `PORT=3001` in `C:\Program Files\Personal Auto Editor\.env`.
- **Reset saved runs:** Open **Settings** in the web UI and click **Clear Jobs** to clear IndexedDB, or **Reset Log** to clear `run-log.json`.
