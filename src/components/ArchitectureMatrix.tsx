import { FULL_MODE_CAP_GB, TEST_MODE_CAP_GB } from '../config/featureLimits';

export function ArchitectureMatrix() {
  const modeRows = [
    {
      capability: 'Max Video File Size',
      testMode: `${TEST_MODE_CAP_GB} GB (1,073,741,824 B)`,
      fullMode: `${FULL_MODE_CAP_GB} GB (53,687,091,200 B · Local PC)`,
    },
    {
      capability: '64-Bit Streaming Offset Engine',
      testMode: 'Active (4 MB BlobSource slices)',
      fullMode: 'Active (4 MB slices, verified past 4 GB uint32)',
    },
    {
      capability: 'Candidate Analysis Cap',
      testMode: 'Top 5 candidates per job',
      fullMode: 'Up to 25 candidates per job',
    },
    {
      capability: 'Custom Base URL + API Key Mode',
      testMode: 'Locked (falls back to templates)',
      fullMode: 'Unlocked (Ollama, LM Studio, Groq, OpenRouter)',
    },
    {
      capability: 'Multimodal Keyframe Vision',
      testMode: 'Disabled (audio & transcript only)',
      fullMode: 'Enabled (downscaled 512px JPEGs)',
    },
    {
      capability: 'Clip Export Scope',
      testMode: 'Single clip cutlist / trim',
      fullMode: 'Batch export + WORKERFS / WebCodecs / AMD AMF',
    },
  ];

  const engineRows = [
    {
      layer: 'Video Decode & Playback',
      browser: 'URL.createObjectURL(file) (0 MB copied)',
      amdLocal: 'HTTP 206 Range + FFmpeg d3d11va / vaapi',
    },
    {
      layer: 'Loudness & Audio Scan',
      browser: 'BlobSource 4 MB slices + fixed 18.6 MB RMS ring buffer',
      amdLocal: 'Native FFmpeg / whisper-rs (Vulkan on AMD)',
    },
    {
      layer: 'Clip Trimming & Export',
      browser: 'WORKERFS stream-copy (<= 512 MB/clip) or WebCodecs',
      amdLocal: 'FFmpeg h264_amf / hevc_amf / av1_amf',
    },
    {
      layer: 'Narrative AI Providers',
      browser: 'Dry Run (0 tokens) · Server Gemini · Custom Endpoint',
      amdLocal: 'Ollama Vulkan (localhost:11434/v1) or Custom API',
    },
    {
      layer: 'Local Storage',
      browser: 'IndexedDB (jobs, transcripts, candidates, presets)',
      amdLocal: 'SQLite (cutbench.db) + OS Keychain (keyring)',
    },
  ];

  return (
    <div className="space-y-8">
      <section className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
        <div className="border-b border-slate-800 px-6 py-4">
          <h2 className="text-base font-semibold text-slate-100">
            Test Mode (1 GB) vs. Local Full Mode (50 GB)
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Both modes execute the identical streaming pipeline so 1 GB dry runs accurately validate the 50 GB local architecture.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800 bg-[#0E1420] text-xs font-medium text-slate-400">
                <th className="py-3 pl-6 pr-4">Capability</th>
                <th className="py-3 px-4">Test Mode ON (1 GB)</th>
                <th className="py-3 pl-4 pr-6">Full Mode (50 GB Local)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 text-sm">
              {modeRows.map((row) => (
                <tr key={row.capability} className="hover:bg-slate-800/30">
                  <td className="py-3.5 pl-6 pr-4 font-medium text-slate-100">{row.capability}</td>
                  <td className="py-3.5 px-4 text-xs text-amber-300/90 font-mono tabular-nums">
                    {row.testMode}
                  </td>
                  <td className="py-3.5 pl-4 pr-6 text-xs text-emerald-300 font-mono tabular-nums">
                    {row.fullMode}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
        <div className="border-b border-slate-800 px-6 py-4">
          <h2 className="text-base font-semibold text-slate-100">
            GitHub Port Strategy: Browser Streaming to Localhost AMD Native
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Media extraction is isolated behind the MediaProcessor interface so local AMD FFmpeg and Vulkan Ollama plug in without rewriting React components.
          </p>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left border-collapse">
            <thead>
              <tr className="border-b border-slate-800 bg-[#0E1420] text-xs font-medium text-slate-400">
                <th className="py-3 pl-6 pr-4">Pipeline Layer</th>
                <th className="py-3 px-4">AI Studio / Browser Mode</th>
                <th className="py-3 pl-4 pr-6">GitHub Localhost (AMD GPU)</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/80 text-sm">
              {engineRows.map((row) => (
                <tr key={row.layer} className="hover:bg-slate-800/30">
                  <td className="py-3.5 pl-6 pr-4 font-medium text-slate-100">{row.layer}</td>
                  <td className="py-3.5 px-4 text-xs text-slate-300">{row.browser}</td>
                  <td className="py-3.5 pl-4 pr-6 text-xs text-slate-200">{row.amdLocal}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="rounded-lg border border-slate-800 bg-[#111827] p-6 space-y-4">
        <div className="border-b border-slate-800 pb-4">
          <h2 className="text-base font-semibold text-slate-100">
            Local Windows Runner &amp; Installer (Zero GitHub Actions Cost)
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Packaged directly in the repository root so you can start the server locally from the folder, install to Program Files, audit existing Node/npm packages, uninstall, and read usage instructions on Windows.
          </p>
        </div>
        <div className="grid grid-cols-1 gap-4 md:grid-cols-3 text-xs">
          <div className="space-y-1">
            <div className="font-mono text-slate-100 font-medium">Install-PersonalAutoEditor.ps1</div>
            <p className="text-slate-400 leading-relaxed">
              Checks Node.js, npm packages, and dist/ builds before installing or running. Lets you start the server directly from the current folder or install to Program Files with shortcuts and Windows Uninstall entries—no .exe required.
            </p>
          </div>
          <div className="space-y-1">
            <div className="font-mono text-slate-100 font-medium">Setup-PersonalAutoEditor.bat</div>
            <p className="text-slate-400 leading-relaxed">
              Double-click Windows launcher that bypasses PowerShell execution policy and opens the interactive Local Run, Install, Package Audit, Uninstall, and Help menu.
            </p>
          </div>
          <div className="space-y-1">
            <div className="font-mono text-slate-100 font-medium">README.md</div>
            <p className="text-slate-400 leading-relaxed">
              Bundled usage guide automatically formatted and paginated on screen when you choose Help &amp; Usage Instructions from the installer menu.
            </p>
          </div>
        </div>
      </section>
    </div>
  );
}
