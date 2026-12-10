import { useMemo, useRef, useState } from 'react';
import {
  Download,
  Film,
  FileVideo,
  AlertTriangle,
  LockOpen,
  Play,
  Sparkles,
  CheckCircle2,
} from 'lucide-react';
import {
  evaluateFileSizeGate,
  formatBytes,
  formatTimestamp,
  getFeatureLimits,
} from '../config/featureLimits';
import { recordClientRunLog } from '../utils/runLogClient';
import type {
  ClipCandidate,
  CutBenchSettings,
  DryRunJobRecord,
  PresetConfig,
} from '../types/cutbench';

interface JobWorkspaceProps {
  job: DryRunJobRecord | null;
  settings: CutBenchSettings;
  activePreset: PresetConfig;
  customApiKey: string;
  onRunRealFileDryRun: (file: File, overrideTestMode?: boolean) => Promise<string | null>;
  onDisableTestMode: () => void;
  onUpdateJob: (job: DryRunJobRecord) => void;
  onSwitchToLab: () => void;
}

export function JobWorkspace({
  job,
  settings,
  activePreset,
  customApiKey,
  onRunRealFileDryRun,
  onDisableTestMode,
  onUpdateJob,
  onSwitchToLab,
}: JobWorkspaceProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [filterMode, setFilterMode] = useState<'all' | 'selected' | 'capped'>('selected');
  const [localPreviewUrl, setLocalPreviewUrl] = useState<string | null>(null);
  const [fileGateWarning, setFileGateWarning] = useState<{
    file: File;
    message: string;
    canUnlock: boolean;
  } | null>(null);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [isRunningLiveAi, setIsRunningLiveAi] = useState<boolean>(false);

  const limits = useMemo(() => getFeatureLimits(settings.isTestMode), [settings.isTestMode]);

  const filteredCandidates = useMemo(() => {
    if (!job) return [];
    if (filterMode === 'selected') {
      return job.candidates.filter((c) => c.status === 'selected');
    }
    if (filterMode === 'capped') {
      return job.candidates.filter((c) => c.status === 'capped_by_test_mode');
    }
    return job.candidates;
  }, [job, filterMode]);

  const activeCandidate: ClipCandidate | null = useMemo(() => {
    if (!job || job.candidates.length === 0) return null;
    if (selectedCandidateId) {
      const found = job.candidates.find((c) => c.id === selectedCandidateId);
      if (found) return found;
    }
    return filteredCandidates[0] ?? job.candidates[0];
  }, [job, selectedCandidateId, filteredCandidates]);

  const activeClipContent = useMemo(() => {
    if (!job || !activeCandidate) return [];
    return job.clip_content.filter((c) => c.candidate_id === activeCandidate.id);
  }, [job, activeCandidate]);

  async function handleFileSelect(file: File | null, overrideTestMode?: boolean) {
    if (!file) return;
    const effectiveTestMode =
      typeof overrideTestMode === 'boolean' ? overrideTestMode : settings.isTestMode;
    setFileGateWarning(null);
    setLiveError(null);
    const gate = evaluateFileSizeGate(file.size, effectiveTestMode);
    if (!gate.allowed) {
      setFileGateWarning({
        file,
        message: gate.message,
        canUnlock: gate.canUnlockByDisablingTestMode,
      });
      void recordClientRunLog({
        category: 'local_file_probe',
        level: 'warn',
        mode: effectiveTestMode ? 'test_mode_1gb' : 'full_mode_10gb',
        dry_run: settings.dryRunOnly,
        provider_mode: settings.providerMode,
        runOutcome: 'blocked',
        summary: `Blocked local video probe for ${file.name} (${formatBytes(file.size)}): ${gate.reason}`,
        details: {
          file_name: file.name,
          file_size_bytes: file.size,
          active_cap_gb: gate.activeCapGb,
          can_unlock: gate.canUnlockByDisablingTestMode,
        },
      });
      return;
    }

    try {
      const nextUrl = await onRunRealFileDryRun(file, effectiveTestMode);
      if (localPreviewUrl) {
        URL.revokeObjectURL(localPreviewUrl);
      }
      setLocalPreviewUrl(nextUrl);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to probe selected file.';
      setLiveError(msg);
      void recordClientRunLog({
        category: 'local_file_probe',
        level: 'error',
        mode: effectiveTestMode ? 'test_mode_1gb' : 'full_mode_10gb',
        dry_run: settings.dryRunOnly,
        provider_mode: settings.providerMode,
        runOutcome: 'error',
        summary: `Failed to probe local video file ${file.name}: ${msg}`,
        details: { file_name: file.name, file_size_bytes: file.size },
      });
    }
  }

  function handleExportCutlist(batch: boolean) {
    if (!job) return;
    const targetCandidates = batch
      ? job.candidates.filter((c) => c.status === 'selected')
      : activeCandidate
      ? [activeCandidate]
      : [];

    const payload = {
      cutbench_export_version: '1.0',
      dry_run_manifest: true,
      source_name: job.source_name,
      source_size_bytes: job.source_size_bytes,
      mode: job.test_mode_active ? 'test_mode_1gb' : 'full_mode_10gb',
      export_scope: batch ? 'batch_all_selected' : 'single_clip',
      clips: targetCandidates.map((cand) => ({
        candidate_id: cand.id,
        start_sec: cand.start_sec,
        end_sec: cand.end_sec,
        duration_sec: cand.duration_sec,
        score: cand.score,
        narrative_family: cand.narrative_primary_family,
        estimated_clip_bytes: cand.estimated_clip_bytes,
        export_strategy: cand.export_strategy,
        titles: job.clip_content
          .filter((cc) => cc.candidate_id === cand.id)
          .map((cc) => ({ type: cc.content_type, text: cc.text, generator: cc.generator })),
      })),
    };

    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${job.source_name.replace(/\.[^.]+$/, '')}_${batch ? 'batch' : 'single'}_cutlist.json`;
    a.click();
    URL.revokeObjectURL(url);
  }

  async function handleRunLiveServerAnalysis() {
    if (!job) return;
    setLiveError(null);
    setLiveStatus(null);
    setIsRunningLiveAi(true);
    try {
      const selected = job.candidates.filter((c) => c.status === 'selected');
      const res = await fetch('/api/analyze-candidates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          testMode: settings.isTestMode,
          dryRun: settings.dryRunOnly,
          providerMode: settings.providerMode,
          sourceSizeBytes: job.source_size_bytes,
          presetName: activePreset.name,
          narrativePromptStyle: activePreset.ai_settings.narrative_prompt_style,
          titleTemplates: activePreset.title_templates,
          customEndpoint:
            settings.providerMode === 'custom_provider'
              ? {
                  baseUrl: settings.customBaseUrl,
                  model: settings.customModel,
                  apiKey: customApiKey,
                }
              : undefined,
          candidates: selected.map((c) => ({
            id: c.id,
            start_sec: c.start_sec,
            end_sec: c.end_sec,
            heuristic_score: c.heuristic_score,
            loudness_db: c.loudness_db,
            face_presence_ratio: c.face_presence_ratio,
          })),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Server returned HTTP ${res.status}`);
      }

      const incomingTitles = Array.isArray(data.clip_content) ? data.clip_content : [];
      const updatedContent = [
        ...job.clip_content.filter((c) => c.content_type !== 'title'),
        ...incomingTitles.map(
          (item: { candidate_id: string; text: string; generator: string }, i: number) => ({
            id: `${job.id}_live_title_${i}`,
            candidate_id: item.candidate_id,
            job_id: job.id,
            content_type: 'title' as const,
            text: item.text,
            generator: item.generator,
          })
        ),
      ];

      onUpdateJob({
        ...job,
        narrative_status: data.narrative_status ?? job.narrative_status,
        narrative_fallback_reason: data.narrative_fallback_reason ?? null,
        tokens_in: data.tokens?.input ?? 0,
        tokens_out: data.tokens?.output ?? 0,
        clip_content: updatedContent,
      });

      setLiveStatus(
        settings.dryRunOnly
          ? `Server dry-run endpoint verified (${data.candidatesAnalyzed} candidates · 0 tokens used).`
          : `Live analysis completed (${data.candidatesAnalyzed} candidates · ${(data.tokens?.input ?? 0) + (data.tokens?.output ?? 0)} tokens).`
      );
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : 'Request failed.');
    } finally {
      setIsRunningLiveAi(false);
    }
  }

  if (!job) {
    return (
      <div className="rounded-lg border border-slate-800 bg-[#111827] p-12 text-center space-y-4">
        <Film className="h-8 w-8 text-slate-500 mx-auto" />
        <div className="space-y-1">
          <h2 className="text-base font-semibold text-slate-100">No Active Job Selected</h2>
          <p className="text-sm text-slate-400 max-w-md mx-auto">
            Run a zero-file 10 GB dry run in the lab or select a job from the left queue to inspect its timeline, transcript segments, and generated clip titles.
          </p>
        </div>
        <button
          type="button"
          onClick={onSwitchToLab}
          className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-sm font-semibold text-white hover:bg-blue-500 cursor-pointer"
        >
          <Play className="h-4 w-4" />
          <span>Go to Dry Run Lab</span>
        </button>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Optional Local File Gate Warning */}
      {fileGateWarning && (
        <div className="flex flex-col gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex items-start gap-2.5 text-sm text-amber-100">
            <AlertTriangle className="h-4 w-4 text-amber-400 mt-0.5 shrink-0" />
            <span>{fileGateWarning.message}</span>
          </div>
          {fileGateWarning.canUnlock && (
            <button
              type="button"
              onClick={async () => {
                const fileToRetry = fileGateWarning.file;
                setFileGateWarning(null);
                onDisableTestMode();
                await handleFileSelect(fileToRetry, false);
              }}
              className="inline-flex items-center gap-2 rounded-md bg-amber-400 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-300 whitespace-nowrap shrink-0 cursor-pointer"
            >
              <LockOpen className="h-3.5 w-3.5" />
              <span>Disable Test Mode &amp; Load</span>
            </button>
          )}
        </div>
      )}

      {liveError && (
        <div className="rounded-lg border border-red-500/40 bg-red-500/10 px-4 py-3 text-sm text-red-200">
          {liveError}
        </div>
      )}

      {liveStatus && (
        <div className="flex items-center gap-2 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-4 py-3 text-sm text-emerald-200">
          <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
          <span>{liveStatus}</span>
        </div>
      )}

      {/* Top Action Bar for Job */}
      <div className="flex flex-wrap items-center justify-between gap-4 rounded-lg border border-slate-800 bg-[#111827] px-6 py-4">
        <div className="min-w-0">
          <h2 className="text-base font-semibold text-slate-100 truncate">{job.source_name}</h2>
          <div className="mt-1 text-xs text-slate-400 tabular-nums">
            {formatBytes(job.source_size_bytes)} · {formatTimestamp(job.source_duration_sec)} · {job.source_resolution} · {job.is_virtual_dry_run ? 'Virtual Dry Run' : 'Local File (Streamed)'} · {job.tokens_in + job.tokens_out} tokens
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2.5">
          <input
            ref={fileInputRef}
            type="file"
            accept="video/mp4,video/webm,video/x-matroska,.mp4,.mkv,.webm"
            className="hidden"
            onChange={(e) => handleFileSelect(e.target.files?.[0] ?? null)}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-md border border-slate-700 bg-slate-800/80 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileVideo className="h-3.5 w-3.5" />
            <span>Probe Local Video ({limits.maxFileSizeLabel})</span>
          </button>

          <button
            type="button"
            onClick={handleRunLiveServerAnalysis}
            disabled={isRunningLiveAi}
            className="inline-flex items-center gap-2 rounded-md border border-slate-700 bg-slate-800/80 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Sparkles className="h-3.5 w-3.5 text-blue-400" />
            <span>
              {isRunningLiveAi
                ? 'Running...'
                : settings.dryRunOnly
                ? 'Verify Server Dry Run (0 Tokens)'
                : 'Run Provider Analysis'}
            </span>
          </button>

          <button
            type="button"
            onClick={() => handleExportCutlist(false)}
            disabled={!activeCandidate}
            className="inline-flex items-center gap-2 rounded-md border border-slate-700 bg-slate-800/80 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-40 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            <span>Export Single</span>
          </button>

          <button
            type="button"
            onClick={() => handleExportCutlist(true)}
            disabled={!limits.allowBatchExport}
            title={
              limits.allowBatchExport
                ? 'Download batch cutlist for all selected highlights'
                : 'Batch export is unlocked when Test Mode is disabled (Full Mode 10 GB)'
            }
            className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Download className="h-3.5 w-3.5" />
            <span>{limits.allowBatchExport ? 'Batch Export' : 'Batch Export (Full Mode)'}</span>
          </button>
        </div>
      </div>

      {/* Main Split: Player + Timeline on Left, Candidate Inspector on Right */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <div className="xl:col-span-7 space-y-6">
          {/* Preview Viewport */}
          <div className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
            {localPreviewUrl && !job.is_virtual_dry_run ? (
              <video
                src={localPreviewUrl}
                controls
                className="aspect-video w-full bg-black"
              />
            ) : (
              <div className="aspect-video w-full bg-[#090D14] flex flex-col justify-between p-6 border-b border-slate-800">
                <div className="flex items-center justify-between text-xs text-slate-400 font-mono tabular-nums">
                  <span>VIRTUAL STREAM VIEWPORT · ZERO DISK ALLOCATION</span>
                  <span>{job.source_resolution}</span>
                </div>
                <div className="my-auto text-center space-y-2 py-6">
                  <div className="text-lg font-display font-semibold text-slate-100">
                    {activeCandidate
                      ? `${activeCandidate.narrative_primary_family} · ${formatTimestamp(activeCandidate.start_sec)} – ${formatTimestamp(activeCandidate.end_sec)}`
                      : job.source_name}
                  </div>
                  <p className="text-xs text-slate-400 max-w-md mx-auto">
                    Dry Run mode validates 64-bit streaming chunks and candidate scoring without loading or uploading video media. Use “Probe Local Video” above to preview an actual file via URL.createObjectURL.
                  </p>
                </div>
                <div className="flex items-center justify-between text-xs text-slate-500 font-mono tabular-nums">
                  <span>BlobSource Slice: {job.stream_slice_size_mb} MB × {job.stream_slice_count.toLocaleString()}</span>
                  <span>Peak Heap: {job.peak_heap_mb} MB</span>
                </div>
              </div>
            )}

            {/* Loudness Spike Timeline & Candidate Markers */}
            <div className="p-5 space-y-3">
              <div className="flex items-center justify-between text-xs text-slate-400">
                <span className="font-medium text-slate-200">
                  Streaming Loudness Profile &amp; Candidate Markers
                </span>
                <span className="font-mono tabular-nums">
                  00:00 — {formatTimestamp(job.source_duration_sec)}
                </span>
              </div>

              {/* Loudness bars */}
              <div className="h-16 w-full flex items-end gap-[2px] rounded bg-[#0B0F17] p-2 border border-slate-800/80">
                {job.loudness_profile.map((bucket) => {
                  const normalized = Math.max(12, Math.min(100, ((bucket.rmsDb + 32) / 30) * 100));
                  return (
                    <div
                      key={bucket.minute}
                      title={`Minute ${bucket.minute}: ${bucket.rmsDb} dBFS`}
                      className={`flex-1 rounded-t-xs transition-opacity ${
                        bucket.isSpike ? 'bg-amber-400' : 'bg-slate-600/70'
                      }`}
                      style={{ height: `${normalized}%` }}
                    />
                  );
                })}
              </div>

              {/* Candidate Marker Track */}
              <div className="relative h-7 w-full rounded bg-[#0B0F17] border border-slate-800/80">
                {job.candidates.map((cand) => {
                  const leftPct = (cand.start_sec / Math.max(1, job.source_duration_sec)) * 100;
                  const widthPct = Math.max(
                    1.6,
                    ((cand.end_sec - cand.start_sec) / Math.max(1, job.source_duration_sec)) * 100
                  );
                  const isActive = activeCandidate?.id === cand.id;
                  const isCapped = cand.status === 'capped_by_test_mode';
                  return (
                    <button
                      key={cand.id}
                      type="button"
                      onClick={() => setSelectedCandidateId(cand.id)}
                      title={`${cand.narrative_primary_family} (${formatTimestamp(cand.start_sec)}) · Score ${cand.score}`}
                      style={{ left: `${Math.min(98, leftPct)}%`, width: `${widthPct}%` }}
                      className={`absolute top-1 bottom-1 rounded-xs transition-colors cursor-pointer ${
                        isActive
                          ? 'bg-blue-400 ring-1 ring-white'
                          : isCapped
                          ? 'bg-slate-700 hover:bg-slate-600'
                          : 'bg-blue-600/80 hover:bg-blue-500'
                      }`}
                    />
                  );
                })}
              </div>
            </div>
          </div>

          {/* Candidate Queue Table */}
          <div className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
              <h3 className="text-sm font-semibold text-slate-100">
                Highlight Candidates ({filteredCandidates.length})
              </h3>
              <div className="flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B0F17] p-1">
                {(['selected', 'capped', 'all'] as const).map((tab) => (
                  <button
                    key={tab}
                    type="button"
                    onClick={() => setFilterMode(tab)}
                    className={`rounded px-2.5 py-1 text-xs font-medium transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                      filterMode === tab
                        ? 'bg-slate-800 text-slate-100'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {tab === 'selected' ? 'Active' : tab === 'capped' ? 'Pruned by Cap' : 'All'}
                  </button>
                ))}
              </div>
            </div>

            <div className="max-h-72 overflow-y-auto divide-y divide-slate-800/80">
              {filteredCandidates.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  No candidates match this filter under the active {limits.modeLabel} cap.
                </div>
              ) : (
                filteredCandidates.map((cand) => {
                  const isActive = activeCandidate?.id === cand.id;
                  return (
                    <button
                      key={cand.id}
                      type="button"
                      onClick={() => setSelectedCandidateId(cand.id)}
                      className={`w-full px-5 py-3 text-left flex items-center justify-between gap-4 transition-colors cursor-pointer ${
                        isActive ? 'bg-blue-500/12' : 'hover:bg-slate-800/30'
                      }`}
                    >
                      <div className="min-w-0">
                        <div className="text-sm font-medium text-slate-100 truncate">
                          {cand.narrative_primary_family}
                        </div>
                        <div className="mt-0.5 text-xs text-slate-400 font-mono tabular-nums">
                          {formatTimestamp(cand.start_sec)} – {formatTimestamp(cand.end_sec)} · {cand.duration_sec}s · Est. {formatBytes(cand.estimated_clip_bytes)}
                        </div>
                      </div>
                      <div className="text-right shrink-0">
                        <div className="font-mono text-sm font-semibold text-slate-100 tabular-nums">
                          {cand.score.toFixed(1)}
                        </div>
                        <div className="text-xs text-slate-500">
                          {cand.status === 'capped_by_test_mode' ? 'Pruned' : cand.export_strategy === 'workerfs_stream_copy' ? 'WORKERFS' : 'WebCodecs'}
                        </div>
                      </div>
                    </button>
                  );
                })
              )}
            </div>
          </div>
        </div>

        {/* Right Column: Candidate Inspector, Generated Titles, Transcript */}
        <div className="xl:col-span-5 space-y-6">
          {activeCandidate && (
            <section className="rounded-lg border border-slate-800 bg-[#111827] p-6 space-y-5">
              <div className="border-b border-slate-800 pb-4">
                <div className="text-xs text-slate-400 font-mono tabular-nums">
                  {activeCandidate.id} · {formatTimestamp(activeCandidate.start_sec)} – {formatTimestamp(activeCandidate.end_sec)}
                </div>
                <h3 className="mt-1 text-base font-semibold text-slate-100">
                  {activeCandidate.narrative_primary_family}
                </h3>
                <div className="mt-1 text-xs text-slate-400">
                  Tags: {activeCandidate.tags.join(' · ')}
                </div>
              </div>

              <div className="grid grid-cols-3 gap-4 border-b border-slate-800 pb-4 font-mono tabular-nums">
                <div>
                  <div className="text-xs font-sans text-slate-400">Hook</div>
                  <div className="mt-0.5 text-base font-semibold text-slate-100">
                    {activeCandidate.hook_strength.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-xs font-sans text-slate-400">Payoff</div>
                  <div className="mt-0.5 text-base font-semibold text-slate-100">
                    {activeCandidate.payoff_strength.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div className="text-xs font-sans text-slate-400">Reaction</div>
                  <div className="mt-0.5 text-base font-semibold text-slate-100">
                    {activeCandidate.reaction_strength.toFixed(2)}
                  </div>
                </div>
              </div>

              {/* Clip Content (Titles / Captions) */}
              <div className="space-y-3">
                <div className="text-xs font-semibold text-slate-300">
                  Generated Clip Content
                </div>
                {activeClipContent.length > 0 ? (
                  <div className="space-y-3">
                    {activeClipContent.map((content) => (
                      <div key={content.id} className="space-y-1 border-b border-slate-800/70 pb-3 last:border-b-0 last:pb-0">
                        <div className="text-xs text-slate-400">
                          {content.content_type === 'title' ? 'Title' : 'Caption'} ·{' '}
                          <span className="font-mono text-slate-500">{content.generator}</span>
                        </div>
                        <div className="text-sm text-slate-100 font-medium">
                          {content.text}
                        </div>
                      </div>
                    ))}
                  </div>
                ) : (
                  <p className="text-xs text-slate-500">
                    This candidate was pruned by the {limits.modeLabel} cap ({limits.maxCandidatesToAnalyze} max). Disable Test Mode to include up to 25 candidates.
                  </p>
                )}
              </div>
            </section>
          )}

          {/* Transcript Segments */}
          <section className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
            <div className="border-b border-slate-800 px-6 py-4">
              <h3 className="text-sm font-semibold text-slate-100">
                Transcript Segments ({job.transcript_segments.length})
              </h3>
              <p className="text-xs text-slate-400 mt-0.5">
                Time-aligned segments stored in IndexedDB matching the SQLite schema.
              </p>
            </div>
            <div className="max-h-72 overflow-y-auto divide-y divide-slate-800/80">
              {job.transcript_segments.map((seg) => (
                <div key={seg.id} className="px-6 py-3 space-y-1">
                  <div className="flex items-center justify-between text-xs font-mono text-slate-400 tabular-nums">
                    <span>
                      #{seg.seq} · {formatTimestamp(seg.start_sec)} – {formatTimestamp(seg.end_sec)}
                    </span>
                    <span>conf {Math.round(seg.confidence * 100)}%</span>
                  </div>
                  <p className="text-sm text-slate-200">{seg.text}</p>
                </div>
              ))}
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
