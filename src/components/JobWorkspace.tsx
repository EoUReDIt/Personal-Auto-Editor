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
  ArrowUp,
  ArrowDown,
  ChevronDown,
  ChevronUp,
  Sliders,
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
  resolveCandidateOverlaps,
} from '../engine/highlightPolicy';
import { refineCandidateEdgesFromFile } from '../engine/edgeSnapping';
import {
  detectBrowserGpuSummary,
  extractCandidateKeyframes,
  type ExtractedVisionKeyframe,
} from '../engine/keyframeExtractor';
import { generateEditSeedPool, type EditSeedId } from '../engine/seedPoolGenerator';
import {
  applyAiOrganizationToCandidates,
  type ParsedClipContentItem,
} from '../engine/aiResponseParser';
import { runClusterDirector } from '../engine/clusterDirector';
import {
  analyzeDialogueMetrics,
  extractCandidateDialogueWavSlices,
  sanitizeCaptionText,
} from '../engine/dialogueCaptionEngine';
import { recordClientRunLog } from '../utils/runLogClient';
import { VideoExportStudio } from './VideoExportStudio';
import type {
  ClipCandidate,
  ClipContent,
  CutBenchSettings,
  DirectorPlanSummary,
  DryRunJobRecord,
  EditorPersona,
  PresetConfig,
  TranscriptSegment,
} from '../types/cutbench';

interface JobWorkspaceProps {
  job: DryRunJobRecord | null;
  sourceFile: File | null;
  sourcePreviewUrl: string | null;
  settings: CutBenchSettings;
  presets: PresetConfig[];
  activePreset: PresetConfig;
  editorPersonas: EditorPersona[];
  activePersona: EditorPersona;
  customApiKey: string;
  onSelectPersona: (personaId: string) => void;
  onSavePersona: (persona: EditorPersona) => void;
  onCreatePersona: (name: string, systemPrompt: string, tagline?: string) => void;
  onDeletePersona: (personaId: string) => void;
  onResetPersona: (personaId: string) => void;
  onRunRealFileDryRun: (
    file: File,
    overrideTestMode?: boolean
  ) => Promise<{ objectUrl: string | null; codecWarning?: string; realAudioCandidates?: number }>;
  onReanalyzeWithPreset: (presetNameOverride?: string) => Promise<void>;
  onDisableTestMode: () => void;
  onUpdateJob: (job: DryRunJobRecord) => void;
  onSwitchToLab: () => void;
}

