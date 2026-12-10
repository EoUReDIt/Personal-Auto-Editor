# Lessons Learned — Personal Auto Editor

This document captures what we learned while designing, auditing, hardening, and deploying **Personal Auto Editor** (a local-first video clip automation app with hybrid Local/Cloud AI and a zero-CI Windows PowerShell runner/installer). Use it as a technical reference and reusable playbook when building or operating similar media + AI + local-server applications in the future.

---

## 1. What We Know About This App

### 1.1 Architecture at a Glance
Personal Auto Editor runs as a single unified **Express + Vite** local web application (`server.ts` on `http://localhost:3000`) backed by a React + TypeScript + Tailwind v4 frontend:

- **Dev Mode (`NODE_ENV=development`)**: `server.ts` mounts Vite middleware directly inside Express (`tsx server.ts`) so frontend + `/api/*` routes run on one port with zero CORS friction.
- **Production Mode (`NODE_ENV=production`)**: `server.ts` serves the compiled `dist/` bundle statically and routes all non-API paths back to `dist/index.html`.
- **Client-Side Persistence**: Job records, transcripts, candidates, presets, and UI settings live in browser **IndexedDB** (`src/storage/indexedDb.ts`)—no external database server required.
- **Folder-Local Debug Logging (`run-log.json`)**: Every run (dry run, live AI call, local file probe, and PowerShell installer/runner action) appends structured JSON telemetry to `run-log.json` in the active working directory (`src/server/runLogger.ts` + `/api/logs*`).

### 1.2 Dual-Mode Feature Gating (`src/config/featureLimits.ts`)
Centralizing every resource ceiling in one file (`getFeatureLimits(isTestMode)`) prevents silent drift between UI badges, preflight gates, and server endpoints:

| Capability | Test Mode ON (1 GB) | Full Mode (10 GB) |
| :--- | :--- | :--- |
| **Max Video File Size** | `1 GB` (`1,073,741,824 B`) | `10 GB` (`10,737,418,240 B`) |
| **Streaming Slice Window** | `4 MiB` (`File.slice` / `BlobSource`) | `4 MiB` (verified past `4 GiB` `uint32` boundary) |
| **Candidate Analysis Cap** | Top `5` candidates per job | Up to `25` candidates per job |
| **Custom Base URL + API Key** | Locked (clean fallback to templates) | Unlocked (Ollama, LM Studio, Groq, OpenRouter, vLLM) |
| **Multimodal Keyframes** | Disabled (audio & transcript only) | Enabled (downscaled 512px JPEGs, `<= 15 MB` payload) |
| **Export Scope** | Single-clip cutlist / trim | Batch export (`WORKERFS` / WebCodecs / AMD AMF) |

**Key Lesson**: Run the **exact same streaming pipeline** in 1 GB Test Mode and 10 GB Full Mode. That way, quick 1 GB tests validate the same slicing, gating, and memory logic used on 10 GB VODs.

### 1.3 Hybrid AI Strategy & Secret Hygiene
The app supports three clean AI tiers without ever uploading raw video files to a cloud model:
1. **Dry Run / Offline Fallback (`0` tokens)**: Deterministic scoring + template titles (`src/engine/dryRunPipeline.ts`) to validate all 7 pipeline safety invariants with zero network calls and zero video files needed.
2. **Server Gemini (`server_gemini`)**: Uses `process.env.GEMINI_API_KEY` strictly on the server inside `/api/analyze-candidates`. The browser never receives or stores a Gemini key.
3. **Custom OpenAI-Compatible Endpoint (`custom_provider`)**: Unlocked in Full Mode. Supports `http://localhost:11434/v1` (Ollama), LM Studio, or any `https://` OpenAI-compatible API. The optional Custom API Key is held **in React session memory only** (never written to `localStorage`, `IndexedDB`, or `run-log.json`).

---

## 2. How Video Cutting Should Work

Handling multi-hour 1080p/1440p/4K recordings (up to **10 GB**) in a web/local app fails immediately if you treat video like an ordinary file upload. Here is the proven two-stage cutting architecture established in this project.

### 2.1 Why Naive Browser Video Processing Crashes
Never do any of the following on large video files:
- `await file.arrayBuffer()` — tries to copy the entire 10 GB file into V8/JS heap (instant tab crash past ~1.5–2 GB).
- `audioContext.decodeAudioData(fullBuffer)` — expands a 3-hour 48 kHz stereo track into ~4+ GB of raw Float32 PCM in RAM.
- `ffmpeg.writeFile('input.mp4', uint8Array)` into WASM `MEMFS` — hits WebAssembly's 32-bit linear memory ceiling (`2–4 GB`).
- Uploading the full source video to an AI API — slow, expensive, and unnecessary for highlight detection.

