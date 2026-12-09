import { useMemo, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Play,
  Layers,
  ShieldAlert,
  SlidersHorizontal,
  ArrowRight,
  LockOpen,
} from 'lucide-react';
import {
  BYTES_PER_GB,
  evaluateFileSizeGate,
  formatBytes,
  formatTimestamp,
  getFeatureLimits,
} from '../config/featureLimits';
import { VIRTUAL_TEST_PROFILES } from '../config/presets';
import type {
  CutBenchSettings,
  DryRunJobRecord,
  PresetConfig,
  VideoContainerCodec,
  VirtualFileProfile,
} from '../types/cutbench';

interface DryRunLabProps {
  settings: CutBenchSettings;
  hasCustomApiKey: boolean;
  activePreset: PresetConfig;
  latestJob: DryRunJobRecord | null;
  matrixResults: DryRunJobRecord[];
  onRunSingle: (profile: VirtualFileProfile) => void;
  onRunMatrix: () => void;
  onDisableTestModeAndRun: (profile: VirtualFileProfile) => void;
  onInspectJob: (job: DryRunJobRecord) => void;
  onOpenSettings: () => void;
}

export function DryRunLab({
  settings,
  hasCustomApiKey,
  activePreset,
  latestJob,
  matrixResults,
  onRunSingle,
  onRunMatrix,
  onDisableTestModeAndRun,
  onInspectJob,
  onOpenSettings,
}: DryRunLabProps) {
  const [selectedProfileId, setSelectedProfileId] = useState<string>('vod_10gb_max');
  const [useCustomBuilder, setUseCustomBuilder] = useState<boolean>(false);
  const [customSizeGb, setCustomSizeGb] = useState<number>(10.0);
  const [customDurationMin, setCustomDurationMin] = useState<number>(210);
  const [customCodec, setCustomCodec] = useState<VideoContainerCodec>('mp4_h264');
  const [customHasWebcam, setCustomHasWebcam] = useState<boolean>(true);

  const limits = useMemo(() => getFeatureLimits(settings.isTestMode), [settings.isTestMode]);

  const activeProfile: VirtualFileProfile = useMemo(() => {
    if (useCustomBuilder) {
      return {
        id: 'custom_virtual',
        name: `custom_capture_${customSizeGb.toFixed(1)}gb.${customCodec.startsWith('mkv') ? 'mkv' : customCodec.startsWith('webm') ? 'webm' : 'mp4'}`,
        label: `${customSizeGb.toFixed(1)} GB · Custom Virtual VOD`,
        sizeBytes: Math.round(customSizeGb * BYTES_PER_GB),
        durationSec: customDurationMin * 60,
        width: customSizeGb >= 6 ? 3840 : customSizeGb >= 2.5 ? 2560 : 1920,
        height: customSizeGb >= 6 ? 2160 : customSizeGb >= 2.5 ? 1440 : 1080,
        fps: 60,
        codec: customCodec,
        hasWebcamOverlay: customHasWebcam,
        notes: 'Custom synthetic descriptor exercised with zero disk I/O and zero AI tokens.',
      };
    }
    return (
      VIRTUAL_TEST_PROFILES.find((p) => p.id === selectedProfileId) ??
      VIRTUAL_TEST_PROFILES[4]
    );
  }, [
    useCustomBuilder,
    customSizeGb,
    customDurationMin,
    customCodec,
    customHasWebcam,
    selectedProfileId,
  ]);

  const preflightGate = useMemo(
    () => evaluateFileSizeGate(activeProfile.sizeBytes, settings.isTestMode),
    [activeProfile.sizeBytes, settings.isTestMode]
  );

  const heapReductionRatio = useMemo(() => {
    if (!latestJob || latestJob.peak_heap_mb <= 0) return null;
    return Math.round(latestJob.naive_heap_mb / latestJob.peak_heap_mb);
  }, [latestJob]);

  return (
    <div className="space-y-8">
      {/* Inline Test Mode Unlock Prompt when selected profile is between 1 GB and 10 GB */}
      {preflightGate.canUnlockByDisablingTestMode && (
        <div className="flex flex-col gap-4 rounded-lg border border-amber-500/40 bg-amber-500/10 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-semibold text-amber-300">
              <AlertTriangle className="h-4 w-4 shrink-0" />
              <span>Test Mode Limit Reached ({limits.maxFileSizeLabel} Cap Active)</span>
            </div>
            <p className="text-sm text-slate-200 max-w-3xl">
              {preflightGate.message}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onDisableTestModeAndRun(activeProfile)}
            className="inline-flex items-center justify-center gap-2 rounded-md bg-amber-400 px-4 py-2.5 text-sm font-semibold text-slate-950 transition-colors hover:bg-amber-300 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <LockOpen className="h-4 w-4" />
            <span>Disable Test Mode &amp; Run ({formatBytes(activeProfile.sizeBytes)})</span>
          </button>
        </div>
      )}

      {/* Over-10 GB Hard Rejection Notice */}
      {!preflightGate.allowed && !preflightGate.canUnlockByDisablingTestMode && (
        <div className="flex flex-col gap-3 rounded-lg border border-red-500/40 bg-red-500/10 p-5 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-sm font-semibold text-red-300">
              <ShieldAlert className="h-4 w-4 shrink-0" />
              <span>Exceeds 10 GB Full Mode Browser Cap</span>
            </div>
            <p className="text-sm text-slate-200 max-w-3xl">
              {preflightGate.message}
            </p>
          </div>
          <button
            type="button"
            onClick={() => onRunSingle(activeProfile)}
            className="inline-flex items-center justify-center gap-2 rounded-md border border-red-400/40 bg-red-500/20 px-4 py-2 text-sm font-medium text-red-100 transition-colors hover:bg-red-500/30 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <span>Verify Clean Rejection</span>
          </button>
        </div>
      )}

      {/* Top Grid: Virtual File Harness + Execution Summary */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12 items-stretch">
        {/* Left: Virtual File Selector & Builder */}
        <section className="xl:col-span-7 flex flex-col justify-between rounded-lg border border-slate-800 bg-[#111827] p-6">
          <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-4 border-b border-slate-800 pb-4">
              <div>
                <h2 className="text-base font-semibold text-slate-100">
                  Virtual Large-File Harness
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Exercises 1 GB Test Mode and 10 GB Full Mode streaming logic with zero real files and zero token usage.
                </p>
              </div>
              <div className="flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B0F17] p-1">
                <button
                  type="button"
                  onClick={() => setUseCustomBuilder(false)}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    !useCustomBuilder
                      ? 'bg-slate-800 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Test Profiles
                </button>
                <button
                  type="button"
                  onClick={() => setUseCustomBuilder(true)}
                  className={`rounded px-3 py-1.5 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                    useCustomBuilder
                      ? 'bg-slate-800 text-slate-100'
                      : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  Custom Size
                </button>
              </div>
            </div>

            {!useCustomBuilder ? (
              <div className="divide-y divide-slate-800/80 border border-slate-800 rounded-md overflow-hidden">
                {VIRTUAL_TEST_PROFILES.map((profile) => {
                  const isSelected = profile.id === activeProfile.id;
                  const gate = evaluateFileSizeGate(profile.sizeBytes, settings.isTestMode);
                  return (
                    <button
                      key={profile.id}
                      type="button"
                      onClick={() => setSelectedProfileId(profile.id)}
                      className={`w-full px-4 py-3 text-left transition-colors flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 cursor-pointer ${
                        isSelected
                          ? 'bg-blue-500/12 text-slate-100'
                          : 'bg-[#0E1420] text-slate-300 hover:bg-slate-800/40'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-sm font-medium text-slate-100">
                          <span className="truncate">{profile.name}</span>
                        </div>
                        <div className="mt-0.5 text-xs text-slate-400 tabular-nums">
                          {formatBytes(profile.sizeBytes)} · {Math.round(profile.durationSec / 60)}m · {profile.width}x{profile.height} · {profile.codec.replace('_', ' ').toUpperCase()}
                        </div>
                      </div>
                      <div className="flex items-center gap-3 shrink-0 text-xs font-medium tabular-nums">
                        {gate.allowed ? (
                          <span className="text-emerald-400">Allowed</span>
                        ) : gate.canUnlockByDisablingTestMode ? (
                          <span className="text-amber-400">Needs Full Mode</span>
                        ) : (
                          <span className="text-red-400">Over 10 GB Cap</span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            ) : (
              <div className="space-y-5 rounded-md border border-slate-800 bg-[#0E1420] p-5">
                <div className="space-y-2">
                  <div className="flex items-center justify-between text-sm">
                    <label htmlFor="custom-size-slider" className="font-medium text-slate-200">
                      Virtual File Size
                    </label>
                    <span className="font-mono text-sm font-semibold text-blue-400 tabular-nums">
                      {customSizeGb.toFixed(1)} GB ({Math.round(customSizeGb * BYTES_PER_GB).toLocaleString()} bytes)
                    </span>
                  </div>
                  <input
                    id="custom-size-slider"
                    type="range"
                    min={0.1}
                    max={12.0}
                    step={0.1}
                    value={customSizeGb}
                    onChange={(e) => setCustomSizeGb(Number(e.target.value))}
                    className="w-full accent-blue-500 cursor-pointer"
                  />
                  <div className="flex justify-between text-xs text-slate-500 font-mono tabular-nums">
                    <span>0.1 GB</span>
                    <span>1.0 GB (Test Cap)</span>
                    <span>4.0 GB (uint32)</span>
                    <span>10.0 GB (Full Cap)</span>
                    <span>12.0 GB</span>
                  </div>
                </div>

                <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                  <div>
                    <label htmlFor="custom-duration" className="block text-xs font-medium text-slate-400 mb-1.5">
                      Duration (minutes)
                    </label>
                    <input
                      id="custom-duration"
                      type="number"
                      min={5}
                      max={480}
                      value={customDurationMin}
                      onChange={(e) => setCustomDurationMin(Math.max(5, Number(e.target.value) || 5))}
                      className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 font-mono tabular-nums focus:border-blue-500 focus:outline-none"
                    />
                  </div>
                  <div>
                    <label htmlFor="custom-codec" className="block text-xs font-medium text-slate-400 mb-1.5">
                      Container / Codec
                    </label>
                    <select
                      id="custom-codec"
                      value={customCodec}
                      onChange={(e) => setCustomCodec(e.target.value as VideoContainerCodec)}
                      className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-sm text-slate-100 focus:border-blue-500 focus:outline-none"
                    >
                      <option value="mp4_h264">MP4 (H.264)</option>
                      <option value="mp4_hevc">MP4 (HEVC / H.265)</option>
                      <option value="mkv_av1">MKV (AV1)</option>
                      <option value="webm_vp9">WebM (VP9)</option>
                    </select>
                  </div>
                  <div className="flex items-end">
                    <label className="flex items-center gap-2.5 text-sm text-slate-200 py-2 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={customHasWebcam}
                        onChange={(e) => setCustomHasWebcam(e.target.checked)}
                        className="h-4 w-4 rounded border-slate-600 accent-blue-500"
                      />
                      <span>Webcam Overlay</span>
                    </label>
                  </div>
                </div>
              </div>
            )}
          </div>

          <div className="mt-6 flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 pt-4">
            <div className="text-xs text-slate-400">
              Preset: <span className="text-slate-200 font-medium">{activePreset.display_name}</span>
              <span className="mx-2 text-slate-600">·</span>
              Provider:{' '}
              <button
                type="button"
                onClick={onOpenSettings}
                className="text-blue-400 hover:text-blue-300 underline-offset-2 hover:underline cursor-pointer"
              >
                {settings.providerMode === 'custom_provider'
                  ? `Custom (${settings.customModel || 'Unset'}${hasCustomApiKey ? ' · Key Set' : ''})`
                  : settings.providerMode === 'server_gemini'
                  ? 'Server Gemini'
                  : settings.providerMode === 'offline_fallback'
                  ? 'Offline Fallback'
                  : 'Dry Run Simulator'}
              </button>
            </div>
            <div className="flex items-center gap-3">
              <button
                type="button"
                onClick={onRunMatrix}
                className="inline-flex items-center gap-2 rounded-md border border-slate-700 bg-slate-800/80 px-4 py-2 text-sm font-medium text-slate-200 transition-colors hover:bg-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Layers className="h-4 w-4" />
                <span>Run All 6 Cases</span>
              </button>
              <button
                type="button"
                onClick={() => onRunSingle(activeProfile)}
                className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white transition-colors hover:bg-blue-500 whitespace-nowrap shrink-0 cursor-pointer"
              >
                <Play className="h-4 w-4" />
                <span>Run Dry Run</span>
              </button>
            </div>
          </div>
        </section>

        {/* Right: Active Dry Run Memory & Budget Proof */}
        <section className="xl:col-span-5 flex flex-col justify-between rounded-lg border border-slate-800 bg-[#111827] p-6">
          <div className="space-y-5">
            <div className="flex items-center justify-between border-b border-slate-800 pb-4">
              <div>
                <h2 className="text-base font-semibold text-slate-100">
                  Streaming Memory &amp; Token Budget
                </h2>
                <p className="mt-1 text-xs text-slate-400">
                  Measured from the latest dry-run execution path.
                </p>
              </div>
              {latestJob && latestJob.status === 'completed' && (
                <button
                  type="button"
                  onClick={() => onInspectJob(latestJob)}
                  className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-400 hover:text-blue-300 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <span>Open Timeline</span>
                  <ArrowRight className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            {latestJob ? (
              <div className="space-y-5">
                <div>
                  <div className="text-sm font-medium text-slate-100 truncate">
                    {latestJob.source_name}
                  </div>
                  <div className="mt-1 text-xs text-slate-400 tabular-nums">
                    {formatBytes(latestJob.source_size_bytes)} · {formatTimestamp(latestJob.source_duration_sec)} · {latestJob.source_resolution}
                  </div>
                </div>

                {/* Flat 4-metric tabular grid */}
                <div className="grid grid-cols-2 gap-4 border-y border-slate-800 py-4">
                  <div>
                    <div className="text-xs text-slate-400">Peak Streaming Heap</div>
                    <div className="mt-1 font-mono text-xl font-semibold text-emerald-400 tabular-nums">
                      {latestJob.peak_heap_mb} MB
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
                      Budget &le; {limits.maxSafePeakHeapMb} MB
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-400">API Tokens &amp; Upload</div>
                    <div className="mt-1 font-mono text-xl font-semibold text-slate-100 tabular-nums">
                      0 tokens
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500 tabular-nums">
                      {latestJob.network_payload_bytes} B sent
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-400">4 MB Sliding Slices</div>
                    <div className="mt-1 font-mono text-xl font-semibold text-slate-100 tabular-nums">
                      {latestJob.stream_slice_count.toLocaleString()}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500">
                      {latestJob.crosses_uint32_boundary
                        ? 'Crosses 4 GB uint32 safely'
                        : 'Within 4 GB offset range'}
                    </div>
                  </div>
                  <div>
                    <div className="text-xs text-slate-400">Candidates Selected</div>
                    <div className="mt-1 font-mono text-xl font-semibold text-slate-100 tabular-nums">
                      {latestJob.candidates.filter((c) => c.status === 'selected').length} / {latestJob.candidates.length}
                    </div>
                    <div className="mt-0.5 text-xs text-slate-500">
                      {latestJob.test_mode_active ? 'Test Mode cap (5)' : 'Full Mode cap (25)'}
                    </div>
                  </div>
                </div>

                {/* Naive vs CutBench Memory Bar Comparison */}
                <div className="space-y-3">
                  <div className="flex items-center justify-between text-xs">
                    <span className="text-slate-400">Naive Full-File Load (OOM Crash Risk)</span>
                    <span className="font-mono text-red-400 tabular-nums">
                      {latestJob.naive_heap_mb.toLocaleString()} MB
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-sm bg-slate-800">
                    <div className="h-full w-full bg-red-500/70" />
                  </div>

                  <div className="flex items-center justify-between text-xs pt-1">
                    <span className="text-slate-300 font-medium">Personal Auto Editor BlobSource + WORKERFS</span>
                    <span className="font-mono text-emerald-400 tabular-nums">
                      {latestJob.peak_heap_mb} MB
                      {heapReductionRatio ? ` (${heapReductionRatio}x lower)` : ''}
                    </span>
                  </div>
                  <div className="h-2.5 w-full overflow-hidden rounded-sm bg-slate-800">
                    <div
                      className="h-full bg-emerald-500 transition-all duration-300"
                      style={{
                        width: `${Math.max(
                          2,
                          Math.min(100, (latestJob.peak_heap_mb / Math.max(1, latestJob.naive_heap_mb)) * 100)
                        )}%`,
                      }}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div className="py-10 text-center space-y-2">
                <SlidersHorizontal className="h-6 w-6 text-slate-500 mx-auto" />
                <p className="text-sm text-slate-300">No dry run executed yet</p>
                <p className="text-xs text-slate-500">
                  Run a single profile or the 6-case verification matrix to audit 10 GB memory safety.
                </p>
              </div>
            )}
          </div>

          {latestJob && (
            <div className="mt-6 border-t border-slate-800 pt-4 text-xs text-slate-400 flex items-center justify-between">
              <span>Status: {latestJob.narrative_status}</span>
              <span className="font-mono text-slate-500">{latestJob.id}</span>
            </div>
          )}
        </section>
      </div>

      {/* 7 Pipeline Safety Invariants Table */}
      {latestJob && (
        <section className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-6 py-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                10 GB Pipeline Safety Audit ({latestJob.source_name})
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Verifies file gating, 64-bit byte offsets, flat heap bounds, WORKERFS output limits, and zero-token constraints.
              </p>
            </div>
            <div className="text-xs text-slate-400 font-mono tabular-nums">
              {latestJob.invariants.filter((i) => i.passed).length} / {latestJob.invariants.length} checks passed
            </div>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 bg-[#0E1420] text-xs font-medium text-slate-400">
                  <th className="py-3 pl-6 pr-4">Stage &amp; Invariant</th>
                  <th className="py-3 px-4">Result</th>
                  <th className="py-3 px-4 text-right">Measured</th>
                  <th className="py-3 px-4 text-right">Threshold</th>
                  <th className="py-3 pl-4 pr-6">Verification Detail</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80 text-sm">
                {latestJob.invariants.map((inv) => (
                  <tr key={inv.id} className="hover:bg-slate-800/30 transition-colors">
                    <td className="py-3.5 pl-6 pr-4 align-top">
                      <div className="font-medium text-slate-100">{inv.label}</div>
                      <div className="text-xs text-slate-500 mt-0.5">{inv.stage}</div>
                    </td>
                    <td className="py-3.5 px-4 align-top whitespace-nowrap">
                      {inv.severity === 'pass' ? (
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-emerald-400">
                          <CheckCircle2 className="h-3.5 w-3.5" />
                          Pass
                        </span>
                      ) : inv.severity === 'warn' ? (
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-amber-400">
                          <AlertTriangle className="h-3.5 w-3.5" />
                          Guarded
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5 text-xs font-medium text-red-400">
                          <ShieldAlert className="h-3.5 w-3.5" />
                          Blocked
                        </span>
                      )}
                    </td>
                    <td className="py-3.5 px-4 align-top text-right font-mono text-xs text-slate-200 tabular-nums whitespace-nowrap">
                      {inv.measuredValue}
                    </td>
                    <td className="py-3.5 px-4 align-top text-right font-mono text-xs text-slate-400 tabular-nums whitespace-nowrap">
                      {inv.threshold}
                    </td>
                    <td className="py-3.5 pl-4 pr-6 align-top text-xs text-slate-300 leading-relaxed max-w-md">
                      {inv.detail}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </section>
      )}

      {/* Batch 6-Case Verification Matrix */}
      {matrixResults.length > 0 && (
        <section className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800 px-6 py-4">
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                6-Case Boundary Verification Matrix ({settings.isTestMode ? 'Test Mode · 1 GB Cap' : 'Full Mode · 10 GB Cap'})
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Click any completed row to inspect its synthetic timeline, candidate scores, and template titles.
              </p>
            </div>
            <span className="text-xs text-slate-400 font-mono tabular-nums">
              Total Tokens Used: 0
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse">
              <thead>
                <tr className="border-b border-slate-800 bg-[#0E1420] text-xs font-medium text-slate-400">
                  <th className="py-3 pl-6 pr-4">Virtual Source</th>
                  <th className="py-3 px-4 text-right">Size</th>
                  <th className="py-3 px-4">Gate Outcome</th>
                  <th className="py-3 px-4 text-right">4 MB Slices</th>
                  <th className="py-3 px-4 text-right">Peak Heap</th>
                  <th className="py-3 px-4 text-right">Candidates</th>
                  <th className="py-3 pl-4 pr-6 text-right">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/80 text-sm">
                {matrixResults.map((row) => {
                  const selectedCount = row.candidates.filter((c) => c.status === 'selected').length;
                  return (
                    <tr key={row.id} className="hover:bg-slate-800/30 transition-colors">
                      <td className="py-3 pl-6 pr-4 font-medium text-slate-100">
                        {row.source_name}
                        <span className="ml-2 text-xs text-slate-500 font-normal">
                          {row.crosses_uint32_boundary ? '64-bit offset' : '32-bit range'}
                        </span>
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs text-slate-200 tabular-nums">
                        {formatBytes(row.source_size_bytes)}
                      </td>
                      <td className="py-3 px-4 text-xs font-medium whitespace-nowrap">
                        {row.status === 'completed' ? (
                          <span className="text-emerald-400">Verified Safe</span>
                        ) : row.status === 'blocked_test_mode' ? (
                          <span className="text-amber-400">Blocked (Test Mode 1 GB)</span>
                        ) : (
                          <span className="text-red-400">Rejected (Over 10 GB)</span>
                        )}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs text-slate-300 tabular-nums">
                        {row.stream_slice_count.toLocaleString()}
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs text-emerald-400 tabular-nums">
                        {row.peak_heap_mb} MB
                      </td>
                      <td className="py-3 px-4 text-right font-mono text-xs text-slate-300 tabular-nums">
                        {selectedCount} / {row.candidates.length}
                      </td>
                      <td className="py-3 pl-4 pr-6 text-right">
                        {row.status === 'completed' ? (
                          <button
                            type="button"
                            onClick={() => onInspectJob(row)}
                            className="text-xs font-medium text-blue-400 hover:text-blue-300 cursor-pointer whitespace-nowrap"
                          >
                            Inspect
                          </button>
                        ) : (
                          <span className="text-xs text-slate-500">Gated</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </div>
  );
}
