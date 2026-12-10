import { useEffect, useMemo, useRef, useState } from 'react';
import {
  Scissors,
  Download,
  FileVideo,
  Subtitles,
  Play,
  Square,
  Film,
  Terminal,
  FileJson,
  CheckCircle2,
  AlertTriangle,
  Sliders,
  Sparkles,
  LayoutGrid,
  ChevronDown,
  ChevronUp,
  Cpu,
  ListOrdered,
  Volume2,
  RefreshCw,
  UserCheck,
  Pencil,
  Save,
  Plus,
  RotateCcw,
  Trash2,
  MessageSquareText,
} from 'lucide-react';
import { formatBytes, formatTimestamp } from '../config/featureLimits';
import {
  DEFAULT_VIDEO_EXPORT_OPTIONS,
  EXPORT_ASPECT_RATIOS,
  FRAMING_TEMPLATES,
  buildClipCaptions,
  detectBestRecorderFormat,
  drawExportFrame,
  exportCutVideoClip,
  exportStitchedHighlightReel,
  generateWindowsFfmpegBatchScript,
  getExportDimensions,
  getFramingTemplate,
  probeGpuEncoderCapability,
  triggerBlobDownload,
  type ExportAspectRatioId,
  type ExportCaptionPosition,
  type ExportCaptionStyle,
  type ExportedVideoArtifact,
  type GpuEncoderCapability,
  type VideoExportOptions,
  type VideoExportProgress,
} from '../engine/videoExporter';
import { mapHorizontalCropToPan, recommendAutoMatch } from '../engine/aiResponseParser';
import { recordClientRunLog } from '../utils/runLogClient';
import type {
  ClipCandidate,
  ClipContent,
  CutBenchSettings,
  DirectorPlanSummary,
  DryRunJobRecord,
  EditorPersona,
  ExportTransitionStyle,
  FacecamCorner,
  FramingTemplateId,
  PresetConfig,
  TranscriptSegment,
} from '../types/cutbench';
import { getDefaultPersonaById } from '../config/editorPersonas';

interface VideoExportStudioProps {
  job: DryRunJobRecord;
  activeCandidate: ClipCandidate | null;
  directorPlan: DirectorPlanSummary | null;
  presets: PresetConfig[];
  activePreset: PresetConfig;
  editorPersonas: EditorPersona[];
  activePersona: EditorPersona;
  sourceFile: File | null;
  sourcePreviewUrl: string | null;
  allowBatchExport: boolean;
  maxFileSizeLabel: string;
  settings: CutBenchSettings;
  onSelectPersona: (personaId: string) => void;
  onSavePersona: (persona: EditorPersona) => void;
  onCreatePersona: (name: string, systemPrompt: string, tagline?: string) => void;
  onDeletePersona: (personaId: string) => void;
  onResetPersona: (personaId: string) => void;
  onPickLocalFile: () => void;
  onUpdateCandidateTiming: (candidateId: string, startSec: number, endSec: number) => void;
  onPersistExportOptions: (opts: VideoExportOptions) => void;
  onApplyRecommendedPreset: (presetName: string) => void;
  onRunAiOrganize: (promptOverride?: {
    personaId?: string;
    personaName?: string;
    systemPrompt?: string;
  }) => Promise<{
    selectedCandidates: ClipCandidate[];
    clipContent: ClipContent[];
    transcriptSegments: TranscriptSegment[];
    plan: DirectorPlanSummary;
  } | null>;
  onAutoCutAgain: () => void;
  onReturnToAutoDirector: () => void;
  onToggleManualOverride: () => void;
  manualOverrideOpen: boolean;
  isRunningAi: boolean;
  onExportCutlistJson: (batch: boolean) => void;
}

