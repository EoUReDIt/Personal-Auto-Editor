import { useMemo, useRef, useState } from 'react';
import {
  Scissors,
  Film,
  FileVideo,
  AlertTriangle,
  LockOpen,
  Play,
  Sparkles,
  CheckCircle2,
  RefreshCw,
  Wand2,
  Layers,
  Save,
  Upload,
} from 'lucide-react';
import {
  evaluateFileSizeGate,
  formatBytes,
  formatTimestamp,
  getFeatureLimits,
} from '../config/featureLimits';
import { estimateClipBytes } from '../engine/mediaProcessor';
import { getFramingTemplate, triggerBlobDownload, type VideoExportOptions } from '../engine/videoExporter';
import {
  computeTotalDuration,
  fitCandidatesToTarget,
} from '../engine/highlightPolicy';
import { refineCandidateEdgesFromFile } from '../engine/edgeSnapping';
import { generateEditSeedPool, type EditSeedId } from '../engine/seedPoolGenerator';
import { recordClientRunLog } from '../utils/runLogClient';
import { VideoExportStudio } from './VideoExportStudio';
import type {
  ClipCandidate,
  CutBenchSettings,
  DryRunJobRecord,
  PresetConfig,
} from '../types/cutbench';

interface JobWorkspaceProps {
  job: DryRunJobRecord | null;
  sourceFile: File | null;
  sourcePreviewUrl: string | null;
  settings: CutBenchSettings;
  activePreset: PresetConfig;
  customApiKey: string;
  onRunRealFileDryRun: (file: File, overrideTestMode?: boolean) => Promise<string | null>;
  onReanalyzeWithPreset: () => Promise<void>;
  onDisableTestMode: () => void;
  onUpdateJob: (job: DryRunJobRecord) => void;
  onSwitchToLab: () => void;
}