export function JobWorkspace({
  job,
  sourceFile,
  sourcePreviewUrl,
  settings,
  presets,
  activePreset,
  editorPersonas,
  activePersona,
  customApiKey,
  onSelectPersona,
  onSavePersona,
  onCreatePersona,
  onDeletePersona,
  onResetPersona,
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
  const manualSectionRef = useRef<HTMLDivElement | null>(null);
  const [selectedCandidateId, setSelectedCandidateId] = useState<string | null>(null);
  const [filterMode, setFilterMode] = useState<'all' | 'selected' | 'capped'>('all');
  const [manualOverrideOpen, setManualOverrideOpen] = useState<boolean>(false);
  const [fileGateWarning, setFileGateWarning] = useState<{
    file: File;
    message: string;
    canUnlock: boolean;
  } | null>(null);
  const [liveStatus, setLiveStatus] = useState<string | null>(null);
  const [liveError, setLiveError] = useState<string | null>(null);
  const [codecWarning, setCodecWarning] = useState<string | null>(null);
  const [isDraggingFile, setIsDraggingFile] = useState<boolean>(false);
  const [isRunningLiveAi, setIsRunningLiveAi] = useState<boolean>(false);
  const [isSnappingEdges, setIsSnappingEdges] = useState<boolean>(false);
  const [targetDurationSec, setTargetDurationSec] = useState<number>(
    job?.session_state?.targetDurationSec ?? 75
  );

  const limits = useMemo(() => getFeatureLimits(settings.isTestMode), [settings.isTestMode]);

  // Compute live Automated Cluster Director summary (falls back to deterministic computation for legacy saved jobs)
  const effectiveDirectorPlan: DirectorPlanSummary | null = useMemo(() => {
    if (!job || job.candidates.length === 0) return null;
    if (job.session_state?.directorPlan) return job.session_state.directorPlan;
    return runClusterDirector({
      candidates: job.candidates,
      sourceName: job.source_name,
      sourceDurationSec: job.source_duration_sec,
      preset: activePreset,
      targetDurationSec: job.session_state?.targetDurationSec,
      selectionMode: 'auto_cluster',
    }).plan;
  }, [job, activePreset]);

  // Build a timing fingerprint so manual trims & visual/speech snaps never go stale in the Seed Pool
  const candidateTimingSignature = useMemo(() => {
    if (!job) return '';
    return job.candidates
      .map((c) => `${c.id}:${c.start_sec}-${c.end_sec}:${c.status}`)
      .join('|');
  }, [job?.candidates]);

  // 4-Seed Variation Pool (0 extra AI cost, deduplicated at similarity > 0.88)
  const seedVariations = useMemo(() => {
    if (!job || job.candidates.length === 0) return [];
    return generateEditSeedPool(job.candidates, job.source_duration_sec);
  }, [job?.id, job?.source_duration_sec, candidateTimingSignature]);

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
      const result = await onRunRealFileDryRun(file, effectiveTestMode);
      setCodecWarning(result.codecWarning ?? null);
      setLiveStatus(
        result.realAudioCandidates && result.realAudioCandidates > 0
          ? `Loaded "${file.name}" (${formatBytes(file.size)}) and scanned ${result.realAudioCandidates} highlight candidates from real audio energy.`
          : `Loaded "${file.name}" (${formatBytes(file.size)}) for real video cutting & export.`
      );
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
    const edited = job.candidates.map((cand) => {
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
    // Guarantee manual start/end edits never create overlapping selected cuts
    const resolvedSelected = resolveCandidateOverlaps(
      edited.filter((c) => c.status === 'selected'),
      job.source_duration_sec
    );
    const resolvedMap = new Map(resolvedSelected.map((c) => [c.id, c]));
    const updatedCandidates = edited.map((c) => {
      const clean = resolvedMap.get(c.id);
      if (!clean) return c;
      return {
        ...clean,
        estimated_clip_bytes: estimateClipBytes(
          job.source_size_bytes,
          job.source_duration_sec,
          clean.duration_sec
        ),
      };
    });
    onUpdateJob({
      ...job,
      candidates: updatedCandidates,
    });
  }

  function handleToggleCandidateIncluded(candidateId: string) {
    if (!job) return;
    const selectedCount = job.candidates.filter((c) => c.status === 'selected').length;
    const target = job.candidates.find((c) => c.id === candidateId);
    if (!target) return;
    if (target.status === 'selected' && selectedCount <= 1) {
      setLiveError('At least 1 highlight clip must stay included in the Final Cut.');
      return;
    }
    setLiveError(null);
    const nextStatus = target.status === 'selected' ? 'capped_by_test_mode' : 'selected';
    const updated = job.candidates.map((c) =>
      c.id === candidateId ? { ...c, status: nextStatus as ClipCandidate['status'] } : c
    );
    // Keep selected clips grouped first in their current sequence
    const nextSelected = updated.filter((c) => c.status === 'selected');
    const nextExcluded = updated.filter((c) => c.status !== 'selected');
    onUpdateJob({
      ...job,
      candidates: [...nextSelected, ...nextExcluded],
      session_state: {
        ...(job.session_state ?? {}),
        manualOverrideActive: true,
        directorPlan: effectiveDirectorPlan
          ? {
              ...effectiveDirectorPlan,
              selectedCount: nextSelected.length,
              actualDurationSec: computeTotalDuration(nextSelected),
              selectionMode: 'manual_override',
            }
          : undefined,
        updatedAt: new Date().toISOString(),
      },
    });
  }

  function handleMoveCandidateOrder(candidateId: string, direction: -1 | 1) {
    if (!job) return;
    const selected = job.candidates.filter((c) => c.status === 'selected');
    const excluded = job.candidates.filter((c) => c.status !== 'selected');
    const idx = selected.findIndex((c) => c.id === candidateId);
    const targetIdx = idx + direction;
    if (idx < 0 || targetIdx < 0 || targetIdx >= selected.length) return;
    const reordered = [...selected];
    const [moved] = reordered.splice(idx, 1);
    reordered.splice(targetIdx, 0, moved);
    onUpdateJob({
      ...job,
      candidates: [...reordered, ...excluded],
      session_state: {
        ...(job.session_state ?? {}),
        manualOverrideActive: true,
        directorPlan: effectiveDirectorPlan
          ? {
              ...effectiveDirectorPlan,
              selectionMode: 'manual_override',
            }
          : undefined,
        updatedAt: new Date().toISOString(),
      },
    });
  }

  function handleAutoCutAgain(resetToTopPick: boolean = false) {
    if (!job || job.candidates.length === 0) return;
    setLiveError(null);
    const currentPick = job.session_state?.directorPlan?.pickIndex ?? 0;
    const nextOffset = resetToTopPick ? 0 : currentPick + 1;
    const directed = runClusterDirector({
      candidates: job.candidates,
      sourceName: job.source_name,
      sourceDurationSec: job.source_duration_sec,
      preset: activePreset,
      targetDurationSec,
      pickOffset: nextOffset,
      selectionMode: 'auto_cluster',
    });

    onUpdateJob({
      ...job,
      candidates: directed.candidates,
      session_state: {
        ...(job.session_state ?? {}),
        activeSeedId: directed.plan.winningSeedId,
        targetDurationSec: directed.plan.targetDurationSec,
        directorPlan: directed.plan,
        manualOverrideActive: false,
        updatedAt: new Date().toISOString(),
      },
    });
    if (directed.selectedCandidates[0]) {
      setSelectedCandidateId(directed.selectedCandidates[0].id);
    }
    setLiveStatus(
      `Automated Cluster Pick #${directed.plan.pickIndex + 1}/${directed.plan.totalPicks}: ${directed.plan.winningTitle} (Grade ${directed.plan.overallGrade}/100 · ${directed.plan.selectedCount} cuts · ${directed.plan.actualDurationSec}s${directed.plan.mergedBurstCount > 0 ? ` · ${directed.plan.mergedBurstCount} burst merged` : ''}).`
    );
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

  async function handleRunLiveServerAnalysis(promptOverride?: {
    personaId?: string;
    personaName?: string;
    systemPrompt?: string;
  }): Promise<{
    selectedCandidates: ClipCandidate[];
    clipContent: ClipContent[];
    transcriptSegments: TranscriptSegment[];
    plan: DirectorPlanSummary;
  } | null> {
    if (!job) return null;
    const effectivePersonaId = promptOverride?.personaId ?? activePersona.id;
    const effectivePersonaName = promptOverride?.personaName ?? activePersona.name;
    const effectivePersonaPrompt = promptOverride?.systemPrompt ?? activePersona.systemPrompt;
    setLiveError(null);
    setLiveStatus(null);
    setIsRunningLiveAi(true);
    try {
      const afkWins = job.session_state?.afkWindows ?? [];
      const afkTotalSec = afkWins.reduce((sum, w) => sum + w.duration_sec, 0);

      // Pre-cluster all candidates locally so AI receives structured signature clusters & grades
      const preCluster = runClusterDirector({
        candidates: job.candidates,
        sourceName: job.source_name,
        sourceDurationSec: job.source_duration_sec,
        preset: activePreset,
        targetDurationSec,
        pickOffset: job.session_state?.directorPlan?.pickIndex ?? 0,
        selectionMode: 'auto_cluster',
        afkWindowsCount: afkWins.length,
        afkSecondsFiltered: afkTotalSec,
      });

      let candidatesForAi = preCluster.candidates.slice(
        0,
        Math.max(limits.maxCandidatesToAnalyze, 16)
      );

      // Step 1: Real Dialogue Analyzer (Gemini 3.5 Transcribe on compact 16kHz mono WAV highlight slices)
      let updatedTranscripts: TranscriptSegment[] = job.transcript_segments.filter((seg) =>
        Boolean(sanitizeCaptionText(seg.text))
      );
      let dialogueTranscribedCount = 0;

      if (
        !settings.dryRunOnly &&
        settings.providerMode === 'server_gemini' &&
        sourceFile
      ) {
        try {
          setLiveStatus('Dialogue Analyzer: extracting compact 16kHz highlight speech slices...');
          const wavSlices = await extractCandidateDialogueWavSlices({
            sourceFile,
            candidates: candidatesForAi.filter((c) => (c.afk_score ?? 0) < 0.72),
            maxCandidates: 6,
            maxSecPerCandidate: 18,
          });
          if (wavSlices.length > 0) {
            setLiveStatus(
              `Dialogue Analyzer: transcribing real speech across ${wavSlices.length} clips (Gemini 3.5 Transcribe)...`
            );
            const trRes = await fetch('/api/transcribe-dialogue', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                providerMode: settings.providerMode,
                dryRun: settings.dryRunOnly,
                slices: wavSlices,
              }),
            });
            if (trRes.ok) {
              const trData = (await trRes.json()) as {
                transcripts?: Array<{
                  candidate_id: string;
                  start_sec: number;
                  end_sec: number;
                  text: string;
                }>;
              };
              const list = Array.isArray(trData.transcripts) ? trData.transcripts : [];
              const trByCand = new Map(list.map((t) => [t.candidate_id, t]));
              dialogueTranscribedCount = list.length;

              if (list.length > 0) {
                updatedTranscripts = list.map((t, idx) => ({
                  id: `${job.id}_dialogue_${idx + 1}`,
                  job_id: job.id,
                  seq: idx + 1,
                  start_sec: t.start_sec,
                  end_sec: t.end_sec,
                  text: t.text,
                  confidence: 0.96,
                }));

                candidatesForAi = candidatesForAi.map((c) => {
                  const tr = trByCand.get(c.id);
                  if (!tr) return c;
                  const metrics = analyzeDialogueMetrics(
                    tr.text,
                    c.duration_sec,
                    activePreset.keyword_lists.high_value
                  );
                  return {
                    ...c,
                    dialogue_density: metrics.dialogueDensity,
                    dialogue_hook_score: metrics.dialogueHookScore,
                    spoken_excerpt: metrics.cleanExcerpt,
                  };
                });
              }
            }
          }
        } catch {
          // Non-fatal: continue seamlessly to vision + cluster grading
        }
      }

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

      // Step 2: Extract compact 384px JPEG keyframes via GPU decode so AI writes scene-accurate captions (zero raw upload)
      let keyframes: ExtractedVisionKeyframe[] = [];
      const gpuInfo = detectBrowserGpuSummary();
      if (
        !settings.dryRunOnly &&
        (settings.providerMode === 'server_gemini' || settings.providerMode === 'custom_provider') &&
        sourceFile
      ) {
        setLiveStatus('Extracting compact GPU keyframes (384px JPEG) for scene-aware AI captions & clustering...');
        keyframes = await extractCandidateKeyframes({
          sourceFile,
          candidates: candidatesForAi.filter((c) => (c.afk_score ?? 0) < 0.72).slice(0, 6),
          maxFramesTotal: 8,
          targetWidth: 384,
          jpegQuality: 0.62,
        });
      }

      const res = await fetch('/api/analyze-candidates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          testMode: settings.isTestMode,
          dryRun: settings.dryRunOnly,
          providerMode: settings.providerMode,
          sourceSizeBytes: job.source_size_bytes,
          presetName: activePreset.name,
          personaId: effectivePersonaId,
          personaName: effectivePersonaName,
          customSystemPrompt: effectivePersonaPrompt,
          narrativePromptStyle: activePreset.ai_settings.narrative_prompt_style,
          titleTemplates: activePreset.title_templates,
          cuttingRules: activePreset.cutting_rules,
          framingTemplateId: activePreset.cutting_rules.recommended_framing_template,
          framingGuidance: getFramingTemplate(
            activePreset.cutting_rules.recommended_framing_template
          ).aiCropGuidance,
          clusterSummary: preCluster.plan.clusters.map((cl) => ({
            clusterId: cl.clusterId,
            label: cl.label,
            memberCount: cl.memberCount,
            avgGrade: cl.avgGrade,
            peakLoudnessDb: cl.peakLoudnessDb,
          })),
          audioExcitementPeaks,
          keyframes: keyframes.map((kf) => ({
            candidate_id: kf.candidate_id,
            timestamp_sec: kf.timestamp_sec,
            dataUrl: kf.dataUrl,
          })),
          gpuSummary: {
            renderer: gpuInfo.renderer,
            webCodecsVideoEncoder: gpuInfo.webCodecsVideoEncoder,
          },
          customEndpoint:
            settings.providerMode === 'custom_provider'
              ? {
                  baseUrl: settings.customBaseUrl,
                  model: settings.customModel,
                  apiKey: customApiKey,
                }
              : undefined,
          candidates: candidatesForAi.map((c) => ({
            id: c.id,
            start_sec: c.start_sec,
            end_sec: c.end_sec,
            heuristic_score: c.heuristic_score,
            loudness_db: c.loudness_db,
            face_presence_ratio: c.face_presence_ratio,
            cluster_id: c.cluster_id,
            cluster_label: c.cluster_label,
            signature_grade: c.signature_grade,
            afk_score: c.afk_score,
            visual_motion_score: c.visual_motion_score,
            repetition_score: c.repetition_score,
            scene_group_id: c.scene_group_id,
            dialogue_density: c.dialogue_density,
            dialogue_hook_score: c.dialogue_hook_score,
            spoken_excerpt: c.spoken_excerpt,
          })),
        }),
      });

      const data = await res.json();
      if (!res.ok) {
        throw new Error(data.error || `Server returned HTTP ${res.status}`);
      }

      const incomingTitles: Array<ParsedClipContentItem & { generator?: string }> = Array.isArray(
        data.clip_content
      )
        ? data.clip_content
        : [];

      // Merge any dialogue-enriched fields back onto the full candidate pool before AI organization
      const dialogueEnrichedMap = new Map(candidatesForAi.map((c) => [c.id, c]));
      const mergedPool = preCluster.candidates.map((c) => dialogueEnrichedMap.get(c.id) ?? c);

      // Apply AI ranking, recut start/end times, and crop hints onto the clustered candidate pool
      const aiEnriched = applyAiOrganizationToCandidates(
        mergedPool,
        incomingTitles,
        job.source_duration_sec
      );

      // Run Automated Cluster Director with AI grades, dialogue, AFK/repetition filtering, seed & transitions
      const directed = runClusterDirector({
        candidates: aiEnriched,
        sourceName: job.source_name,
        sourceDurationSec: job.source_duration_sec,
        preset: activePreset,
        targetDurationSec,
        pickOffset: 0,
        aiIntroTitle: typeof data.introTitle === 'string' ? data.introTitle : undefined,
        aiOutroTitle: typeof data.outroTitle === 'string' ? data.outroTitle : undefined,
        aiRecommendedSeed: data.recommendedSeed,
        aiRecommendedTransition: data.recommendedTransition,
        selectionMode: settings.dryRunOnly ? 'auto_cluster' : 'ai_cluster',
        afkWindowsCount: afkWins.length,
        afkSecondsFiltered: afkTotalSec,
        personaId: typeof data.personaId === 'string' ? data.personaId : effectivePersonaId,
        personaName: typeof data.personaName === 'string' ? data.personaName : effectivePersonaName,
        directorReport:
          typeof data.directorReport === 'string' && data.directorReport.trim().length > 0
            ? data.directorReport.trim()
            : undefined,
      });

      const updatedCandidates = directed.candidates.map((cand) => ({
        ...cand,
        estimated_clip_bytes: estimateClipBytes(
          job.source_size_bytes,
          job.source_duration_sec,
          cand.duration_sec
        ),
      }));

      // Save BOTH titles AND sanitized viewer-facing scene captions (never internal notes!)
      const cleanAiCaptions: ClipContent[] = [];
      incomingTitles.forEach((item, i: number) => {
        const cleanCap = sanitizeCaptionText(item.caption);
        if (cleanCap) {
          cleanAiCaptions.push({
            id: `${job.id}_live_cap_${i}`,
            candidate_id: item.candidate_id,
            job_id: job.id,
            content_type: 'caption',
            text: cleanCap,
            generator: item.generator || 'ai-scene-caption',
          });
        }
      });

      const updatedContent: ClipContent[] = [
        ...job.clip_content.filter(
          (c) => c.content_type !== 'title' && c.content_type !== 'caption'
        ),
        ...incomingTitles.map((item, i: number) => ({
          id: `${job.id}_live_title_${i}`,
          candidate_id: item.candidate_id,
          job_id: job.id,
          content_type: 'title' as const,
          text: item.text,
          generator: item.generator || 'ai-cluster-director',
        })),
        ...cleanAiCaptions,
      ];

      const updatedSelected = updatedCandidates.filter((c) => c.status === 'selected');

      onUpdateJob({
        ...job,
        narrative_status: data.narrative_status ?? job.narrative_status,
        narrative_fallback_reason: data.narrative_fallback_reason ?? null,
        tokens_in: data.tokens?.input ?? 0,
        tokens_out: data.tokens?.output ?? 0,
        candidates: updatedCandidates,
        clip_content: updatedContent,
        transcript_segments: updatedTranscripts,
        session_state: {
          ...(job.session_state ?? {}),
          activeSeedId: directed.plan.winningSeedId,
          targetDurationSec: directed.plan.targetDurationSec,
          directorPlan: directed.plan,
          manualOverrideActive: false,
          dialogueTranscribed:
            dialogueTranscribedCount > 0 || job.session_state?.dialogueTranscribed,
          aiRecommendedPreset: data.recommendedPreset ?? job.session_state?.aiRecommendedPreset,
          aiRecommendedReason: data.recommendedReason ?? job.session_state?.aiRecommendedReason,
          personaId: directed.plan.personaId ?? effectivePersonaId,
          personaName: directed.plan.personaName ?? effectivePersonaName,
          directorReport: directed.plan.directorReport ?? job.session_state?.directorReport,
          updatedAt: new Date().toISOString(),
        },
      });

      if (updatedSelected[0]) {
        setSelectedCandidateId(updatedSelected[0].id);
      }

      setLiveStatus(
        settings.dryRunOnly
          ? `${effectivePersonaName} reviewed & picked ${directed.plan.winningTitle} (${updatedSelected.length}/${data.candidatesAnalyzed} cuts · ${directed.plan.actualDurationSec}s · Grade ${directed.plan.overallGrade}/100 · 0 tokens).`
          : `${effectivePersonaName} reviewed & built "${directed.plan.winningTitle}" (${updatedSelected.length} cuts · Grade ${directed.plan.overallGrade}/100${dialogueTranscribedCount > 0 ? ` · ${dialogueTranscribedCount} dialogue clips` : ''}${keyframes.length > 0 ? ` · ${keyframes.length} GPU keyframes` : ''}).`
      );

      return {
        selectedCandidates: updatedSelected,
        clipContent: updatedContent,
        transcriptSegments: updatedTranscripts,
        plan: directed.plan,
      };
    } catch (err) {
      setLiveError(err instanceof Error ? err.message : 'Request failed.');
      return null;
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
    <div
      className={`space-y-6 rounded-lg transition-colors ${
        isDraggingFile ? 'ring-2 ring-blue-500/80 ring-offset-4 ring-offset-[#0B0F17]' : ''
      }`}
      onDragOver={(e) => {
        e.preventDefault();
        if (!isDraggingFile) setIsDraggingFile(true);
      }}
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setIsDraggingFile(false);
      }}
      onDrop={(e) => {
        e.preventDefault();
        setIsDraggingFile(false);
        const dropped = e.dataTransfer.files?.[0] ?? null;
        if (dropped) {
          void handleFileSelect(dropped);
        }
      }}
    >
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

      {codecWarning && (
        <div className="flex items-start gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-xs text-amber-100">
          <AlertTriangle className="h-4 w-4 text-amber-400 mt-0.5 shrink-0" />
          <span>{codecWarning}</span>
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
            onClick={() => handleAutoCutAgain(false)}
            disabled={job.candidates.length === 0 || isRunningLiveAi}
            className="inline-flex items-center gap-2 rounded-md border border-blue-500/45 bg-blue-500/15 px-3.5 py-2 text-xs font-semibold text-blue-100 hover:bg-blue-500/25 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <RefreshCw className="h-3.5 w-3.5 text-blue-400" />
            <span>Auto-Cut Again (Next Pick)</span>
          </button>

          <button
            type="button"
            onClick={() => void handleRunLiveServerAnalysis()}
            disabled={isRunningLiveAi}
            className="inline-flex items-center gap-2 rounded-md border border-slate-700 bg-slate-800/80 px-3.5 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <Sparkles className="h-3.5 w-3.5 text-blue-400" />
            <span>
              {isRunningLiveAi
                ? 'Grading Clusters...'
                : settings.dryRunOnly
                ? 'Re-Cluster Auto-Cut (0 Tokens)'
                : 'AI Cluster Grade & Assemble'}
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
            <span>Export Final Cut</span>
          </button>
        </div>
      </div>

      {/* Primary Automated Cluster Auto-Cutter & GPU Video Export Studio */}
      <div ref={exportStudioRef}>
        <VideoExportStudio
          job={job}
          activeCandidate={activeCandidate}
          directorPlan={effectiveDirectorPlan}
          presets={presets}
          activePreset={activePreset}
          editorPersonas={editorPersonas}
          activePersona={activePersona}
          sourceFile={sourceFile}
          sourcePreviewUrl={sourcePreviewUrl}
          allowBatchExport={limits.allowBatchExport}
          maxFileSizeLabel={limits.maxFileSizeLabel}
          settings={settings}
          onSelectPersona={onSelectPersona}
          onSavePersona={onSavePersona}
          onCreatePersona={onCreatePersona}
          onDeletePersona={onDeletePersona}
          onResetPersona={onResetPersona}
          onPickLocalFile={() => fileInputRef.current?.click()}
          onUpdateCandidateTiming={handleUpdateCandidateTiming}
          onPersistExportOptions={handlePersistExportOptions}
          onApplyRecommendedPreset={(presetName) => {
            void onReanalyzeWithPreset(presetName);
            const label = presets.find((p) => p.name === presetName)?.display_name ?? presetName;
            setLiveStatus(`Matched AI recommendation: applied "${label}" weights + Full-Frame Blur-Fit (no crop).`);
          }}
          onRunAiOrganize={handleRunLiveServerAnalysis}
          onAutoCutAgain={() => handleAutoCutAgain(false)}
          onReturnToAutoDirector={() => handleAutoCutAgain(true)}
          onToggleManualOverride={() => {
            setManualOverrideOpen((prev) => {
              const next = !prev;
              if (next) {
                window.setTimeout(() => {
                  manualSectionRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }, 60);
              }
              return next;
            });
          }}
          manualOverrideOpen={manualOverrideOpen}
          isRunningAi={isRunningLiveAi}
          onExportCutlistJson={handleExportCutlist}
        />
      </div>

      {/* Optional Alternative: Manual Candidate Selection, Seed Pool & Fine-Tuning Drawer */}
      <div ref={manualSectionRef} className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
        <div className="flex flex-wrap items-center justify-between gap-3 px-6 py-4">
          <button
            type="button"
            onClick={() => setManualOverrideOpen((v) => !v)}
            className="flex items-center gap-2.5 text-left cursor-pointer group"
          >
            <Sliders className="h-4 w-4 text-slate-400 group-hover:text-blue-400" />
            <div>
              <div className="text-sm font-semibold text-slate-100">
                Manual Candidate Selection &amp; Timeline Override (Optional Alternative)
              </div>
              <div className="text-xs text-slate-400">
                {job.session_state?.manualOverrideActive
                  ? `Manual override active · ${job.candidates.filter((c) => c.status === 'selected').length} of ${job.candidates.length} candidates hand-selected`
                  : `Automated Cluster Director already chose ${job.candidates.filter((c) => c.status === 'selected').length} best clips from ${job.candidates.length} candidates — open only if you want to hand-pick or trim`}
              </div>
            </div>
          </button>

          <div className="flex items-center gap-2">
            {job.session_state?.manualOverrideActive && (
              <button
                type="button"
                onClick={() => handleAutoCutAgain(true)}
                className="inline-flex items-center gap-1.5 rounded border border-blue-500/40 bg-blue-500/15 px-3 py-1.5 text-xs font-medium text-blue-100 hover:bg-blue-500/25 cursor-pointer"
              >
                <Sparkles className="h-3.5 w-3.5 text-blue-400" />
                <span>Restore Automated Cluster Pick</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => setManualOverrideOpen((v) => !v)}
              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/80 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 cursor-pointer"
            >
              <span>{manualOverrideOpen ? 'Hide Manual Controls' : `Open Manual Picker (${job.candidates.length})`}</span>
              {manualOverrideOpen ? (
                <ChevronUp className="h-3.5 w-3.5" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5" />
              )}
            </button>
          </div>
        </div>

        {manualOverrideOpen && (
          <div className="border-t border-slate-800 p-6 space-y-6 bg-[#0E1420]/60">
            {/* Pipeline Refinement Bar: 4-Seed Variations, Target ±5% Guardrail, Shot/Speech Snapping & Session Save/Load */}
            <section className="rounded-lg border border-slate-800 bg-[#111827] px-6 py-4 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <Layers className="h-4 w-4 text-blue-400" />
                  <h3 className="text-sm font-semibold text-slate-100">
                    Edit Seed Pool, Target-Length Guardrail (±5%) &amp; Edge Snapping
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

          {/* Candidate Queue Table with Final Cut Inclusion & Reorder Controls */}
          <div className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
              <div>
                <h3 className="text-sm font-semibold text-slate-100">
                  Highlight Candidates ({job.candidates.filter((c) => c.status === 'selected').length} in Final Cut · {job.candidates.length} total)
                </h3>
                <p className="text-[11px] text-slate-400 mt-0.5">
                  Check clips to include them in the stitched Final Cut MP4, or use arrows to reorder the sequence.
                </p>
              </div>
              <div className="flex items-center gap-1 rounded-md border border-slate-800 bg-[#0B0F17] p-1">
                {(['all', 'selected', 'capped'] as const).map((tab) => (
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
                    {tab === 'all' ? 'All' : tab === 'selected' ? 'In Final Cut' : 'Excluded'}
                  </button>
                ))}
              </div>
            </div>

            <div className="max-h-80 overflow-y-auto divide-y divide-slate-800/80">
              {filteredCandidates.length === 0 ? (
                <div className="p-6 text-center text-xs text-slate-500">
                  No candidates match this filter under the active {limits.modeLabel} cap.
                </div>
              ) : (
                (() => {
                  const selectedIds = job.candidates
                    .filter((c) => c.status === 'selected')
                    .map((c) => c.id);
                  return filteredCandidates.map((cand) => {
                    const isActive = activeCandidate?.id === cand.id;
                    const isIncluded = cand.status === 'selected';
                    const cutOrderIdx = selectedIds.indexOf(cand.id);
                    return (
                      <div
                        key={cand.id}
                        className={`px-4 py-3 flex items-center justify-between gap-3 transition-colors ${
                          isActive ? 'bg-blue-500/12' : 'hover:bg-slate-800/30'
                        }`}
                      >
                        <div className="flex items-center gap-3 min-w-0 flex-1">
                          <input
                            type="checkbox"
                            checked={isIncluded}
                            aria-label={`Include ${cand.narrative_primary_family} in Final Cut`}
                            onChange={() => handleToggleCandidateIncluded(cand.id)}
                            className="h-4 w-4 rounded border-slate-600 bg-slate-900 accent-blue-500 shrink-0 cursor-pointer"
                          />
                          <button
                            type="button"
                            onClick={() => handleSelectCandidate(cand)}
                            className="min-w-0 flex-1 text-left cursor-pointer"
                          >
                            <div className="flex items-center gap-2">
                              {isIncluded && cutOrderIdx >= 0 && (
                                <span className="font-mono text-[11px] font-semibold text-blue-400 shrink-0">
                                  #{cutOrderIdx + 1}
                                </span>
                              )}
                              <span
                                className={`text-sm font-medium truncate ${
                                  isIncluded ? 'text-slate-100' : 'text-slate-400'
                                }`}
                              >
                                {cand.narrative_primary_family}
                              </span>
                            </div>
                            <div className="mt-0.5 text-xs text-slate-400 font-mono tabular-nums">
                              {formatTimestamp(cand.start_sec)} – {formatTimestamp(cand.end_sec)} · {cand.duration_sec}s · Est. {formatBytes(cand.estimated_clip_bytes)}
                            </div>
                          </button>
                        </div>

                        <div className="flex items-center gap-2 shrink-0">
                          {isIncluded && selectedIds.length > 1 && (
                            <div className="flex items-center gap-0.5">
                              <button
                                type="button"
                                disabled={cutOrderIdx <= 0}
                                onClick={() => handleMoveCandidateOrder(cand.id, -1)}
                                title="Move earlier in Final Cut"
                                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-30 cursor-pointer"
                              >
                                <ArrowUp className="h-3.5 w-3.5" />
                              </button>
                              <button
                                type="button"
                                disabled={cutOrderIdx >= selectedIds.length - 1}
                                onClick={() => handleMoveCandidateOrder(cand.id, 1)}
                                title="Move later in Final Cut"
                                className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-slate-100 disabled:opacity-30 cursor-pointer"
                              >
                                <ArrowDown className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          )}
                          <div className="text-right min-w-[54px]">
                            <div className="font-mono text-sm font-semibold text-slate-100 tabular-nums">
                              {cand.score.toFixed(1)}
                            </div>
                            <div className="text-[11px] text-slate-500">
                              {isIncluded ? 'Final Cut' : 'Excluded'}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  });
                })()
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
        )}
      </div>
    </div>
  );
}