export function VideoExportStudio({
  job,
  activeCandidate,
  directorPlan,
  presets,
  activePreset,
  editorPersonas,
  activePersona,
  sourceFile,
  sourcePreviewUrl,
  allowBatchExport,
  maxFileSizeLabel,
  settings,
  onSelectPersona,
  onSavePersona,
  onCreatePersona,
  onDeletePersona,
  onResetPersona,
  onPickLocalFile,
  onUpdateCandidateTiming,
  onPersistExportOptions,
  onApplyRecommendedPreset,
  onRunAiOrganize,
  onAutoCutAgain,
  onReturnToAutoDirector,
  onToggleManualOverride,
  manualOverrideOpen,
  isRunningAi,
  onExportCutlistJson,
}: VideoExportStudioProps) {
  const [options, setOptions] = useState<VideoExportOptions>(() => ({
    ...DEFAULT_VIDEO_EXPORT_OPTIONS,
    ...((job.session_state?.exportOptions as Partial<VideoExportOptions> | undefined) ?? {}),
  }));
  const [showAdvancedControls, setShowAdvancedControls] = useState<boolean>(false);
  const [autoOrganizeBeforeFinalCut, setAutoOrganizeBeforeFinalCut] = useState<boolean>(true);
  const [promptEditorOpen, setPromptEditorOpen] = useState<boolean>(false);
  const [draftPrompt, setDraftPrompt] = useState<string>(activePersona.systemPrompt);
  const [creatingNewPersona, setCreatingNewPersona] = useState<boolean>(false);
  const [newPersonaName, setNewPersonaName] = useState<string>('');
  const [personaNotice, setPersonaNotice] = useState<string | null>(null);
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<VideoExportProgress | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSuccessMsg, setExportSuccessMsg] = useState<string | null>(null);
  const [artifacts, setArtifacts] = useState<ExportedVideoArtifact[]>([]);
  const [previewArtifactId, setPreviewArtifactId] = useState<string | null>(null);
  const [useAmdFfmpeg, setUseAmdFfmpeg] = useState<boolean>(true);

  useEffect(() => {
    setDraftPrompt(activePersona.systemPrompt);
    setCreatingNewPersona(false);
    setNewPersonaName('');
    setPersonaNotice(null);
  }, [activePersona.id, activePersona.systemPrompt]);

  const builtInDefaultForActive = useMemo(
    () => (activePersona.isBuiltIn ? getDefaultPersonaById(activePersona.id) : undefined),
    [activePersona.id, activePersona.isBuiltIn]
  );
  const hasUnsavedPromptEdits = draftPrompt.trim() !== activePersona.systemPrompt.trim();
  const isBuiltInModified =
    Boolean(builtInDefaultForActive) &&
    (activePersona.systemPrompt.trim() !== builtInDefaultForActive!.systemPrompt.trim() ||
      draftPrompt.trim() !== builtInDefaultForActive!.systemPrompt.trim());

  const abortRef = useRef<AbortController | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const hiddenPreviewVideoRef = useRef<HTMLVideoElement | null>(null);
  const hydratedJobIdRef = useRef<string>(job.id);
  const artifactsRef = useRef<ExportedVideoArtifact[]>([]);

  const recorderFormat = useMemo(() => detectBestRecorderFormat(), []);
  const [gpuCapability, setGpuCapability] = useState<GpuEncoderCapability | null>(null);

  useEffect(() => {
    let active = true;
    probeGpuEncoderCapability()
      .then((cap) => {
        if (active) setGpuCapability(cap);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, []);

  const selectedCandidates = useMemo(
    () => job.candidates.filter((c) => c.status === 'selected'),
    [job.candidates]
  );

  const selectedTotalDurationSec = useMemo(
    () =>
      Number(
        selectedCandidates
          .reduce((sum, c) => sum + Math.max(0.5, c.end_sec - c.start_sec), 0)
          .toFixed(1)
      ),
    [selectedCandidates]
  );

  const dimensions = useMemo(
    () => getExportDimensions(options.aspectRatio, options.quality),
    [options.aspectRatio, options.quality]
  );

  const activeTemplate = useMemo(
    () => getFramingTemplate(options.framingTemplateId),
    [options.framingTemplateId]
  );

  // AI / Video-Analysis One-Click Recommendation (recommends both Full-Frame non-cropping resize AND optimal preset weights)
  const autoMatch = useMemo(
    () =>
      recommendAutoMatch({
        sourceDurationSec: job.source_duration_sec,
        sourceResolution: job.source_resolution,
        loudnessProfile: job.loudness_profile,
        candidates: job.candidates,
        presets,
        aiRecommendedPreset: job.session_state?.aiRecommendedPreset,
        aiRecommendedReason: job.session_state?.aiRecommendedReason,
      }),
    [
      job.source_duration_sec,
      job.source_resolution,
      job.loudness_profile,
      job.candidates,
      presets,
      job.session_state?.aiRecommendedPreset,
      job.session_state?.aiRecommendedReason,
    ]
  );

  const autoMatchTemplate = useMemo(
    () => getFramingTemplate(autoMatch.framingTemplateId),
    [autoMatch.framingTemplateId]
  );

  const isFullyMatched =
    options.framingTemplateId === autoMatch.framingTemplateId &&
    activePreset.name === autoMatch.presetName;

  function handleSelectTemplate(templateId: FramingTemplateId) {
    const spec = getFramingTemplate(templateId);
    setOptions((prev) => ({
      ...prev,
      framingTemplateId: spec.id,
      framingMode: spec.framingMode,
    }));
  }

  function handleApplyOneClickMatch() {
    handleSelectTemplate(autoMatch.framingTemplateId);
    if (activePreset.name !== autoMatch.presetName) {
      onApplyRecommendedPreset(autoMatch.presetName);
    }
    setExportSuccessMsg(
      `Applied AI Match: ${autoMatchTemplate.label} + "${autoMatch.presetDisplayName}" weights.`
    );
  }

  const activeHookTitle = useMemo(() => {
    if (!activeCandidate) return '';
    if (options.hookTitleOverride && options.hookTitleOverride.trim().length > 0) {
      return options.hookTitleOverride.trim();
    }
    return (
      job.clip_content.find(
        (c) => c.candidate_id === activeCandidate.id && c.content_type === 'title'
      )?.text || activeCandidate.narrative_primary_family
    );
  }, [activeCandidate, job.clip_content, options.hookTitleOverride]);

  const activeCaptions = useMemo(() => {
    if (!activeCandidate) return [];
    return buildClipCaptions(
      activeCandidate,
      job.transcript_segments,
      job.clip_content,
      options.captionOverride,
      options.captionWeights
    );
  }, [activeCandidate, job.transcript_segments, job.clip_content, options.captionOverride, options.captionWeights]);

  // Keep live ref of artifacts so unmount revokes every exported Blob URL (fixes memory leak!)
  useEffect(() => {
    artifactsRef.current = artifacts;
  }, [artifacts]);

  useEffect(() => {
    return () => {
      artifactsRef.current.forEach((a) => URL.revokeObjectURL(a.objectUrl));
    };
  }, []);

  // Hydrate persisted export options cleanly when switching jobs (fixes job cross-contamination bug!)
  useEffect(() => {
    hydratedJobIdRef.current = job.id;
    const saved = job.session_state?.exportOptions as Partial<VideoExportOptions> | undefined;
    setOptions({
      ...DEFAULT_VIDEO_EXPORT_OPTIONS,
      ...(saved ?? {}),
    });
  }, [job.id]);

  // Persist export studio options to IndexedDB only for the currently hydrated job
  useEffect(() => {
    if (hydratedJobIdRef.current !== job.id) return;
    const targetJobId = job.id;
    const timer = window.setTimeout(() => {
      if (hydratedJobIdRef.current === targetJobId) {
        onPersistExportOptions(options);
      }
    }, 350);
    return () => window.clearTimeout(timer);
  }, [options, job.id]);

  // Reset custom title/caption text overrides when switching candidate, and apply AI horizontal hint if present
  useEffect(() => {
    setOptions((prev) => ({
      ...prev,
      hookTitleOverride: '',
      captionOverride: '',
      horizontalPan: activeCandidate?.horizontal_position
        ? mapHorizontalCropToPan(activeCandidate.horizontal_position)
        : prev.horizontalPan,
    }));
  }, [activeCandidate?.id, activeCandidate?.horizontal_position]);

  // Render live frame preview onto preview canvas whenever source video, candidate, or options change
  useEffect(() => {
    const canvas = previewCanvasRef.current;
    const video = hiddenPreviewVideoRef.current;
    if (!canvas || !video || !sourcePreviewUrl || !activeCandidate) return;

    let cancelled = false;
    const targetSec = Math.min(
      Math.max(0, activeCandidate.start_sec + 1),
      Math.max(0, job.source_duration_sec - 0.5)
    );

    const drawNow = () => {
      if (cancelled || !canvas) return;
      const previewScale = Math.min(340 / dimensions.width, 360 / dimensions.height, 1);
      const pw = Math.max(120, Math.round(dimensions.width * previewScale));
      const ph = Math.max(120, Math.round(dimensions.height * previewScale));
      canvas.width = pw;
      canvas.height = ph;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      drawExportFrame(
        ctx,
        video,
        pw,
        ph,
        options,
        1.2,
        activeHookTitle,
        activeCaptions[0] ?? null
      );
    };

    const onSeeked = () => drawNow();
    const onLoadedData = () => {
      if (Math.abs(video.currentTime - targetSec) > 0.25) {
        video.currentTime = targetSec;
      } else {
        drawNow();
      }
    };

    video.addEventListener('seeked', onSeeked);
    video.addEventListener('loadeddata', onLoadedData);

    if (video.readyState >= 2) {
      if (Math.abs(video.currentTime - targetSec) > 0.25) {
        video.currentTime = targetSec;
      } else {
        drawNow();
      }
    }

    return () => {
      cancelled = true;
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('loadeddata', onLoadedData);
    };
  }, [
    sourcePreviewUrl,
    activeCandidate?.id,
    activeCandidate?.start_sec,
    job.source_duration_sec,
    dimensions.width,
    dimensions.height,
    options,
    activeHookTitle,
    activeCaptions,
  ]);

  async function runVideoExport(targets: ClipCandidate[], isBatch: boolean) {
    if (!sourceFile) {
      setExportError('Load a real local video file first so the auto-cutter can cut and render video.');
      return;
    }
    if (targets.length === 0) {
      setExportError('No highlight candidates selected to cut.');
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setIsExporting(true);
    setExportError(null);
    setExportSuccessMsg(null);

    const createdNow: ExportedVideoArtifact[] = [];

    try {
      for (let i = 0; i < targets.length; i++) {
        const cand = targets[i];
        const perClipOptions: VideoExportOptions = isBatch
          ? { ...options, hookTitleOverride: '', captionOverride: '' }
          : options;

        const artifact = await exportCutVideoClip({
          sourceFile,
          candidate: cand,
          transcriptSegments: job.transcript_segments,
          clipContent: job.clip_content,
          options: perClipOptions,
          clipIndex: i + 1,
          totalClips: targets.length,
          signal: controller.signal,
          onProgress: (prog) => setExportProgress(prog),
        });

        createdNow.push(artifact);
        setArtifacts((prev) => [artifact, ...prev]);
        setPreviewArtifactId(artifact.id);

        triggerBlobDownload(artifact.blob, artifact.fileName);

        void recordClientRunLog({
          category: 'video_export',
          level: 'info',
          mode: settings.isTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
          dry_run: false,
          provider_mode: settings.providerMode,
          runOutcome: 'completed',
          summary: `Exported seekable ${artifact.fileName} via ${artifact.encoderUsed} (${artifact.aspectRatio}, ${artifact.durationSec}s, ${formatBytes(artifact.sizeBytes)}).`,
          details: {
            job_id: job.id,
            candidate_id: cand.id,
            file_name: artifact.fileName,
            mime_type: artifact.mimeType,
            encoder_used: artifact.encoderUsed,
            hardware_accelerated: artifact.hardwareAccelerated,
            size_bytes: artifact.sizeBytes,
            duration_sec: artifact.durationSec,
            resolution: `${artifact.width}x${artifact.height}`,
            aspect_ratio: artifact.aspectRatio,
            framing_template_id: options.framingTemplateId,
            framing_mode: artifact.framingMode,
            facecam_corner: options.facecamCorner,
            caption_style: artifact.captionStyle,
            batch: isBatch,
          },
        });
      }

      const firstAudioNote = createdNow.find((a) => a.audioNote)?.audioNote;
      setExportSuccessMsg(
        isBatch
          ? `Exported ${createdNow.length} seekable MP4 clip${createdNow.length === 1 ? '' : 's'} via ${createdNow[0].encoderUsed} (${options.aspectRatio}).${firstAudioNote ? ` Note: ${firstAudioNote}` : ''}`
          : `Exported ${createdNow[0].fileName} (${formatBytes(createdNow[0].sizeBytes)} · ${createdNow[0].encoderUsed}).${firstAudioNote ? ` Note: ${firstAudioNote}` : ''}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Video export failed.';
      setExportError(msg);
      void recordClientRunLog({
        category: 'video_export',
        level: msg.includes('cancelled') ? 'warn' : 'error',
        mode: settings.isTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
        dry_run: false,
        provider_mode: settings.providerMode,
        runOutcome: msg.includes('cancelled') ? 'blocked' : 'error',
        summary: `Video export stopped: ${msg}`,
        details: {
          job_id: job.id,
          aspect_ratio: options.aspectRatio,
          batch: isBatch,
          completed_before_stop: createdNow.length,
        },
      });
    } finally {
      setIsExporting(false);
      setExportProgress(null);
      abortRef.current = null;
    }
  }

  async function runStitchedFinalCutExport() {
    if (!sourceFile) {
      setExportError('Load a real local video file first so the auto-cutter can stitch and export your Final Cut.');
      return;
    }

    setExportError(null);
    setExportSuccessMsg(null);

    let targets = selectedCandidates;
    let activeContent = job.clip_content;
    let activeTranscripts = job.transcript_segments;
    let activePlan = directorPlan;

    // Pipeline highlight candidates through active Editor Persona + Dialogue Analyzer + Cluster Director first if enabled
    if (autoOrganizeBeforeFinalCut && directorPlan?.selectionMode !== 'manual_override') {
      const organized = await onRunAiOrganize({
        personaId: activePersona.id,
        personaName: activePersona.name,
        systemPrompt: draftPrompt,
      });
      if (organized && organized.selectedCandidates.length > 0) {
        targets = organized.selectedCandidates;
        activeContent = organized.clipContent;
        activeTranscripts = organized.transcriptSegments;
        activePlan = organized.plan;
      }
    }

    if (targets.length === 0) {
      setExportError('No highlight moments available to stitch into the Final Cut.');
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setIsExporting(true);

    try {
      const reelExportOptions: VideoExportOptions = {
        ...options,
        hookTitleOverride: '',
        captionOverride: '',
        introTitle: activePlan?.introTitle,
        introSubtitle: activePlan?.introSubtitle,
        outroTitle: activePlan?.outroTitle,
        outroSubtitle: activePlan?.outroSubtitle,
      };

      const artifact = await exportStitchedHighlightReel({
        sourceFile,
        candidates: targets,
        transcriptSegments: activeTranscripts,
        clipContent: activeContent,
        options: reelExportOptions,
        signal: controller.signal,
        onProgress: (prog) => setExportProgress(prog),
      });

      setArtifacts((prev) => [artifact, ...prev]);
      setPreviewArtifactId(artifact.id);
      triggerBlobDownload(artifact.blob, artifact.fileName);

      void recordClientRunLog({
        category: 'video_export',
        level: 'info',
        mode: settings.isTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
        dry_run: false,
        provider_mode: settings.providerMode,
        runOutcome: 'completed',
        summary: `Exported Automated Cluster Final Cut MP4 (${targets.length} clips · ${artifact.durationSec}s · ${options.transitionStyle} transitions · ${artifact.encoderUsed} · ${artifact.audioIncluded ? 'audio included' : 'video only'}).`,
        details: {
          job_id: job.id,
          stitched_clips: targets.length,
          winning_seed: activePlan?.winningSeedId ?? null,
          overall_grade: activePlan?.overallGrade ?? null,
          transition_style: options.transitionStyle,
          intro_outro: options.includeIntroCard || options.includeOutroCard,
          file_name: artifact.fileName,
          encoder_used: artifact.encoderUsed,
          audio_included: artifact.audioIncluded,
          audio_note: artifact.audioNote ?? null,
          size_bytes: artifact.sizeBytes,
          duration_sec: artifact.durationSec,
          aspect_ratio: artifact.aspectRatio,
        },
      });

      setExportSuccessMsg(
        `Exported Automated Final Cut (${activePlan?.winningTitle ?? 'Cluster Cut'} · ${targets.length} clips · ${artifact.durationSec}s · ${formatBytes(artifact.sizeBytes)} · ${artifact.encoderUsed}).${artifact.audioNote ? ` Note: ${artifact.audioNote}` : ''}`
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Final Cut reel export failed.';
      setExportError(msg);
    } finally {
      setIsExporting(false);
      setExportProgress(null);
      abortRef.current = null;
    }
  }

  function handleCancelExport() {
    abortRef.current?.abort();
  }

  function handleDownloadFfmpegBat() {
    const targets = allowBatchExport
      ? selectedCandidates
      : activeCandidate
      ? [activeCandidate]
      : [];
    if (targets.length === 0) return;

    const script = generateWindowsFfmpegBatchScript({
      sourceName: job.source_name,
      candidates: targets,
      options,
      useAmdAmf: useAmdFfmpeg,
    });
    const ratioSlug = options.aspectRatio.replace(':', 'x');
    const stem = job.source_name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
    const blob = new Blob([script], { type: 'text/plain;charset=utf-8' });
    triggerBlobDownload(blob, `${stem}_autocut_${ratioSlug}.bat`);
  }

  function handleDownloadActiveSrt() {
    if (!activeCandidate || activeCaptions.length === 0) return;
    const lines = activeCaptions
      .map((cap, idx) => {
        const fmt = (s: number) => {
          const hrs = Math.floor(s / 3600);
          const mins = Math.floor((s % 3600) / 60);
          const secs = Math.floor(s % 60);
          const ms = Math.round((s - Math.floor(s)) * 1000);
          return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
        };
        return `${idx + 1}\n${fmt(cap.startRel)} --> ${fmt(cap.endRel)}\n${cap.text}\n`;
      })
      .join('\n');
    const stem = job.source_name.replace(/\.[^.]+$/, '').replace(/[^a-zA-Z0-9_-]+/g, '_');
    const blob = new Blob([lines], { type: 'text/plain;charset=utf-8' });
    triggerBlobDownload(blob, `${stem}_${activeCandidate.id.split('_').pop() ?? '01'}.srt`);
  }

  const activePreviewArtifact = useMemo(
    () => artifacts.find((a) => a.id === previewArtifactId) ?? artifacts[0] ?? null,
    [artifacts, previewArtifactId]
  );

  return (
    <section className="rounded-lg border border-slate-800 bg-[#111827] overflow-hidden">
      {/* Hidden video element used solely for instant aspect-ratio frame preview */}
      {sourcePreviewUrl && (
        <video
          ref={hiddenPreviewVideoRef}
          src={sourcePreviewUrl}
          muted
          playsInline
          preload="auto"
          className="hidden"
        />
      )}

      {/* Header */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-6 py-4">
        <div>
          <div className="flex items-center gap-2">
            <Scissors className="h-4 w-4 text-blue-400" />
            <h3 className="text-base font-semibold text-slate-100">
              Auto-Cutter &amp; GPU Video Export Studio
            </h3>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Resizes your full video intact (zero cropping by default), stitches organized highlight cuts into a Final Cut reel, and encodes seekable H.264 + {gpuCapability?.audioCodecLabel ?? 'AAC / Opus'} MP4 files with browser GPU acceleration.
          </p>
        </div>

        <div className="text-right font-mono text-xs text-slate-400 tabular-nums">
          <div>
            Output: {dimensions.width} × {dimensions.height} ({options.aspectRatio})
          </div>
          <div
            title={gpuCapability ? `GPU Renderer: ${gpuCapability.gpuRenderer}` : undefined}
            className={`inline-flex items-center gap-1.5 ${
              gpuCapability
                ? gpuCapability.hardwareAccelerated
                  ? 'text-emerald-400'
                  : 'text-amber-300'
                : 'text-emerald-400'
            }`}
          >
            <Cpu className="h-3 w-3" />
            <span>
              {gpuCapability
                ? `${gpuCapability.label}${gpuCapability.audioCodecLabel ? ` + ${gpuCapability.audioCodecLabel}` : ''}`
                : recorderFormat.label}
            </span>
          </div>
        </div>
      </div>

      {/* Missing real file banner */}
      {!sourceFile && (
        <div className="mx-6 mt-5 flex flex-col gap-3 rounded-lg border border-blue-500/35 bg-blue-500/10 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="text-sm font-medium text-blue-100">
              Load a Local Video File to Cut &amp; Export Real MP4 Video
            </div>
            <p className="text-xs text-blue-200/80">
              Select an MP4, WebM, or MOV file (up to {maxFileSizeLabel}) and the auto-cutter will resize, caption, and GPU-encode seekable MP4 clips directly on your device.
            </p>
          </div>
          <button
            type="button"
            onClick={onPickLocalFile}
            className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-500 whitespace-nowrap shrink-0 cursor-pointer"
          >
            <FileVideo className="h-3.5 w-3.5" />
            <span>Select Video File ({maxFileSizeLabel})</span>
          </button>
        </div>
      )}

      {exportError && (
        <div className="mx-6 mt-4 flex items-start gap-2 rounded-md border border-red-500/40 bg-red-500/10 px-4 py-3 text-xs text-red-200">
          <AlertTriangle className="h-4 w-4 text-red-400 shrink-0 mt-0.5" />
          <span>{exportError}</span>
        </div>
      )}

      {exportSuccessMsg && (
        <div className="mx-6 mt-4 flex items-center gap-2 rounded-md border border-emerald-500/35 bg-emerald-500/10 px-4 py-3 text-xs text-emerald-200">
          <CheckCircle2 className="h-4 w-4 text-emerald-400 shrink-0" />
          <span>{exportSuccessMsg}</span>
        </div>
      )}

      {/* Main Studio Grid */}
      <div className="p-6 grid grid-cols-1 gap-6 lg:grid-cols-12">
        {/* Left: Simplified One-Click Controls + Expandable Advanced Controls */}
        <div className="lg:col-span-7 space-y-5">
          {/* Highlighted 1-Click AI Recommended Match Card */}
          <div className="rounded-lg border border-blue-500/45 bg-blue-500/10 p-4 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="space-y-1 min-w-0 flex-1">
                <div className="flex items-center gap-2 text-xs font-semibold text-blue-200">
                  <Sparkles className="h-4 w-4 text-blue-400 shrink-0" />
                  <span>
                    {autoMatch.source === 'ai'
                      ? 'AI Analysis Recommended Match'
                      : 'Smart Video Match (Recommended)'}
                  </span>
                </div>
                <p className="text-xs text-slate-200 leading-relaxed">{autoMatch.reason}</p>
                <div className="flex flex-wrap items-center gap-3 pt-1 text-[11px] font-mono text-blue-200/90">
                  <span>Resize: {autoMatchTemplate.label}</span>
                  <span>·</span>
                  <span>
                    Weights: {autoMatch.presetDisplayName}
                    {activePreset.name !== autoMatch.presetName ? ' (Switch Suggested)' : ' (Active)'}
                  </span>
                </div>
              </div>

              <button
                type="button"
                disabled={isExporting || isFullyMatched}
                onClick={handleApplyOneClickMatch}
                className={`inline-flex items-center gap-1.5 rounded-md px-4 py-2 text-xs font-semibold transition-colors whitespace-nowrap shrink-0 cursor-pointer ${
                  isFullyMatched
                    ? 'border border-emerald-500/40 bg-emerald-500/20 text-emerald-200 cursor-default'
                    : 'bg-blue-600 text-white hover:bg-blue-500 shadow-sm'
                }`}
              >
                {isFullyMatched ? (
                  <>
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    <span>Matched</span>
                  </>
                ) : (
                  <>
                    <Sparkles className="h-3.5 w-3.5" />
                    <span>Match</span>
                  </>
                )}
              </button>
            </div>
          </div>

          {/* Step 1: Simple Output Aspect Ratio Picker */}
          <div className="space-y-2">
            <label className="text-xs font-semibold text-slate-200">
              1. Output Aspect Ratio
            </label>
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {EXPORT_ASPECT_RATIOS.map((spec) => {
                const selected = options.aspectRatio === spec.id;
                return (
                  <button
                    key={spec.id}
                    type="button"
                    disabled={isExporting}
                    onClick={() =>
                      setOptions((prev) => ({
                        ...prev,
                        aspectRatio: spec.id as ExportAspectRatioId,
                      }))
                    }
                    className={`rounded-md border px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 ${
                      selected
                        ? 'border-blue-500 bg-blue-500/15 text-slate-100'
                        : 'border-slate-800 bg-[#0B0F17] text-slate-400 hover:border-slate-700 hover:text-slate-200'
                    }`}
                  >
                    <div className="font-mono text-xs font-semibold">{spec.id}</div>
                    <div className="mt-0.5 text-[11px] text-slate-400 truncate">
                      {spec.subtitle.split(' / ')[0]}
                    </div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Step 2: Simple One-Click Resize Mode (Full Frame vs Optional Split/Crop) */}
          <div className="space-y-2">
            <label className="text-xs font-semibold text-slate-200">
              2. How to Fit Your Video
            </label>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
              {(
                [
                  {
                    id: 'story_cinematic_blur',
                    title: 'Full-Frame Blur (No Crop)',
                    sub: 'Whole 16:9 video resized intact',
                  },
                  {
                    id: 'clean_matte_fit',
                    title: 'Full-Frame Clean Bars',
                    sub: 'Whole video intact, matte bars',
                  },
                  {
                    id: 'tutorial_screen_pip',
                    title: 'Cam + Full Screen',
                    sub: 'Facecam top, uncropped screen',
                  },
                ] as Array<{ id: FramingTemplateId; title: string; sub: string }>
              ).map((quick) => {
                const selected = options.framingTemplateId === quick.id;
                return (
                  <button
                    key={quick.id}
                    type="button"
                    disabled={isExporting}
                    onClick={() => handleSelectTemplate(quick.id)}
                    className={`rounded-md border px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 ${
                      selected
                        ? 'border-blue-500 bg-blue-500/15 text-slate-100'
                        : 'border-slate-800 bg-[#0B0F17] text-slate-300 hover:border-slate-700'
                    }`}
                  >
                    <div className="text-xs font-semibold">{quick.title}</div>
                    <div className="mt-0.5 text-[11px] text-slate-400">{quick.sub}</div>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Step 3: AI Editor Personality & Pre-Analysis Prompt */}
          <div className="rounded-lg border border-slate-800 bg-[#0B0F17] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2 text-xs font-semibold text-slate-100">
                <UserCheck className="h-3.5 w-3.5 text-blue-400 shrink-0" />
                <span>3. AI Editor Personality &amp; Review Prompt</span>
              </div>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={isExporting}
                  onClick={() => setPromptEditorOpen((v) => !v)}
                  className={`inline-flex items-center gap-1.5 rounded border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer ${
                    promptEditorOpen || hasUnsavedPromptEdits
                      ? 'border-blue-500/50 bg-blue-500/15 text-blue-200'
                      : 'border-slate-700 bg-[#111827] text-slate-300 hover:border-slate-600'
                  }`}
                >
                  <Pencil className="h-3 w-3" />
                  <span>
                    {promptEditorOpen
                      ? 'Hide Prompt'
                      : hasUnsavedPromptEdits
                      ? 'Edit Prompt (Unsaved)'
                      : 'Edit / Save Prompt'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={isExporting || isRunningAi || job.candidates.length === 0}
                  onClick={() =>
                    void onRunAiOrganize({
                      personaId: activePersona.id,
                      personaName: activePersona.name,
                      systemPrompt: draftPrompt,
                    })
                  }
                  className="inline-flex items-center gap-1.5 rounded bg-blue-600 px-3 py-1 text-[11px] font-semibold text-white hover:bg-blue-500 disabled:opacity-40 cursor-pointer"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>
                    {isRunningAi ? 'Analyzing...' : 'Analyze & Review Cut'}
                  </span>
                </button>
              </div>
            </div>

            <div className="space-y-1.5">
              <select
                aria-label="Select AI Editor Personality"
                value={activePersona.id}
                disabled={isExporting || isRunningAi}
                onChange={(e) => onSelectPersona(e.target.value)}
                className="w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 text-xs font-medium text-slate-100 focus:border-blue-500 focus:outline-none"
              >
                {editorPersonas.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                    {p.isBuiltIn ? '' : ' (Saved Custom)'}
                  </option>
                ))}
              </select>
              <p className="text-[11px] text-slate-400">
                {activePersona.tagline}
              </p>
            </div>

            {promptEditorOpen && (
              <div className="space-y-2.5 border-t border-slate-800 pt-3">
                <div className="flex items-center justify-between text-[11px] text-slate-400">
                  <span>
                    Prompt sent to the AI editor before analyzing clusters, dialogue, weights &amp; keyframes:
                  </span>
                  <span className="font-mono text-[10px] text-slate-500 tabular-nums">
                    {draftPrompt.trim().length} / 2400 chars
                  </span>
                </div>
                <textarea
                  rows={5}
                  value={draftPrompt}
                  disabled={isExporting || isRunningAi}
                  onChange={(e) => {
                    setDraftPrompt(e.target.value);
                    setPersonaNotice(null);
                  }}
                  placeholder="Describe how your expert AI video editor should review the footage, weigh action vs. dialogue, pick cuts, and report back..."
                  className="w-full rounded-md border border-slate-700 bg-[#111827] p-2.5 text-xs leading-relaxed text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                />

                {creatingNewPersona && (
                  <div className="flex flex-wrap items-center gap-2 rounded-md border border-slate-700 bg-[#111827] p-2">
                    <input
                      type="text"
                      value={newPersonaName}
                      onChange={(e) => setNewPersonaName(e.target.value)}
                      placeholder="New personality name (e.g., Horror Stream Editor)"
                      className="min-w-[200px] flex-1 rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                    />
                    <button
                      type="button"
                      disabled={!newPersonaName.trim() || draftPrompt.trim().length < 16}
                      onClick={() => {
                        onCreatePersona(newPersonaName, draftPrompt);
                        setCreatingNewPersona(false);
                        setNewPersonaName('');
                        setPersonaNotice('Saved new personality to dropdown.');
                      }}
                      className="inline-flex items-center gap-1 rounded bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-blue-500 disabled:opacity-40 cursor-pointer"
                    >
                      <Save className="h-3 w-3" />
                      <span>Create</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setCreatingNewPersona(false);
                        setNewPersonaName('');
                      }}
                      className="rounded border border-slate-700 px-2 py-1 text-[11px] text-slate-400 hover:text-slate-200 cursor-pointer"
                    >
                      Cancel
                    </button>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={!hasUnsavedPromptEdits || draftPrompt.trim().length < 16}
                      onClick={() => {
                        onSavePersona({
                          ...activePersona,
                          systemPrompt: draftPrompt.trim(),
                        });
                        setPersonaNotice(`Saved edits to "${activePersona.name}".`);
                      }}
                      className="inline-flex items-center gap-1 rounded bg-emerald-600/90 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-40 cursor-pointer"
                    >
                      <Save className="h-3 w-3" />
                      <span>Save Changes</span>
                    </button>

                    <button
                      type="button"
                      onClick={() => setCreatingNewPersona((v) => !v)}
                      className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#111827] px-2.5 py-1 text-[11px] font-medium text-slate-200 hover:border-slate-600 cursor-pointer"
                    >
                      <Plus className="h-3 w-3" />
                      <span>Save as New</span>
                    </button>

                    {activePersona.isBuiltIn && isBuiltInModified && (
                      <button
                        type="button"
                        onClick={() => {
                          onResetPersona(activePersona.id);
                          setPersonaNotice('Restored default prompt.');
                        }}
                        className="inline-flex items-center gap-1 rounded border border-slate-700 bg-[#111827] px-2.5 py-1 text-[11px] text-slate-300 hover:text-slate-100 cursor-pointer"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>Reset Default</span>
                      </button>
                    )}

                    {!activePersona.isBuiltIn && (
                      <button
                        type="button"
                        onClick={() => onDeletePersona(activePersona.id)}
                        className="inline-flex items-center gap-1 rounded border border-red-500/35 bg-red-500/10 px-2.5 py-1 text-[11px] text-red-300 hover:bg-red-500/20 cursor-pointer"
                      >
                        <Trash2 className="h-3 w-3" />
                        <span>Delete</span>
                      </button>
                    )}
                  </div>

                  {personaNotice && (
                    <span className="text-[11px] font-medium text-emerald-300">
                      {personaNotice}
                    </span>
                  )}
                </div>
              </div>
            )}

            {/* Editor's Cut Report Back (shown after Analyze & Review Cut) */}
            {(directorPlan?.directorReport || job.session_state?.directorReport) && (
              <div className="rounded-md border border-blue-500/30 bg-blue-500/8 p-3 space-y-1">
                <div className="flex items-center gap-1.5 text-[11px] font-semibold text-blue-200">
                  <MessageSquareText className="h-3.5 w-3.5 text-blue-400 shrink-0" />
                  <span>
                    Editor&apos;s Cut Report ·{' '}
                    {directorPlan?.personaName ||
                      job.session_state?.personaName ||
                      activePersona.name}
                  </span>
                </div>
                <p className="text-xs leading-relaxed text-slate-200">
                  {directorPlan?.directorReport || job.session_state?.directorReport}
                </p>
              </div>
            )}
          </div>

          {/* Step 4: Automated Cluster Director & Production Controls (No Manual Picking Needed!) */}
          <div className="rounded-lg border border-blue-500/40 bg-[#0B0F17] p-4 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2.5">
              <div className="space-y-1 min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-slate-100">
                  <ListOrdered className="h-3.5 w-3.5 text-blue-400 shrink-0" />
                  <span>
                    {directorPlan?.selectionMode === 'manual_override'
                      ? `Manual Override Active (${selectedCandidates.length} cuts · ${selectedTotalDurationSec}s)`
                      : directorPlan
                      ? `Automated Cluster Pick #${directorPlan.pickIndex + 1}/${directorPlan.totalPicks}: ${directorPlan.winningTitle}`
                      : `Automated Final Cut (${selectedCandidates.length} cuts)`}
                  </span>
                  {directorPlan && directorPlan.selectionMode !== 'manual_override' && (
                    <span className="rounded bg-emerald-500/15 border border-emerald-500/35 px-1.5 py-0.5 font-mono text-[11px] text-emerald-300">
                      Grade {directorPlan.overallGrade}/100
                    </span>
                  )}
                </div>
                {directorPlan && (
                  <p className="text-[11px] text-slate-400 leading-relaxed">
                    {directorPlan.rationale} Evaluated {directorPlan.totalCandidatesEvaluated} candidates across {directorPlan.clusters.length} signature cluster{directorPlan.clusters.length === 1 ? '' : 's'}
                    {directorPlan.mergedBurstCount > 0
                      ? ` and merged ${directorPlan.mergedBurstCount} adjacent action burst${directorPlan.mergedBurstCount === 1 ? '' : 's'}`
                      : ''}.
                  </p>
                )}
              </div>

              <div className="flex items-center gap-1.5 shrink-0">
                {directorPlan?.selectionMode === 'manual_override' ? (
                  <button
                    type="button"
                    disabled={isExporting || isRunningAi}
                    onClick={onReturnToAutoDirector}
                    className="inline-flex items-center gap-1.5 rounded border border-blue-500/50 bg-blue-500/20 px-2.5 py-1.5 text-[11px] font-semibold text-blue-100 hover:bg-blue-500/30 cursor-pointer"
                  >
                    <Sparkles className="h-3 w-3 text-blue-300" />
                    <span>Restore Auto-Cut</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={isExporting || isRunningAi || job.candidates.length === 0}
                    onClick={onAutoCutAgain}
                    title="Cycle immediately to the next highest-graded cluster combination"
                    className="inline-flex items-center gap-1.5 rounded border border-blue-500/45 bg-blue-500/15 px-2.5 py-1.5 text-[11px] font-semibold text-blue-100 hover:bg-blue-500/25 disabled:opacity-40 cursor-pointer"
                  >
                    <RefreshCw className="h-3 w-3 text-blue-400" />
                    <span>Auto-Cut Again</span>
                  </button>
                )}
              </div>
            </div>

            {/* Signature Cluster Breakdown + Scene & Dialogue Intelligence Readout */}
            {directorPlan && directorPlan.clusters.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex flex-wrap gap-1.5">
                  {directorPlan.clusters.map((cl) => (
                    <span
                      key={cl.clusterId}
                      className="inline-flex items-center gap-1.5 rounded border border-slate-800 bg-[#111827] px-2 py-1 text-[11px] text-slate-300"
                    >
                      <span className="font-medium text-slate-200">{cl.label}</span>
                      <span className="font-mono text-[10px] text-blue-400">
                        {cl.selectedCount}/{cl.memberCount} picked
                      </span>
                      <span className="font-mono text-[10px] text-slate-500">
                        ({cl.avgGrade})
                      </span>
                    </span>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-mono text-slate-400">
                  <span>
                    AFK Filter:{' '}
                    <strong className="text-slate-200">
                      {(directorPlan.afkSecondsFiltered ?? 0) > 0
                        ? `${directorPlan.afkSecondsFiltered}s skipped (${directorPlan.afkWindowsDetected ?? 0} idle window${(directorPlan.afkWindowsDetected ?? 0) === 1 ? '' : 's'})`
                        : '0s idle'}
                    </strong>
                  </span>
                  <span>·</span>
                  <span>
                    Repetitive Scenes:{' '}
                    <strong className="text-slate-200">
                      {directorPlan.repetitiveScenesFiltered ?? 0} deduplicated
                    </strong>
                  </span>
                  <span>·</span>
                  <span>
                    Captions:{' '}
                    <strong className="text-emerald-300">
                      {(directorPlan.dialogueAnalyzedCount ?? 0) > 0
                        ? `${directorPlan.dialogueAnalyzedCount} dialogue clips · Kinetic 1–3w`
                        : 'Dialogue + AI Scene (Zero Notes)'}
                    </strong>
                  </span>
                </div>
              </div>
            )}

            {/* Stitched Final Cut Sequence Preview Strip */}
            {selectedCandidates.length > 0 && (
              <div className="flex flex-wrap items-center gap-1.5 pt-0.5">
                {options.includeIntroCard && (
                  <span className="rounded border border-blue-500/35 bg-blue-500/10 px-2 py-0.5 font-mono text-[10px] text-blue-200">
                    INTRO (1.5s)
                  </span>
                )}
                {selectedCandidates.map((cand, idx) => (
                  <span
                    key={cand.id}
                    className="inline-flex items-center gap-1 rounded border border-slate-800 bg-[#111827] px-2 py-0.5 font-mono text-[10px] text-slate-300 tabular-nums"
                  >
                    <span className="text-blue-400 font-semibold">#{idx + 1}</span>
                    <span>
                      {formatTimestamp(cand.start_sec)}–{formatTimestamp(cand.end_sec)}
                    </span>
                  </span>
                ))}
                {options.includeOutroCard && (
                  <span className="rounded border border-blue-500/35 bg-blue-500/10 px-2 py-0.5 font-mono text-[10px] text-blue-200">
                    OUTRO (1.5s)
                  </span>
                )}
              </div>
            )}

            {/* Automated Transitions, Intro/Outro & AI Grading Row */}
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-slate-800/80 pt-2.5 text-[11px] text-slate-300">
              <div className="inline-flex items-center gap-1.5">
                <span className="text-slate-400">Transitions:</span>
                <select
                  value={options.transitionStyle}
                  disabled={isExporting}
                  onChange={(e) =>
                    setOptions((prev) => ({
                      ...prev,
                      transitionStyle: e.target.value as ExportTransitionStyle,
                    }))
                  }
                  className="rounded border border-slate-700 bg-[#111827] px-2 py-0.5 text-[11px] text-slate-100"
                >
                  <option value="auto">Auto (Cluster Pacing)</option>
                  <option value="crossfade">Smooth Crossfade</option>
                  <option value="flash_cut">Action Flash-Cut</option>
                  <option value="dip_to_black">Dip to Black</option>
                  <option value="hard_cut">Instant Hard Cut</option>
                </select>
              </div>

              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={options.includeIntroCard && options.includeOutroCard}
                  disabled={isExporting}
                  onChange={(e) =>
                    setOptions((prev) => ({
                      ...prev,
                      includeIntroCard: e.target.checked,
                      includeOutroCard: e.target.checked,
                    }))
                  }
                  className="rounded border-slate-600 bg-slate-900 accent-blue-500"
                />
                <span>Auto Intro &amp; Outro</span>
              </label>

              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={options.captionStyle !== 'off'}
                  disabled={isExporting}
                  onChange={(e) =>
                    setOptions((prev) => ({
                      ...prev,
                      captionStyle: e.target.checked ? 'bold_gaming' : 'off',
                    }))
                  }
                  className="rounded border-slate-600 bg-slate-900 accent-blue-500"
                />
                <span>Auto Captions</span>
              </label>

              <label className="inline-flex items-center gap-1.5 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoOrganizeBeforeFinalCut}
                  disabled={isExporting || isRunningAi}
                  onChange={(e) => setAutoOrganizeBeforeFinalCut(e.target.checked)}
                  className="rounded border-slate-600 bg-slate-900 accent-blue-500"
                />
                <span>AI Grade Before Export</span>
              </label>
            </div>
          </div>

          {/* Progress Bar while Rendering */}
          {isExporting && exportProgress && (
            <div className="rounded-md border border-blue-500/40 bg-blue-500/10 p-4 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-blue-100">
                  {exportProgress.totalClips && exportProgress.totalClips > 1
                    ? `Cut ${exportProgress.clipIndex}/${exportProgress.totalClips} · `
                    : ''}
                  {exportProgress.phase === 'seeking'
                    ? 'Preparing video stream...'
                    : exportProgress.phase === 'audio'
                    ? 'Extracting & encoding synchronized audio...'
                    : exportProgress.phase === 'finalizing'
                    ? 'Finalizing seekable MP4 index...'
                    : `GPU Encoding ${options.aspectRatio} Final Cut (${exportProgress.currentClipSec}s / ${exportProgress.totalClipSec}s)`}
                </span>
                <span className="font-mono text-blue-200 tabular-nums">
                  {exportProgress.percent}% · ~{exportProgress.etaSec}s left
                </span>
              </div>
              <div className="h-2 w-full rounded-full bg-slate-900 overflow-hidden">
                <div
                  className="h-full bg-blue-500 transition-all duration-150"
                  style={{ width: `${exportProgress.percent}%` }}
                />
              </div>
              <div className="flex items-center justify-between">
                <span className="font-mono text-[11px] text-blue-300/80">
                  {exportProgress.encoderLabel ?? recorderFormat.label}
                </span>
                <button
                  type="button"
                  onClick={handleCancelExport}
                  className="inline-flex items-center gap-1.5 rounded border border-red-500/40 bg-red-500/15 px-3 py-1 text-xs font-medium text-red-200 hover:bg-red-500/25 cursor-pointer"
                >
                  <Square className="h-3 w-3" />
                  <span>Cancel Export</span>
                </button>
              </div>
            </div>
          )}

          {/* Primary 1-Click Automated Export Actions */}
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              disabled={!sourceFile || selectedCandidates.length === 0 || isExporting || isRunningAi}
              onClick={() => void runStitchedFinalCutExport()}
              className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-5 py-2.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer shadow-sm"
            >
              <Film className="h-3.5 w-3.5" />
              <span>
                {isRunningAi
                  ? 'Grading Clusters & Organizing...'
                  : `1-Click Auto-Cut & Export Final Cut (${selectedCandidates.length} Cuts · ${(
                      selectedTotalDurationSec +
                      (options.includeIntroCard ? 1.5 : 0) +
                      (options.includeOutroCard ? 1.5 : 0)
                    ).toFixed(1)}s .mp4)`}
              </span>
            </button>

            <button
              type="button"
              disabled={isExporting || isRunningAi || job.candidates.length === 0}
              onClick={onAutoCutAgain}
              className="inline-flex items-center gap-1.5 rounded-md border border-blue-500/45 bg-blue-500/15 px-3.5 py-2.5 text-xs font-semibold text-blue-100 hover:bg-blue-500/25 disabled:opacity-40 cursor-pointer"
            >
              <RefreshCw className="h-3.5 w-3.5 text-blue-400" />
              <span>Auto-Cut Again</span>
            </button>

            <button
              type="button"
              onClick={onToggleManualOverride}
              className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 bg-slate-800/70 px-3.5 py-2.5 text-xs font-medium text-slate-300 hover:bg-slate-700 cursor-pointer"
            >
              <Sliders className="h-3.5 w-3.5 text-slate-400" />
              <span>
                {manualOverrideOpen
                  ? 'Hide Manual Picker'
                  : `Manual Pick (${job.candidates.length})`}
              </span>
            </button>
          </div>

          {/* Collapsible Manual / Advanced Controls Drawer */}
          <div className="border-t border-slate-800/80 pt-3">
            <button
              type="button"
              onClick={() => setShowAdvancedControls((v) => !v)}
              className="inline-flex items-center gap-2 text-xs font-medium text-slate-300 hover:text-slate-100 cursor-pointer"
            >
              <Sliders className="h-3.5 w-3.5 text-blue-400" />
              <span>Manual Crop Templates, Captions, Trim &amp; FFmpeg Options</span>
              {showAdvancedControls ? (
                <ChevronUp className="h-3.5 w-3.5 text-slate-400" />
              ) : (
                <ChevronDown className="h-3.5 w-3.5 text-slate-400" />
              )}
            </button>

            {showAdvancedControls && (
              <div className="mt-4 space-y-5 rounded-lg border border-slate-800 bg-[#0B0F17]/80 p-4">
                {/* Full 7-Template Grid (including optional zoomed/split crops) */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                      <LayoutGrid className="h-3.5 w-3.5 text-blue-400" />
                      <span>All Framing &amp; Optional Crop Pre-Templates</span>
                    </label>
                    <span className="text-[11px] text-slate-400">PAR 1:1 · Zero Stretch</span>
                  </div>
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {FRAMING_TEMPLATES.map((tpl) => {
                      const isSelected = options.framingTemplateId === tpl.id;
                      const isRecommended = autoMatch.framingTemplateId === tpl.id;
                      return (
                        <button
                          key={tpl.id}
                          type="button"
                          disabled={isExporting}
                          onClick={() => handleSelectTemplate(tpl.id)}
                          className={`rounded-md border px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 ${
                            isSelected
                              ? 'border-blue-500 bg-blue-500/15 text-slate-100'
                              : 'border-slate-800 bg-[#111827] text-slate-300 hover:border-slate-700 hover:text-slate-100'
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-xs font-semibold truncate">{tpl.label}</span>
                            <span className="text-[10px] font-mono uppercase text-slate-400 shrink-0">
                              {isRecommended ? 'AI Match' : tpl.category}
                            </span>
                          </div>
                          <div className="mt-0.5 text-[11px] text-slate-400 line-clamp-2">
                            {tpl.bestFor}
                          </div>
                        </button>
                      );
                    })}
                  </div>
                </div>

                {/* Facecam Corner + Resolution Row */}
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <label className="text-xs font-semibold text-slate-200">
                      Facecam Source Corner {!activeTemplate.usesFacecam && '(Split Templates)'}
                    </label>
                    <div className="grid grid-cols-2 gap-1.5">
                      {(
                        [
                          { id: 'top_right', label: 'Top-Right' },
                          { id: 'top_left', label: 'Top-Left' },
                          { id: 'bottom_right', label: 'Bottom-Right' },
                          { id: 'bottom_left', label: 'Bottom-Left' },
                        ] as Array<{ id: FacecamCorner; label: string }>
                      ).map((corner) => {
                        const selected = options.facecamCorner === corner.id;
                        return (
                          <button
                            key={corner.id}
                            type="button"
                            disabled={isExporting || !activeTemplate.usesFacecam}
                            onClick={() =>
                              setOptions((prev) => ({ ...prev, facecamCorner: corner.id }))
                            }
                            className={`rounded border px-2.5 py-1.5 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40 ${
                              selected
                                ? 'border-blue-500 bg-blue-500/20 text-blue-100'
                                : 'border-slate-700 bg-[#111827] text-slate-300 hover:border-slate-600'
                            }`}
                          >
                            {corner.label}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  <div className="space-y-2">
                    <label className="text-xs font-semibold text-slate-200">
                      Resolution &amp; Bitrate
                    </label>
                    <select
                      value={options.quality}
                      disabled={isExporting}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          quality: e.target.value as 'standard' | 'high',
                        }))
                      }
                      className="w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                    >
                      <option value="standard">Standard (720p base · 6 Mbps GPU · Fast)</option>
                      <option value="high">High (1080p base · 12 Mbps GPU · Crisp)</option>
                    </select>
                  </div>
                </div>

                {/* Horizontal Pan Slider */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-medium text-slate-300">
                      Horizontal Focus Pan (for Zoomed Crop Templates)
                    </span>
                    <span className="font-mono text-slate-400 tabular-nums">
                      {options.horizontalPan === 0
                        ? 'Center (0%)'
                        : options.horizontalPan < 0
                        ? `Left (${Math.round(options.horizontalPan * 100)}%)`
                        : `Right (+${Math.round(options.horizontalPan * 100)}%)`}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={-1}
                    max={1}
                    step={0.05}
                    value={options.horizontalPan}
                    disabled={isExporting}
                    onChange={(e) =>
                      setOptions((prev) => ({ ...prev, horizontalPan: Number(e.target.value) }))
                    }
                    className="w-full accent-blue-500"
                  />
                </div>

                {/* Captions & Title Overlay Settings */}
                <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                  <div className="space-y-2">
                    <label className="text-xs font-semibold text-slate-200">
                      Burned-In Captions
                    </label>
                    <select
                      value={options.captionStyle}
                      disabled={isExporting}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          captionStyle: e.target.value as ExportCaptionStyle,
                        }))
                      }
                      className="w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                    >
                      <option value="bold_gaming">Bold Gaming Subtitles (Outline + Accent)</option>
                      <option value="clean_bar">Clean Lower-Third Bar</option>
                      <option value="off">Off (Clean Video Only)</option>
                    </select>
                  </div>

                  <div className="space-y-2">
                    <label className="text-xs font-semibold text-slate-200">
                      Caption Position
                    </label>
                    <select
                      value={options.captionPosition}
                      disabled={isExporting || options.captionStyle === 'off'}
                      onChange={(e) =>
                        setOptions((prev) => ({
                          ...prev,
                          captionPosition: e.target.value as ExportCaptionPosition,
                        }))
                      }
                      className="w-full rounded-md border border-slate-700 bg-[#111827] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-40"
                    >
                      <option value="bottom">Bottom Safe Zone</option>
                      <option value="middle">Center Overlay</option>
                      <option value="top">Upper Banner Zone</option>
                    </select>
                  </div>
                </div>

                {/* Toggles: Hook Title + Audio */}
                <div className="flex flex-wrap items-center gap-5 pt-1 text-xs text-slate-300">
                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={options.showHookTitle}
                      disabled={isExporting}
                      onChange={(e) =>
                        setOptions((prev) => ({ ...prev, showHookTitle: e.target.checked }))
                      }
                      className="rounded border-slate-600 bg-slate-900 accent-blue-500"
                    />
                    <span>Burn Hook Title (first 3.5s)</span>
                  </label>

                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={options.includeAudio}
                      disabled={isExporting}
                      onChange={(e) =>
                        setOptions((prev) => ({ ...prev, includeAudio: e.target.checked }))
                      }
                      className="rounded border-slate-600 bg-slate-900 accent-blue-500"
                    />
                    <span>Include Synchronized Audio (AAC / Opus)</span>
                  </label>

                  <label className="inline-flex items-center gap-2 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={options.normalizeAudio}
                      disabled={isExporting || !options.includeAudio}
                      onChange={(e) =>
                        setOptions((prev) => ({ ...prev, normalizeAudio: e.target.checked }))
                      }
                      className="rounded border-slate-600 bg-slate-900 accent-blue-500"
                    />
                    <span>Audio Compressor Leveling</span>
                  </label>
                </div>

                {/* Active Clip Trim & Text Overrides */}
                {activeCandidate && (
                  <div className="rounded-md border border-slate-800 bg-[#111827] p-3.5 space-y-3">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-slate-200">
                        Fine-Tune Active Cut ({activeCandidate.narrative_primary_family})
                      </span>
                      <span className="font-mono text-xs text-slate-400 tabular-nums">
                        Length: {Math.max(1, Number((activeCandidate.end_sec - activeCandidate.start_sec).toFixed(1)))}s
                      </span>
                    </div>

                    <div className="grid grid-cols-2 gap-3">
                      <div className="space-y-1">
                        <label className="text-[11px] text-slate-400">
                          Start ({formatTimestamp(activeCandidate.start_sec)})
                        </label>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min={0}
                            max={Math.max(0, activeCandidate.end_sec - 1)}
                            value={activeCandidate.start_sec}
                            disabled={isExporting}
                            onChange={(e) => {
                              const nextStart = Math.max(
                                0,
                                Math.min(Number(e.target.value) || 0, activeCandidate.end_sec - 1)
                              );
                              onUpdateCandidateTiming(
                                activeCandidate.id,
                                nextStart,
                                activeCandidate.end_sec
                              );
                            }}
                            className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 font-mono text-xs text-slate-100"
                          />
                          <button
                            type="button"
                            disabled={isExporting}
                            onClick={() =>
                              onUpdateCandidateTiming(
                                activeCandidate.id,
                                Math.max(0, activeCandidate.start_sec - 2),
                                activeCandidate.end_sec
                              )
                            }
                            className="rounded border border-slate-700 bg-slate-800 px-2 py-1.5 text-[11px] text-slate-200 hover:bg-slate-700 cursor-pointer"
                          >
                            -2s
                          </button>
                        </div>
                      </div>

                      <div className="space-y-1">
                        <label className="text-[11px] text-slate-400">
                          End ({formatTimestamp(activeCandidate.end_sec)})
                        </label>
                        <div className="flex items-center gap-1.5">
                          <input
                            type="number"
                            min={activeCandidate.start_sec + 1}
                            max={Math.max(activeCandidate.start_sec + 1, job.source_duration_sec)}
                            value={activeCandidate.end_sec}
                            disabled={isExporting}
                            onChange={(e) => {
                              const nextEnd = Math.min(
                                job.source_duration_sec,
                                Math.max(
                                  activeCandidate.start_sec + 1,
                                  Number(e.target.value) || activeCandidate.start_sec + 1
                                )
                              );
                              onUpdateCandidateTiming(
                                activeCandidate.id,
                                activeCandidate.start_sec,
                                nextEnd
                              );
                            }}
                            className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 font-mono text-xs text-slate-100"
                          />
                          <button
                            type="button"
                            disabled={isExporting}
                            onClick={() =>
                              onUpdateCandidateTiming(
                                activeCandidate.id,
                                activeCandidate.start_sec,
                                Math.min(job.source_duration_sec, activeCandidate.end_sec + 2)
                              )
                            }
                            className="rounded border border-slate-700 bg-slate-800 px-2 py-1.5 text-[11px] text-slate-200 hover:bg-slate-700 cursor-pointer"
                          >
                            +2s
                          </button>
                        </div>
                      </div>
                    </div>

                    <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                      <input
                        type="text"
                        value={options.hookTitleOverride ?? ''}
                        disabled={isExporting}
                        placeholder={`Hook Title: ${activeHookTitle}`}
                        onChange={(e) =>
                          setOptions((prev) => ({ ...prev, hookTitleOverride: e.target.value }))
                        }
                        className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                      />
                      <input
                        type="text"
                        value={options.captionOverride ?? ''}
                        disabled={isExporting}
                        placeholder="Custom burned caption text (optional)"
                        onChange={(e) =>
                          setOptions((prev) => ({ ...prev, captionOverride: e.target.value }))
                        }
                        className="w-full rounded border border-slate-700 bg-[#0B0F17] px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                      />
                    </div>
                  </div>
                )}

                {/* Secondary Utility Exports (Single Clip, Separate Batch, SRT, FFmpeg .BAT, Cutlist JSON) */}
                <div className="flex flex-wrap items-center gap-2 border-t border-slate-800 pt-3">
                  <button
                    type="button"
                    disabled={!sourceFile || !activeCandidate || isExporting || isRunningAi}
                    onClick={() => activeCandidate && runVideoExport([activeCandidate], false)}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/70 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                  >
                    <Scissors className="h-3.5 w-3.5" />
                    <span>Export Single Active Clip</span>
                  </button>

                  <button
                    type="button"
                    disabled={
                      !sourceFile ||
                      !allowBatchExport ||
                      selectedCandidates.length === 0 ||
                      isExporting ||
                      isRunningAi
                    }
                    onClick={() => runVideoExport(selectedCandidates, true)}
                    title={
                      allowBatchExport
                        ? `Export all ${selectedCandidates.length} selected clips as separate MP4 files`
                        : 'Disable Test Mode (Full Mode 50 GB) to export separate individual clip files'
                    }
                    className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/70 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                  >
                    <Film className="h-3.5 w-3.5" />
                    <span>
                      {allowBatchExport
                        ? `Export ${selectedCandidates.length} Separate Clips`
                        : 'Separate Clips (Full Mode)'}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={!activeCandidate}
                    onClick={handleDownloadActiveSrt}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/70 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                  >
                    <Subtitles className="h-3.5 w-3.5" />
                    <span>Download .SRT</span>
                  </button>

                  <button
                    type="button"
                    disabled={selectedCandidates.length === 0}
                    onClick={handleDownloadFfmpegBat}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/70 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
                  >
                    <Terminal className="h-3.5 w-3.5" />
                    <span>Windows FFmpeg .BAT ({useAmdFfmpeg ? 'AMD GPU' : 'CPU'})</span>
                  </button>

                  <label className="inline-flex items-center gap-1.5 text-[11px] text-slate-400 px-1 cursor-pointer">
                    <input
                      type="checkbox"
                      checked={useAmdFfmpeg}
                      onChange={(e) => setUseAmdFfmpeg(e.target.checked)}
                      className="accent-blue-500"
                    />
                    <span>AMD AMF</span>
                  </label>

                  <button
                    type="button"
                    disabled={!activeCandidate}
                    onClick={() => onExportCutlistJson(allowBatchExport)}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-800 bg-[#111827] px-3 py-1.5 text-xs text-slate-400 hover:text-slate-200 disabled:opacity-40 cursor-pointer"
                  >
                    <FileJson className="h-3.5 w-3.5" />
                    <span>Cutlist JSON</span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>

        {/* Right: Live Aspect-Ratio & Caption Frame Preview */}
        <div className="lg:col-span-5 flex flex-col items-center justify-center rounded-lg border border-slate-800 bg-[#090D14] p-4 space-y-3">
          <div className="w-full flex items-center justify-between text-[11px] font-mono text-slate-400">
            <span>LIVE FRAMING · PAR 1:1 (ZERO STRETCH)</span>
            <span>
              {options.aspectRatio} · {dimensions.width}×{dimensions.height}
            </span>
          </div>

          {sourcePreviewUrl && activeCandidate ? (
            <div className="flex items-center justify-center min-h-[260px] w-full">
              <canvas
                ref={previewCanvasRef}
                className="max-h-[340px] max-w-full rounded border border-slate-700 shadow-lg bg-black"
              />
            </div>
          ) : (
            <div className="flex flex-col items-center justify-center min-h-[260px] w-full text-center px-6 space-y-2 border border-dashed border-slate-800 rounded-md">
              <Film className="h-7 w-7 text-slate-600" />
              <div className="text-xs font-medium text-slate-300">
                {options.aspectRatio} Output Frame ({dimensions.width} × {dimensions.height})
              </div>
              <p className="text-[11px] text-slate-500 max-w-xs">
                Load a local video file to preview full-frame resizing (nothing cut off) and burned-in captions before GPU MP4 export.
              </p>
            </div>
          )}

          <div className="w-full text-[11px] text-slate-400 text-center space-y-0.5">
            <div className="font-medium text-slate-300">
              {activeTemplate.label} (PAR 1:1 · Zero Stretch)
            </div>
            <div className="text-slate-500">{activeTemplate.bestFor}</div>
          </div>
        </div>
      </div>

      {/* Rendered Exported Video Clips Shelf */}
      {artifacts.length > 0 && (
        <div className="border-t border-slate-800 bg-[#0E1420] p-6 space-y-4">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-semibold text-slate-100">
              Exported Video Clips ({artifacts.length})
            </h4>
            <span className="text-xs text-slate-400">
              Standards-compliant seekable MP4 · ready for Windows Media Player, VLC &amp; mobile
            </span>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
            <div className="lg:col-span-5 space-y-2 max-h-72 overflow-y-auto pr-1">
              {artifacts.map((art) => {
                const isSelected = activePreviewArtifact?.id === art.id;
                return (
                  <div
                    key={art.id}
                    className={`rounded-md border p-3 flex items-center justify-between gap-3 transition-colors ${
                      isSelected
                        ? 'border-blue-500/60 bg-blue-500/10'
                        : 'border-slate-800 bg-[#111827]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setPreviewArtifactId(art.id)}
                      className="min-w-0 flex-1 text-left cursor-pointer"
                    >
                      <div className="flex items-center gap-1.5 text-xs font-medium text-slate-100 truncate">
                        <Play className="h-3 w-3 text-blue-400 shrink-0" />
                        <span className="truncate">{art.fileName}</span>
                      </div>
                      <div className="mt-1 font-mono text-[11px] text-slate-400 tabular-nums">
                        {art.aspectRatio} · {art.width}×{art.height} · {art.durationSec}s · {formatBytes(art.sizeBytes)}
                      </div>
                      <div
                        className={`mt-0.5 inline-flex items-center gap-1 font-mono text-[10px] ${
                          art.audioIncluded ? 'text-emerald-400' : 'text-amber-300'
                        }`}
                      >
                        <Volume2 className="h-3 w-3 shrink-0" />
                        <span>
                          {art.encoderUsed} · {art.audioIncluded ? 'Audio Synced' : 'Video Only'}
                        </span>
                      </div>
                      {art.audioNote && (
                        <div className="mt-1 text-[10px] text-amber-300/90 leading-snug">
                          {art.audioNote}
                        </div>
                      )}
                    </button>

                    <div className="flex items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => triggerBlobDownload(art.blob, art.fileName)}
                        title="Download video file"
                        className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] font-medium text-slate-100 hover:bg-slate-700 cursor-pointer"
                      >
                        <Download className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          triggerBlobDownload(
                            new Blob([art.srtContent], { type: 'text/plain;charset=utf-8' }),
                            art.srtFileName
                          )
                        }
                        title="Download SRT captions"
                        className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-[11px] text-slate-300 hover:bg-slate-700 cursor-pointer"
                      >
                        SRT
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>

            {activePreviewArtifact && (
              <div className="lg:col-span-7 rounded-md border border-slate-800 bg-black p-3 flex flex-col items-center justify-center space-y-2">
                <video
                  key={activePreviewArtifact.id}
                  src={activePreviewArtifact.objectUrl}
                  controls
                  className="max-h-72 max-w-full rounded bg-black"
                />
                <div className="text-[11px] font-mono text-slate-400">
                  {activePreviewArtifact.fileName} · {activePreviewArtifact.encoderUsed}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