export function JobWorkspace({
  job,
  sourceFile,
  sourcePreviewUrl,
  settings,
  activePreset,
  customApiKey,
  onRunRealFileDryRun,
  onReanalyzeWithPreset,
  onDisableTestMode,
  onUpdateJob,
  onSwitchToLab,
}: JobWorkspaceProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const sessionInputRef = useRef<HTMLInputElement | null>(null);
  const playerVideoRef = useRef<HTMLVideoElement | null>(null);
  const exportStudioRef = useRef<HTMLDivElement | null>(null);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [filterMode, setFilterMode] = useState<'all' | 'selected' | 'capped'>('selected');
  const [fileGateWarning, setFileGateWarning] = useState<{
    file: File;
    message: string;
    canUnlock: boolean;
  } | null>(null);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [isRunningLiveAi, setIsRunningLiveAi] = useState<boolean>(false);
  const [isSnappingEdges, setIsSnappingEdges] = useState<boolean>(false);
  const [targetDurationSec, setTargetDurationSec] = useState<number>(
    job?.session_state?.targetDurationSec ?? 90
  );

  const limits = useMemo(() => getFeatureLimits(settings.isTestMode), [settings.isTestMode]);

  // 4-Seed Variation Pool (0 extra AI cost, deduplicated at similarity > 0.88)
  const seedVariations = useMemo(() => {
    if (!job || job.candidates.length === 0) return [];
    return generateEditSeedPool(job.candidates, job.source_duration_sec);
  }, [job?.id, job?.source_duration_sec, job?.candidates.length]);

  const activeSeedId: EditSeedId = job?.session_state?.activeSeedId ?? 'balanced';

  const selectedTotalDurationSec = useMemo(() => {
    if (!job) return 0;
    return computeTotalDuration(job.candidates.filter((c) => c.status === 'selected'));
  }, [job?.candidates]);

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
        mode: effectiveTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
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
      await onRunRealFileDryRun(file, effectiveTestMode);
      setLiveStatus(`Loaded "${file.name}" (${formatBytes(file.size)}) for real video cutting & export.`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unable to probe selected file.';
      setLiveError(msg);
      void recordClientRunLog({
        category: 'local_file_probe',
        level: 'error',
        mode: effectiveTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
        dry_run: settings.dryRunOnly,
        provider_mode: settings.providerMode,
        runOutcome: 'error',
        summary: `Failed to probe local video file ${file.name}: ${msg}`,
        details: { file_name: file.name, file_size_bytes: file.size },
      });
    }
  }

  function handleSelectCandidate(cand: ClipCandidate) {
    setSelectedCandidateId(cand.id);
    if (playerVideoRef.current && sourcePreviewUrl) {
      playerVideoRef.current.currentTime = Math.max(0, cand.start_sec);
    }
  }

  function handleUpdateCandidateTiming(candidateId: string, startSec: number, endSec: number) {
    if (!job) return;
    const durationSec = Math.max(1, endSec - startSec);
    const updatedCandidates = job.candidates.map((cand) => {
      if (cand.id !== candidateId) return cand;
      return {
        ...cand,
        start_sec: startSec,
        end_sec: endSec,
        duration_sec: durationSec,
        estimated_clip_bytes: estimateClipBytes(
          job.source_size_bytes,
          job.source_duration_sec,
          durationSec
        ),
      };
    });
    onUpdateJob({
      ...job,
      candidates: updatedCandidates,
    });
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
      mode: job.test_mode_active ? 'test_mode_1gb' : 'full_mode_50gb',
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

  function handlePersistExportOptions(opts: VideoExportOptions) {
    if (!job) return;
    const prevSerialized = JSON.stringify(job.session_state?.exportOptions ?? null);
    const nextSerialized = JSON.stringify(opts);
    if (prevSerialized === nextSerialized) return;
    onUpdateJob({
      ...job,
      session_state: {
        ...(job.session_state ?? {}),
        exportOptions: opts as unknown as Record<string, unknown>,
        updatedAt: new Date().toISOString(),
      },
    });
  }

  function handleFitTargetDuration(requestedSec: number) {
    if (!job) return;
    setTargetDurationSec(requestedSec);
    const selected = job.candidates.filter((c) => c.status === 'selected');
    const isFast = activePreset.cutting_rules.pacing_profile === 'fast_paced';
    const fitted = fitCandidatesToTarget(
      selected,
      requestedSec,
      job.source_duration_sec,
      isFast
    );
    const fittedMap = new Map(fitted.items.map((c) => [c.id, c]));
    const updatedCandidates = job.candidates.map((c) => {
      if (c.status !== 'selected') return c;
      const kept = fittedMap.get(c.id);
      if (!kept) {
        return { ...c, status: 'capped_by_test_mode' as const };
      }
      return {
        ...kept,
        estimated_clip_bytes: estimateClipBytes(
          job.source_size_bytes,
          job.source_duration_sec,
          kept.duration_sec
        ),
      };
    });

    onUpdateJob({
      ...job,
      candidates: updatedCandidates,
      session_state: {
        ...(job.session_state ?? {}),
        targetDurationSec: requestedSec,
        updatedAt: new Date().toISOString(),
      },
    });
    setLiveStatus(
      `Fitted ${fitted.items.length} clips to ${fitted.totalDurationSec}s (target ${fitted.effectiveTargetSec}s ±5%: ${fitted.lowerBoundSec}s–${fitted.upperBoundSec}s).`
    );
  }

  function handleApplySeed(seedId: EditSeedId) {
    if (!job) return;
    const seed = seedVariations.find((s) => s.id === seedId);
    if (!seed) return;
    const seedIds = new Set(seed.candidates.map((c) => c.id));
    const others = job.candidates
      .filter((c) => !seedIds.has(c.id))
      .map((c) => ({ ...c, status: 'capped_by_test_mode' as const }));
    const nextCandidates = [
      ...seed.candidates.map((c) => ({
        ...c,
        status: 'selected' as const,
        estimated_clip_bytes: estimateClipBytes(
          job.source_size_bytes,
          job.source_duration_sec,
          c.duration_sec
        ),
      })),
      ...others,
    ];
    onUpdateJob({
      ...job,
      candidates: nextCandidates,
      session_state: {
        ...(job.session_state ?? {}),
        activeSeedId: seedId,
        updatedAt: new Date().toISOString(),
      },
    });
    setSelectedCandidateId(seed.candidates[0]?.id ?? null);
    setLiveStatus(
      `Switched to ${seed.label} (${seed.candidates.length} clips · ${seed.totalDurationSec}s · 0 AI tokens).`
    );
  }

  async function handleSnapCutEdges() {
    if (!job || !sourceFile) {
      setLiveError('Load a local video file first so visual shot-boundary and speech-safe audio snapping can scan real frames.');
      return;
    }
    setLiveError(null);
    setIsSnappingEdges(true);
    try {
      const enableSpeech =
        activePreset.cutting_rules.pacing_profile === 'story_rpg' ||
        activePreset.cutting_rules.pacing_profile === 'talking_head' ||
        activePreset.cutting_rules.pacing_profile === 'balanced';

      const summary = await refineCandidateEdgesFromFile({
        sourceFile,
        candidates: job.candidates,
        sourceDurationSec: job.source_duration_sec,
        effectiveTargetSec: targetDurationSec,
        enableSpeechSnap: enableSpeech,
        onProgress: (msg) => setLiveStatus(msg),
      });

      const snapNote = `Edge Snap: ${summary.visualSnapsApplied} visual shot snaps, ${summary.audioSnapsApplied} speech-safe snaps, ${summary.revertedByGuardrail} reverted by ±5% guardrail${summary.audioSkippedReason ? ` (${summary.audioSkippedReason})` : ''}.`;

      onUpdateJob({
        ...job,
        candidates: summary.candidates,
        session_state: {
          ...(job.session_state ?? {}),
          audioExcitementPeaks:
            summary.excitementPeaks.length > 0
              ? summary.excitementPeaks
              : job.session_state?.audioExcitementPeaks,
          lastSnapSummary: snapNote,
          updatedAt: new Date().toISOString(),
        },
      });
      setLiveStatus(snapNote);
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : 'Edge snapping failed.');
    } finally {
      setIsSnappingEdges(false);
    }
  }

  function handleExportSessionProject() {
    if (!job) return;
    const payload = {
      schema: 'personal-auto-editor-session/v1',
      exportedAt: new Date().toISOString(),
      job,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
    const stem = job.source_name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
    triggerBlobDownload(blob, `${stem}.cutbench-session.json`);
    setLiveStatus(`Saved full editing session (${stem}.cutbench-session.json) including trims, seeds & export presets.`);
  }

  async function handleImportSessionProject(file: File | null) {
    if (!file) return;
    setLiveError(null);
    try {
      const text = await file.text();
      const parsed = JSON.parse(text) as { schema?: string; job?: DryRunJobRecord };
      if (!parsed.job || !parsed.job.id || !Array.isArray(parsed.job.candidates)) {
        throw new Error('Invalid session file: expected a Personal Auto Editor .cutbench-session.json export.');
      }
      onUpdateJob(parsed.job);
      if (parsed.job.session_state?.targetDurationSec) {
        setTargetDurationSec(parsed.job.session_state.targetDurationSec);
      }
      setLiveStatus(`Restored editing session "${parsed.job.source_name}" (${parsed.job.candidates.length} candidates).`);
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : 'Failed to import session JSON.');
    }
  }

  async function handleRunLiveServerAnalysis() {
    if (!job) return;
    setLiveError(null);
    setLiveStatus(null);
    setIsRunningLiveAi(true);
    try {
      const selected = job.candidates.filter((c) => c.status === 'selected');
      // ISS-005: Feed real decoded audio excitement peaks (or loudness profile spikes) into AI prompt
      const audioExcitementPeaks =
        job.session_state?.audioExcitementPeaks &&
        job.session_state.audioExcitementPeaks.length > 0
          ? job.session_state.audioExcitementPeaks
          : job.loudness_profile
              .filter((b) => b.isSpike)
              .map((b) => ({
                sec: b.minute * 60,
                rmsDb: b.rmsDb,
                relativeSpikeDb: Number((b.rmsDb + 20).toFixed(1)),
              }));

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
          cuttingRules: activePreset.cutting_rules,
          framingTemplateId: activePreset.cutting_rules.recommended_framing_template,
          framingGuidance: getFramingTemplate(
            activePreset.cutting_rules.recommended_framing_template
          ).aiCropGuidance,
          audioExcitementPeaks,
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
      const cropHintByCandidate = new Map<
        string,
        {
          cropPosition?: 'top' | 'center' | 'bottom';
          horizontalPosition?: 'left' | 'center' | 'right';
        }
      >();
      incomingTitles.forEach(
        (item: {
          candidate_id: string;
          cropPosition?: 'top' | 'center' | 'bottom';
          horizontalPosition?: 'left' | 'center' | 'right';
        }) => {
          if (item.cropPosition || item.horizontalPosition) {
            cropHintByCandidate.set(item.candidate_id, {
              cropPosition: item.cropPosition,
              horizontalPosition: item.horizontalPosition,
            });
          }
        }
      );

      const updatedCandidates = job.candidates.map((cand) => {
        const hint = cropHintByCandidate.get(cand.id);
        if (!hint) return cand;
        return {
          ...cand,
          crop_position: hint.cropPosition ?? cand.crop_position,
          horizontal_position: hint.horizontalPosition ?? cand.horizontal_position,
        };
      });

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
        candidates: updatedCandidates,
        clip_content: updatedContent,
      });

      setLiveStatus(
        settings.dryRunOnly
          ? `Server dry-run endpoint verified (${data.candidatesAnalyzed} candidates · 0 tokens used).`
          : `Live analysis completed (${data.candidatesAnalyzed} candidates · ${(data.tokens?.input ?? 0) + (data.tokens?.output ?? 0)} tokens${data.parseTier ? ` · ${data.parseTier}` : ''}).`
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
            Load a local video file or run a zero-file 50 GB dry run in the lab to inspect highlights, adjust trim boundaries, and export cut videos.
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
            accept="video/mp4,video/webm,video/quicktime,video/x-matroska,.mp4,.mkv,.webm,.mov"
            className="hidden"
            onChange={(e) => {
              void handleFileSelect(e.target.files?.[0] ?? null);
              e.target.value = '';
            }}
          />
          <button
            type="button"
            onClick={() => fileInputRef.current?.click()}
            className="inline-flex items-center gap-2 rounded-md border border-slate-700 bg-slate-800/80 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileVideo className="h-3.5 w-3.5" />
            <span>{sourceFile ? 'Change Video File' : `Load Local Video (${limits.maxFileSizeLabel})`}</span>
          </button>

          <button
            type="button"
            onClick={() => {
              void onReanalyzeWithPreset();
              setLiveStatus(`Re-scored highlights using preset "${activePreset.display_name}".`);
            }}
            className="inline-flex items-center gap-2 rounded-md border border-slate-700 bg-slate-800/80 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5 text-slate-300" />
            <span>Re-Score ({activePreset.display_name})</span>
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
                : 'Run AI Provider Analysis'}
            </span>
          </button>

          <button
            type="button"
            onClick={() =>
              exportStudioRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' })
            }
            className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-500 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Scissors className="h-3.5 w-3.5" />
            <span>Cut &amp; Export Video</span>
          </button>
        </div>
      </div>

      {/* Pipeline Refinement Bar: 4-Seed Variations, Target ±5% Guardrail, Shot/Speech Snapping & Session Save/Load */}
      <section className="rounded-lg border border-slate-800 bg-[#111827] px-6 py-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Layers className="h-4 w-4 text-blue-400" />
            <h3 className="text-sm font-semibold text-slate-100">
              Edit Variations, Target-Length Guardrail (±5%) &amp; Edge Snapping
            </h3>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={sessionInputRef}
              type="file"
              accept="application/json,.json"
              className="hidden"
              onChange={(e) => {
                void handleImportSessionProject(e.target.files?.[0] ?? null);
                e.target.value = '';
              }}
            />
            <button
              type="button"
              onClick={handleExportSessionProject}
              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer"
            >
              <Save className="h-3.5 w-3.5 text-blue-400" />
              <span>Save Session</span>
            </button>
            <button
              type="button"
              onClick={() => sessionInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer"
            >
              <Upload className="h-3.5 w-3.5 text-slate-300" />
              <span>Load Session</span>
            </button>
          </div>
        </div>

        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          {/* 4-Seed Variation Pool Switcher */}
          <div className="lg:col-span-7 space-y-2">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-300">
                Edit Seed Pool ({seedVariations.length} unique · 0 extra AI calls)
              </span>
              <span className="font-mono text-[11px] text-slate-400 tabular-nums">
                Active total: {selectedTotalDurationSec}s
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-4">
              {seedVariations.map((seed) => {
                const isActive = activeSeedId === seed.id;
                return (
                  <button
                    key={seed.id}
                    type="button"
                    onClick={() => handleApplySeed(seed.id)}
                    title={seed.description}
                    className={`rounded-md border px-2.5 py-2 text-left transition-colors cursor-pointer ${
                      isActive
                        ? 'border-blue-500 bg-blue-500/15 text-slate-100'
                        : 'border-slate-800 bg-[#0B0F17] text-slate-300 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold truncate">{seed.label.replace(/^Seed \d+ · /, '')}</div>
                    <div className="mt-0.5 font-mono text-[11px] text-slate-400 tabular-nums">
                      {seed.candidates.length} cuts · {seed.totalDurationSec}s
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Target-Length Guardrail + Visual/Speech Edge Snapper */}
          <div className="lg:col-span-5 flex flex-col justify-between gap-2.5 rounded-md border border-slate-800 bg-[#0B0F17] p-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-medium text-slate-300">
                Target Reel Length (±5%)
              </label>
              <div className="flex items-center gap-1.5">
                <select
                  value={targetDurationSec}
                  onChange={(e) => setTargetDurationSec(Number(e.target.value))}
                  className="rounded border border-slate-700 bg-[#111827] px-2 py-1 font-mono text-xs text-slate-100"
                >
                  <option value={30}>30s Short</option>
                  <option value={60}>60s Reel</option>
                  <option value={90}>90s Highlight</option>
                  <option value={120}>120s Recap</option>
                  <option value={180}>180s Mini-VOD</option>
                </select>
                <button
                  type="button"
                  onClick={() => handleFitTargetDuration(targetDurationSec)}
                  className="rounded border border-blue-500/40 bg-blue-500/15 px-2.5 py-1 text-xs font-medium text-blue-100 hover:bg-blue-500/25 cursor-pointer"
                >
                  Fit ±5%
                </button>
              </div>
            </div>

            <div className="flex items-center justify-between gap-2 border-t border-slate-800/80 pt-2">
              <span className="text-[11px] text-slate-400">
                Visual shot-cut → Speech-safe silence → ±5% rollback
              </span>
              <button
                type="button"
                disabled={!sourceFile || isSnappingEdges}
                onClick={handleSnapCutEdges}
                title={
                  sourceFile
                    ? 'Scan ±1.5s cut edges for hard visual cuts & speech silence gaps'
                    : 'Load a real local video file to run shot & speech edge snapping'
                }
                className="inline-flex items-center gap-1.5 rounded bg-slate-800 border border-slate-700 px-2.5 py-1 text-xs font-medium text-slate-100 hover:bg-slate-700 disabled:opacity-40 cursor-pointer whitespace-nowrap shrink-0"
              >
                <Wand2 className="h-3.5 w-3.5 text-blue-400" />
                <span>{isSnappingEdges ? 'Snapping...' : 'Snap Edges'}</span>
              </button>
            </div>
          </div>
        </div>
      </section>

      {/* Real Video Auto-Cutter & Aspect-Ratio Export Studio */}
      <div ref={exportStudioRef}>
        <VideoExportStudio
          job={job}
          activeCandidate={activeCandidate}
          activePreset={activePreset}
          sourceFile={sourceFile}
          sourcePreviewUrl={sourcePreviewUrl}
          allowBatchExport={limits.allowBatchExport}
          maxFileSizeLabel={limits.maxFileSizeLabel}
          settings={settings}
          onPickLocalFile={() => fileInputRef.current?.click()}
          onUpdateCandidateTiming={handleUpdateCandidateTiming}
          onPersistExportOptions={handlePersistExportOptions}
          onExportCutlistJson={handleExportCutlist}
        />
      </div>

      {/* Main Split: Player + Timeline on Left, Candidate Inspector on Right */}
      <div className="grid grid-cols-1 gap-6 xl:grid-cols-12">
        <div className="xl:col-span-7 space-y-6">
          {/* Preview Viewport */}
          <div className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
            {sourcePreviewUrl && !job.is_virtual_dry_run ? (
              <video
                ref={playerVideoRef}
                src={sourcePreviewUrl}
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
                    Dry Run mode validates 64-bit streaming chunks and candidate scoring without loading video media. Click “Load Local Video” above to preview, cut, reframe, caption, and export real video clips.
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
                      onClick={() => handleSelectCandidate(cand)}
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
                      onClick={() => handleSelectCandidate(cand)}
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