### 2.2 The Correct 2-Stage Streaming & Cutting Pipeline

```
Source File on Disk (up to 10 GB)
  │
  ├─► Preview Playback: URL.createObjectURL(file)  [0 MB copied; OS streams byte ranges]
  │
  ├─► Stage 1 (Local Signal Extraction — Constant <= 128 MB Heap)
  │     ├── 1A. Lazy 4 MiB BlobSource / File.slice(start, end) reads (64-bit IEEE-754 safe offsets)
  │     ├── 1B. Streaming Audio RMS scan into fixed 18.6 MB ring buffer (16 kHz mono)
  │     └── 1C. Bounded Frame/Face sampling (1 frame every 2s–4s on one reusable 640x360 canvas)
  │
  ├─► Stage 2 (Compact Narrative Scoring — <= 15 MB Total Payload)
  │     └── Sends ONLY candidate timestamps, transcript snippets, loudness/face scores,
  │         and optional 512px JPEGs (~48 KB each) to Dry Run / Local Ollama / Cloud AI
  │
  └─► Stage 3 (Clip Cutting & Export — Never Copies Full Source Into RAM)
        ├── Path A (Browser, clip <= 512 MB): FFmpeg.wasm WORKERFS mount + stream-copy (-c copy)
        ├── Path B (Browser, clip > 512 MB):  WebCodecs chunked demux/mux export
        └── Path C (Windows Localhost AMD):   Native FFmpeg CLI with d3d11va + h264_amf / hevc_amf / av1_amf
```

### 2.3 Cutting Mechanics: Stream-Copy vs. Re-Encode
1. **Fast Lossless Stream-Copy (Default for Highlight Trims)**
   - Seek using fast input seeking (`-ss <start_sec>` **before** `-i`) so FFmpeg jumps directly to the nearest keyframe without decoding hours of preceding video:
     ```bash
     ffmpeg -ss 01:14:22 -to 01:15:08 -i "source_vod.mp4" -c copy -avoid_negative_ts make_zero "clip_01.mp4"
     ```
   - **Pros**: Near-instant (seconds instead of minutes), zero quality loss, minimal CPU/GPU load, works cleanly inside `WORKERFS` (since input stays lazily mounted on disk and only the trimmed clip enters output storage).
   - **Trade-off**: Cut start snaps to the nearest prior GOP keyframe (typically 1–4 seconds before exact `start_sec`). For gaming/VOD clips, a 1–2s lead-in is usually desirable anyway.

2. **Frame-Accurate Cut / Aspect-Ratio Re-Encode (Shorts / Reels / Burned Captions)**
   - Required when you need exact frame boundaries, 9:16 vertical crops (gameplay + webcam split), audio loudness normalization (`loudnorm`), or burned-in subtitles.
   - On Windows machines with an **AMD GPU**, offload decode/encode to hardware via AMF instead of CPU `libx264`:
     ```bash
     ffmpeg -hwaccel d3d11va -ss 01:14:22 -i "source_vod.mp4" -t 46 \
       -c:v h264_amf -quality balanced -rc cqp -qp_i 20 -qp_p 22 \
       -c:a aac -b:a 192k -movflags +faststart "clip_01_vertical.mp4"
     ```
   - Keep `-movflags +faststart` so the MP4 `moov` atom is written at the front of the file for instant web playback and uploads.

3. **Estimating Clip Size Before Cutting (`estimateClipBytes`)**
   - Estimate trimmed clip bytes upfront using `(sourceSizeBytes / sourceDurationSec) * clipDurationSec * 1.05` (+5% container/keyframe overhead).
   - Route clips `<= 512 MB` to `workerfs_stream_copy` and automatically route high-bitrate clips `> 512 MB` to `webcodecs_chunked` or native AMD FFmpeg so browser WASM memory never overflows.

4. **Decouple Cutting Behind `MediaProcessor` (`src/engine/mediaProcessor.ts`)**
   - Keeping media probing, slice planning, and clip extraction behind a clean `MediaProcessor` interface lets the exact same React UI switch from `BrowserStreamingMediaProcessor` (browser/AI Studio) to a `LocalhostAmdNativeProcessor` (local FFmpeg/Rust/Node worker) without rewriting UI components.

---

## 3. How File Adjustment Is Done

"File adjustment" in this project spans two layers: **(A) how user video/media files and clip cutlists are inspected, gated, and adjusted**, and **(B) how local application/config/log files are safely modified on Windows**.

### 3.1 Media File Inspection, Gating, and Adjustment
1. **Preflight Gate Before Touching Bytes (`evaluateFileSizeGate`)**
   - Every selected file is checked against the active cap (`1 GB` in Test Mode, `10 GB` in Full Mode) before any slice or object URL is created.
   - If a file is between `1 GB` and `10 GB` while Test Mode is ON, the UI offers a one-click **"Disable Test Mode & Load"** action.
   - **React State Trap We Fixed**: Calling `onDisableTestMode()` followed immediately by `handleFileSelect(file)` used the stale `isTestMode = true` closure before React re-rendered. Always pass an explicit `overrideTestMode?: boolean` parameter when chaining unlock + reload in the same click handler.

2. **Zero-Copy Header Probe (`probeLocalFileMetadata`)**
   - Reads only the first **64 KB** (`file.slice(0, 65536).arrayBuffer()`) to prove byte-range readability without touching the rest of a 10 GB file.
   - Creates **one** `URL.createObjectURL(file)` and loads it into a hidden `<video preload="metadata">` element to extract `duration`, `width`, and `height`, then hands that same `objectUrl` to the workspace preview player (revoking any prior `objectUrl` via `URL.revokeObjectURL()` to prevent memory leaks).
   - **Bug We Fixed**: Never probe the same file twice in both the parent (`App.tsx`) and child (`JobWorkspace.tsx`), or the first `objectUrl` leaks. Probe once and return the `objectUrl`.

3. **64-Bit Offset Slicing Past 4 GB**
   - Standard 32-bit unsigned integers wrap at `4,294,967,295` bytes (`4 GiB - 1`).
   - JavaScript `Number` maintains exact integer precision up to `Number.MAX_SAFE_INTEGER` (`9,007,199,254,740,991` bytes ≈ `8 PB`).
   - Every byte window is verified with `Number.isSafeInteger(source.sizeBytes)` and sliced in sequential `4 MiB` chunks (`STREAM_SLICE_BYTES = 4 * 1024 * 1024`), discarding each chunk immediately after computing RMS loudness or demuxing frames.

4. **Candidate Timing, Scoring & Cutlist Manifest Adjustments**
   - Candidate start/end timestamps (`start_sec`, `end_sec`, `duration_sec`) are scored using preset weights (`loudness_spike`, `speech_density`, `face_reaction`, plus narrative `hook_strength`, `payoff_strength`, `reaction_strength`), sorted descending, and trimmed to the active cap (`5` in Test Mode, `25` in Full Mode).
   - Exported cutlists (`*_single_cutlist.json` / `*_batch_cutlist.json`) store the exact timestamps, scores, narrative families, estimated byte sizes, export strategy (`workerfs_stream_copy` vs `webcodecs_chunked`), and generated titles/captions—ready to feed directly into an FFmpeg batch cutter or NLE timeline importer.

### 3.2 Local Project, Config & Log File Adjustment
1. **Preserve User `.env` Files on Updates**
   - Both the local runner and Program Files installer create a sensible default `.env` (`PORT=3000`, `DEFAULT_TEST_MODE`, `CUTBENCH_LOCK_FULL_MODE=false`) **only if `.env` does not already exist**, so re-running an update never wipes the user's custom port or API settings.
2. **Mirroring Folders Safely on Windows (`robocopy /MIR`)**
   - PowerShell 5.1's `Copy-Item -Path "$ScriptRoot\src" -Destination "$InstallDir\src" -Recurse -Force` has a notorious quirk: if `$InstallDir\src` already exists, it creates `$InstallDir\src\src\` instead of overwriting files cleanly!
   - **Fix**: Always mirror source directories (`src\`, `node_modules\`, `dist\`) with `robocopy <src> <dst> /MIR /NFL /NDL /NJH /NJS /NC /NS /NP`, treating exit codes `0..7` as success and `>= 8` as failure.
3. **Atomic JSON Run Log Updates (`src/server/runLogger.ts`)**
   - Writes go through a serialized promise queue (`writeQueue`) and write to `run-log.json.tmp.<pid>` followed by `fs.renameSync` (with a direct-write fallback for Windows file-lock quirks).
   - If an existing `run-log.json` is ever corrupted, the logger automatically backs it up to `run-log.json.corrupt.<timestamp>.bak` and starts fresh cleanly.
   - Any object key matching `/(api[_-]?key|authorization|secret|password|bearer|credential)/i` is recursively replaced with `"[REDACTED]"` before hitting disk.
   - Log entries are bounded to the newest `500` entries so the file never grows unbounded.
4. **Program Files Write Permissions (`icacls`)**
   - Standard (non-admin) Windows users cannot create or modify files inside `C:\Program Files\...`.
   - During the elevated install step, pre-create `C:\Program Files\Personal Auto Editor\run-log.json` and grant Modify permission to local Users via SID (`icacls "$logFile" /grant "*S-1-5-32-545:(M)" /Q`)—using the well-known SID instead of the English word `"Users"` ensures compatibility on non-English Windows installs.

---

## 4. How the PowerShell Runner & Installer Works

To eliminate GitHub Actions minutes/cost and avoid requiring pre-compiled `.exe` installers for every code tweak, the project ships with two root files:
- **`Setup-PersonalAutoEditor.bat`**: Double-click wrapper that launches PowerShell with `-NoProfile -ExecutionPolicy Bypass` (so users never fight Windows' default `Restricted` execution policy).
- **`Install-PersonalAutoEditor.ps1`**: Full interactive local runner, package auditor, Program Files installer, uninstaller, and paginated `README.md` viewer.

### 4.1 Interactive Menu Flow
When launched, the script provides 6 actions (and also accepts CLI `-Action RunLocal | Install | Launch | Check | Uninstall | Help` for automation):

1. **`[1] Start Server Locally (Run from Current Folder)`**
   - Does **not** require copying files to `Program Files` and does **not** wait for an `.exe`.
   - Verifies Node.js `v18+` (offering `winget install OpenJS.NodeJS.LTS` if missing/outdated).
   - Audits `package.json` (`dependencies` + `devDependencies` + `.bin\vite.cmd` + `.bin\tsx.cmd`) against local `node_modules\`. Skips `npm install` completely if everything is already installed.
   - Lets you choose **Dev mode** (instant Vite middleware) or **Production mode** (`dist\` build, reusing an existing `dist\` folder if present).
   - Generates `Launch-PersonalAutoEditor.cmd` and starts the local server in a clean console window, logging the launch to `run-log.json`.

2. **`[2] Install / Update Personal Auto Editor (to Program Files)`**
   - Self-elevates via UAC (`Start-Process -Verb RunAs`) only when needed.
   - Stops any running `node.exe` processes serving from `$InstallDir` before overwriting files.
   - Mirrors root files and `src\` cleanly via `robocopy /MIR`.
   - Checks existing `node_modules` in **both** `$InstallDir` and `$ScriptRoot` (reusing existing target packages or fast-copying local `node_modules` via `robocopy` before ever hitting npm).
   - Builds `dist\` (or reuses an existing `dist\`), creates `Launch-PersonalAutoEditor.cmd`, adds Start Menu + Desktop shortcuts, registers Windows **Add or Remove Programs** (`HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall\PersonalAutoEditor`), and initializes `run-log.json` with `icacls` permissions.

3. **`[3] Launch Installed App (from Program Files)`**
   - Starts `Launch-PersonalAutoEditor.cmd` (or a custom `-BinaryPath` `.exe` if explicitly supplied) from `$InstallDir`.

4. **`[4] Check What's Already Installed (Node, Packages, Build)`**
   - Prints a full diagnostic table: Node.js, npm, winget, FFmpeg, detected GPUs (`Win32_VideoController`), plus exact installed vs. missing package counts and `dist\` status in both the current folder and Program Files—and records the audit in `run-log.json`.

5. **`[5] Uninstall Personal Auto Editor (from Program Files)`**
   - Stops running `node.exe` servers tied to `$InstallDir`, removes Desktop & Start Menu shortcuts, deletes the Uninstall registry key, and removes `$InstallDir`.

6. **`[6] Help & Usage Instructions (Read README.md)`**
   - Parses `README.md` from the script or install directory and renders color-coded, paginated instructions directly inside the PowerShell window.

---

## 5. Hard-Won Lessons & Pitfalls We Fixed

Every item below was a real bug or Windows runtime trap caught during development and testing. Check this list on every future project:

| # | Issue Encountered | Root Cause | Permanent Fix Applied |
| :-: | :--- | :--- | :--- |
| 1 | **`npm install` failed with `ERESOLVE` on Windows** | `vite@^8.3.0` resolved to `vite@8.4.2`, which requires optional peer `esbuild@^0.27.0 \|\| ^0.28.0`, conflicting with starter template `"esbuild": "^0.25.0"` (Bun ignored it, npm rejected it). | Updated `esbuild` to `^0.28.0` in `package.json` **and** added `Invoke-SafeNpmInstall` in PowerShell to automatically retry with `--legacy-peer-deps` if standard `npm install` exits non-zero. |
| 2 | **PowerShell function return value polluted by native stdout** | Assigning `$result = Invoke-SafeNpmInstall` captures every stdout line printed by `& npm install` into `$result` instead of printing to the console. | Pipe native commands inside value-returning functions to `\| Out-Host` (`& npm install ... \| Out-Host`) and immediately capture `$LASTEXITCODE`. |
| 3 | **Installer waiting/prompting for an `.exe` binary** | Early installer assumed a Tauri `.exe` artifact and prompted for a path even when running a Node/React source project. | Made source-project install/run (`package.json` + `server.ts`) the default first-class path; `.exe` is strictly an optional `-BinaryPath` CLI parameter. |
| 4 | **`Copy-Item -Recurse` nested `src\src\` on updates** | PowerShell 5.1 nests the source folder inside the destination when the destination folder already exists. | Replaced `Copy-Item -Recurse` with a `Copy-DirectoryMirror` helper using `robocopy /MIR`. |
| 5 | **`npx tsx` hanging or hitting network offline** | Using `npx tsx server.ts` inside `.cmd` launchers can prompt to install or check npm online. | Launcher `.cmd` calls `.\node_modules\.bin\tsx.cmd server.ts` directly and reads `PORT` from `.env` automatically. |
| 6 | **Express 4 production SPA catch-all broken** | `app.get('/{*splat}', ...)` is Express 5 syntax and fails to match SPA routes under Express `4.21.2`. | Replaced with Express 4/5-compatible middleware `app.use((_req, res) => res.sendFile(...))`. |
| 7 | **PowerShell double-quoted `$0` expansion** | Writing `"$0 CI cost"` inside a PowerShell double-quoted string expands `$0` as an empty variable. | Use plain text (`zero CI cost`) or single quotes / backtick escape `` `$0 ``. |
| 8 | **Uninstall left local server running & locked files** | Stopping only `PersonalAutoEditor.exe` missed `node.exe` running `server.ts` from `$InstallDir`. | `Stop-RunningAppServers` inspects `Win32_Process` command lines and terminates `node.exe` processes tied to `$InstallDir`. |
| 9 | **Stale React state on "Disable Test Mode & Load"** | Calling `setIsTestMode(false)` and immediately running `handleFileSelect(file)` read the stale `isTestMode = true` value. | Added `overrideTestMode?: boolean` parameter to `handleFileSelect` and `handleRunRealFileDryRun`. |
| 10 | **Duplicate video probe & `objectUrl` memory leak** | Both `App.tsx` and `JobWorkspace.tsx` called `probeLocalFileMetadata` on the same file. | Probed once in `App.tsx`, returned the single `objectUrl`, and revoked previous URLs on replacement. |

---

## 6. Reusable Playbook for Future Similar Apps

When starting your next local-first media/AI app for Windows, reuse this blueprint from Day 1:

1. **Keep the Runtime Self-Contained**: Pair Vite + Express in a single `server.ts` on `localhost:3000` with `package.json` scripts (`dev`, `build`, `lint`, `start`). Avoid Express 5-only route patterns while on Express 4.
2. **Validate Dependencies Under `npm`, Not Just Bun**: Even if your cloud dev environment uses Bun, keep peer dependency versions aligned in `package.json` so Windows `npm install` resolves cleanly without `ERESOLVE`.
3. **Never Buffer Large Media in RAM**: Enforce a hard `MediaProcessor` boundary: `URL.createObjectURL` for preview, `4 MiB` `File.slice` windows with 64-bit offsets for analysis, `WORKERFS` stream-copy or native FFmpeg (`h264_amf` / `nvenc` / `qsv`) for clip cutting, and compact metadata-only payloads (`<= 15 MB`) for AI scoring.
4. **Ship a Zero-CI Local Runner + Installer**: Include `Install-<App>.ps1` + `Setup-<App>.bat` + `README.md` in the repo root with:
   - Option to **run directly from the folder** OR **install to Program Files**
   - Pre-flight audit of Node.js, `node_modules`, and `dist\` before running `npm install`
   - Automatic `--legacy-peer-deps` retry (`| Out-Host`)
   - `robocopy /MIR` for clean directory syncs
   - Direct `.\node_modules\.bin\tsx.cmd` launcher (no `npx`)
5. **Log Every Run to `run-log.json`**: Write atomic, size-capped, secret-redacted JSON logs in the app's working directory from server, client, and PowerShell installer alike. That single file makes debugging modes you couldn't test in the cloud effortless.
