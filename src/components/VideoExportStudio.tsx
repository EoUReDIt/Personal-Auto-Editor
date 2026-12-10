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
  generateWindowsFfmpegBatchScript,
  getExportDimensions,
  getFramingTemplate,
  triggerBlobDownload,
  type ExportAspectRatioId,
  type ExportCaptionPosition,
  type ExportCaptionStyle,
  type ExportedVideoArtifact,
  type VideoExportOptions,
  type VideoExportProgress,
} from '../engine/videoExporter';
import { mapHorizontalCropToPan } from '../engine/aiResponseParser';
import { recordClientRunLog } from '../utils/runLogClient';
import type {
  ClipCandidate,
  CutBenchSettings,
  DryRunJobRecord,
  FacecamCorner,
  FramingTemplateId,
  PresetConfig,
} from '../types/cutbench';

interface VideoExportStudioProps {
  job: DryRunJobRecord;
  activeCandidate: ClipCandidate | null;
  activePreset: PresetConfig;
  sourceFile: File | null;
  sourcePreviewUrl: string | null;
  allowBatchExport: boolean;
  maxFileSizeLabel: string;
  settings: CutBenchSettings;
  onPickLocalFile: () => void;
  onUpdateCandidateTiming: (candidateId: string, startSec: number, endSec: number) => void;
  onPersistExportOptions: (opts: VideoExportOptions) => void;
  onExportCutlistJson: (batch: boolean) => void;
}

export function VideoExportStudio({
  job,
  activeCandidate,
  activePreset,
  sourceFile,
  sourcePreviewUrl,
  allowBatchExport,
  maxFileSizeLabel,
  settings,
  onPickLocalFile,
  onUpdateCandidateTiming,
  onPersistExportOptions,
  onExportCutlistJson,
}: VideoExportStudioProps) {
  const [options, setOptions] = useState<VideoExportOptions>(() => ({
    ...DEFAULT_VIDEO_EXPORT_OPTIONS,
    ...((job.session_state?.exportOptions as Partial<VideoExportOptions> | undefined) ?? {}),
  }));
  const [isExporting, setIsExporting] = useState(false);
  const [exportProgress, setExportProgress] = useState<VideoExportProgress | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSuccessMsg, setExportSuccessMsg] = useState<string | null>(null);
  const [artifacts, setArtifacts] = useState<ExportedVideoArtifact[]>([]);
  const [previewArtifactId, setPreviewArtifactId] = useState<string | null>(null);
  const [useAmdFfmpeg, setUseAmdFfmpeg] = useState<boolean>(true);

  const abortRef = useRef<AbortController | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const hiddenPreviewVideoRef = useRef<HTMLVideoElement | null>(null);

  const recorderFormat = useMemo(() => detectBestRecorderFormat(), []);
  const selectedCandidates = useMemo(
    () => job.candidates.filter((c) => c.status === 'selected'),
    [job.candidates]
  );

  const dimensions = useMemo(
    () => getExportDimensions(options.aspectRatio, options.quality),
    [options.aspectRatio, options.quality]
  );

  const activeTemplate = useMemo(
    () => getFramingTemplate(options.framingTemplateId),
    [options.framingTemplateId]
  );

  const recommendedTemplate = useMemo(
    () => getFramingTemplate(activePreset.cutting_rules.recommended_framing_template),
    [activePreset.cutting_rules.recommended_framing_template]
  );

  function handleSelectTemplate(templateId: FramingTemplateId) {
    const spec = getFramingTemplate(templateId);
    setOptions((prev) => ({
      ...prev,
      framingTemplateId: spec.id,
      framingMode: spec.framingMode,
    }));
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
      options.captionOverride
    );
  }, [activeCandidate, job.transcript_segments, job.clip_content, options.captionOverride]);

  // Cleanup exported object URLs on unmount
  useEffect(() => {
    return () => {
      artifacts.forEach((a) => URL.revokeObjectURL(a.objectUrl));
    };
  }, []);

  // Hydrate persisted export options when switching jobs or loading a saved session (ISS-004)
  useEffect(() => {
    const saved = job.session_state?.exportOptions as Partial<VideoExportOptions> | undefined;
    if (saved) {
      setOptions((prev) => ({
        ...DEFAULT_VIDEO_EXPORT_OPTIONS,
        ...prev,
        ...saved,
      }));
    }
  }, [job.id]);

  // Persist export studio options to IndexedDB whenever user tunes aspect ratio, template, captions, etc.
  useEffect(() => {
    const timer = window.setTimeout(() => {
      onPersistExportOptions(options);
    }, 350);
    return () => window.clearTimeout(timer);
  }, [options]);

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
        activeCaptions[0]?.text ?? null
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

        // Automatically trigger browser download of the rendered video clip
        triggerBlobDownload(artifact.blob, artifact.fileName);

        void recordClientRunLog({
          category: 'video_export',
          level: 'info',
          mode: settings.isTestMode ? 'test_mode_1gb' : 'full_mode_50gb',
          dry_run: false,
          provider_mode: settings.providerMode,
          runOutcome: 'completed',
          summary: `Exported cut video ${artifact.fileName} (${artifact.aspectRatio}, ${artifact.durationSec}s, ${formatBytes(artifact.sizeBytes)}).`,
          details: {
            job_id: job.id,
            candidate_id: cand.id,
            file_name: artifact.fileName,
            mime_type: artifact.mimeType,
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

      setExportSuccessMsg(
        isBatch
          ? `Auto-cut completed: exported ${createdNow.length} video clip${createdNow.length === 1 ? '' : 's'} (${options.aspectRatio}).`
          : `Exported ${createdNow[0].fileName} (${formatBytes(createdNow[0].sizeBytes)} · ${options.aspectRatio}).`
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
              Auto-Cutter &amp; Video Export Studio
            </h3>
          </div>
          <p className="mt-1 text-xs text-slate-400">
            Cuts real video clips from your local file with aspect-ratio reframing, burned-in captions, audio leveling, and native {recorderFormat.label} export.
          </p>
        </div>

        <div className="text-right font-mono text-xs text-slate-400 tabular-nums">
          <div>Output: {dimensions.width} × {dimensions.height} ({options.aspectRatio})</div>
          <div className="text-slate-500">Encoder: {recorderFormat.label}</div>
        </div>
      </div>

      {/* Missing real file banner */}
      {!sourceFile && (
        <div className="mx-6 mt-5 flex flex-col gap-3 rounded-lg border border-blue-500/35 bg-blue-500/10 p-4 sm:flex-row sm:items-center sm:justify-between">
          <div className="space-y-1">
            <div className="text-sm font-medium text-blue-100">
              Load a Local Video File to Cut &amp; Export Real Video
            </div>
            <p className="text-xs text-blue-200/80">
              This job is currently a virtual dry run (no source video attached). Select an MP4, WebM, or MOV file (up to {maxFileSizeLabel}) and the auto-cutter will cut, reframe, caption, and export real video files straight from disk.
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
        {/* Left: Export Settings & Trim Controls */}
        <div className="lg:col-span-7 space-y-5">
          {/* Aspect Ratio Selector */}
          <div className="space-y-2">
            <label className="text-xs font-semibold text-slate-200">
              Output Aspect Ratio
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

          {/* Active Preset Cutting & AFK Context + One-Click Template Match */}
          <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-md border border-slate-800 bg-[#0B0F17] px-3.5 py-2.5">
            <div className="space-y-0.5 text-xs">
              <div className="flex flex-wrap items-center gap-2 text-slate-200 font-medium">
                <Sparkles className="h-3.5 w-3.5 text-blue-400 shrink-0" />
                <span>Preset: {activePreset.display_name}</span>
                <span className="font-mono text-[11px] text-slate-400">
                  · {activePreset.cutting_rules.clip_min_sec}–{activePreset.cutting_rules.clip_max_sec}s clips
                </span>
              </div>
              <div className="text-[11px] text-slate-400">
                {activePreset.cutting_rules.afk_silence_removal
                  ? `AFK/Dead-Air Trim: >= ${activePreset.cutting_rules.min_afk_gap_sec}s below ${activePreset.cutting_rules.silence_threshold_db} dB`
                  : 'AFK/Silence Trim: Off'}
                {activePreset.cutting_rules.preserve_dramatic_pauses
                  ? ' · Dramatic Pauses Protected'
                  : ' · Tight Jump-Cut Pacing'}
              </div>
            </div>
            <button
              type="button"
              disabled={isExporting || options.framingTemplateId === recommendedTemplate.id}
              onClick={() => handleSelectTemplate(recommendedTemplate.id)}
              className="rounded border border-blue-500/40 bg-blue-500/15 px-2.5 py-1.5 text-[11px] font-medium text-blue-100 hover:bg-blue-500/25 disabled:opacity-45 cursor-pointer whitespace-nowrap shrink-0"
            >
              {options.framingTemplateId === recommendedTemplate.id
                ? `Matched: ${recommendedTemplate.label}`
                : `Match Template: ${recommendedTemplate.label}`}
            </button>
          </div>

          {/* Smart Framing & Crop Pre-Templates (Gaming + General) */}
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <label className="inline-flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                <LayoutGrid className="h-3.5 w-3.5 text-blue-400" />
                <span>Framing &amp; Crop Pre-Templates (PAR 1:1 · Zero Stretch)</span>
              </label>
              <span className="text-[11px] text-slate-400">
                Guides both live crop &amp; AI analysis
              </span>
            </div>
            <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
              {FRAMING_TEMPLATES.map((tpl) => {
                const isSelected = options.framingTemplateId === tpl.id;
                const isRecommended = recommendedTemplate.id === tpl.id;
                return (
                  <button
                    key={tpl.id}
                    type="button"
                    disabled={isExporting}
                    onClick={() => handleSelectTemplate(tpl.id)}
                    className={`rounded-md border px-3 py-2 text-left transition-colors cursor-pointer disabled:opacity-50 ${
                      isSelected
                        ? 'border-blue-500 bg-blue-500/15 text-slate-100'
                        : 'border-slate-800 bg-[#0B0F17] text-slate-300 hover:border-slate-700 hover:text-slate-100'
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold truncate">{tpl.label}</span>
                      <span className="text-[10px] font-mono uppercase text-slate-400 shrink-0">
                        {isRecommended ? 'Preset Rec' : tpl.category}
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
                          : 'border-slate-700 bg-[#0B0F17] text-slate-300 hover:border-slate-600'
                      }`}
                    >
                      {corner.label}
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-semibold text-slate-200">Resolution &amp; Bitrate</label>
              <select
                value={options.quality}
                disabled={isExporting}
                onChange={(e) =>
                  setOptions((prev) => ({
                    ...prev,
                    quality: e.target.value as 'standard' | 'high',
                  }))
                }
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
              >
                <option value="standard">Standard (720p base · 4.5 Mbps · Fast)</option>
                <option value="high">High (1080p base · 8.5 Mbps · Crisp)</option>
              </select>
            </div>
          </div>

          {/* Horizontal Pan Slider */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-300">Horizontal Focus Pan (Crop / Cam Side)</span>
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
              <label className="text-xs font-semibold text-slate-200">Burned-In Captions</label>
              <select
                value={options.captionStyle}
                disabled={isExporting}
                onChange={(e) =>
                  setOptions((prev) => ({
                    ...prev,
                    captionStyle: e.target.value as ExportCaptionStyle,
                  }))
                }
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
              >
                <option value="bold_gaming">Bold Gaming Subtitles (Outline + Accent)</option>
                <option value="clean_bar">Clean Lower-Third Bar</option>
                <option value="off">Off (Clean Video Only)</option>
              </select>
            </div>

            <div className="space-y-2">
              <label className="text-xs font-semibold text-slate-200">Caption Position</label>
              <select
                value={options.captionPosition}
                disabled={isExporting || options.captionStyle === 'off'}
                onChange={(e) =>
                  setOptions((prev) => ({
                    ...prev,
                    captionPosition: e.target.value as ExportCaptionPosition,
                  }))
                }
                className="w-full rounded-md border border-slate-700 bg-[#0B0F17] px-3 py-2 text-xs text-slate-100 focus:border-blue-500 focus:outline-none disabled:opacity-40"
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
              <span>Include Synchronized Audio</span>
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
            <div className="rounded-md border border-slate-800 bg-[#0B0F17] p-4 space-y-3">
              <div className="flex items-center justify-between">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-200">
                  <Sliders className="h-3.5 w-3.5 text-blue-400" />
                  <span>Fine-Tune Active Cut ({activeCandidate.narrative_primary_family})</span>
                </div>
                <span className="font-mono text-xs text-slate-400 tabular-nums">
                  Length: {Math.max(1, activeCandidate.end_sec - activeCandidate.start_sec)}s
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
                        onUpdateCandidateTiming(activeCandidate.id, nextStart, activeCandidate.end_sec);
                      }}
                      className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-slate-100"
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
                          Math.max(activeCandidate.start_sec + 1, Number(e.target.value) || activeCandidate.start_sec + 1)
                        );
                        onUpdateCandidateTiming(activeCandidate.id, activeCandidate.start_sec, nextEnd);
                      }}
                      className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 font-mono text-xs text-slate-100"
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
                  className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                />
                <input
                  type="text"
                  value={options.captionOverride ?? ''}
                  disabled={isExporting}
                  placeholder="Custom burned caption text (optional)"
                  onChange={(e) =>
                    setOptions((prev) => ({ ...prev, captionOverride: e.target.value }))
                  }
                  className="w-full rounded border border-slate-700 bg-[#111827] px-2.5 py-1.5 text-xs text-slate-100 placeholder:text-slate-500 focus:border-blue-500 focus:outline-none"
                />
              </div>
            </div>
          )}

          {/* Progress Bar while Rendering */}
          {isExporting && exportProgress && (
            <div className="rounded-md border border-blue-500/40 bg-blue-500/10 p-4 space-y-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="font-semibold text-blue-100">
                  {exportProgress.totalClips && exportProgress.totalClips > 1
                    ? `Cutting Clip ${exportProgress.clipIndex}/${exportProgress.totalClips} · `
                    : ''}
                  {exportProgress.phase === 'seeking'
                    ? 'Seeking video stream...'
                    : exportProgress.phase === 'finalizing'
                    ? 'Finalizing video container...'
                    : `Rendering ${options.aspectRatio} clip (${exportProgress.currentClipSec}s / ${exportProgress.totalClipSec}s)`}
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
              <div className="flex justify-end">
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

          {/* Primary Video Export Buttons */}
          <div className="flex flex-wrap items-center gap-2.5 pt-1">
            <button
              type="button"
              disabled={!sourceFile || !activeCandidate || isExporting}
              onClick={() => activeCandidate && runVideoExport([activeCandidate], false)}
              className="inline-flex items-center gap-2 rounded-md bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <Scissors className="h-3.5 w-3.5" />
              <span>
                Cut &amp; Export Clip Video (.{recorderFormat.extension})
              </span>
            </button>

            <button
              type="button"
              disabled={!sourceFile || !allowBatchExport || selectedCandidates.length === 0 || isExporting}
              onClick={() => runVideoExport(selectedCandidates, true)}
              title={
                allowBatchExport
                  ? `Automatically cut and export all ${selectedCandidates.length} selected clips`
                  : 'Disable Test Mode (Full Mode 50 GB) to unlock batch auto-cut video export'
              }
              className="inline-flex items-center gap-2 rounded-md border border-blue-500/50 bg-blue-500/15 px-4 py-2.5 text-xs font-semibold text-blue-100 hover:bg-blue-500/25 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
            >
              <Film className="h-3.5 w-3.5" />
              <span>
                {allowBatchExport
                  ? `Auto-Cut All ${selectedCandidates.length} Clips`
                  : 'Batch Auto-Cut (Full Mode)'}
              </span>
            </button>
          </div>

          {/* Secondary Utility Exports */}
          <div className="flex flex-wrap items-center gap-2 border-t border-slate-800/80 pt-3">
            <button
              type="button"
              disabled={!activeCandidate}
              onClick={handleDownloadActiveSrt}
              className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-slate-800/70 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-40 cursor-pointer"
            >
              <Subtitles className="h-3.5 w-3.5" />
              <span>Download .SRT Captions</span>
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
              className="inline-flex items-center gap-1.5 rounded border border-slate-800 bg-[#0B0F17] px-3 py-1.5 text-xs text-slate-400 hover:text-slate-200 disabled:opacity-40 cursor-pointer"
            >
              <FileJson className="h-3.5 w-3.5" />
              <span>Cutlist JSON</span>
            </button>
          </div>
        </div>

        {/* Right: Live Aspect-Ratio & Caption Frame Preview */}
        <div className="lg:col-span-5 flex flex-col items-center justify-center rounded-lg border border-slate-800 bg-[#090D14] p-4 space-y-3">
          <div className="w-full flex items-center justify-between text-[11px] font-mono text-slate-400">
            <span>LIVE FRAMING · PAR 1:1 (ZERO STRETCH)</span>
            <span>{options.aspectRatio} · {dimensions.width}×{dimensions.height}</span>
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
                Load a local video file to preview exact 1:1 aspect-ratio resizing, facecam split, and burned-in captions before rendering.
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
              Ready for playback, re-download, or .SRT subtitle export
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
                        className="rounded border border-slate-700 bg-slate-800 px-2 py-1.5 text-[11px] text-slate-300 hover:bg-slate-700 cursor-pointer"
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
                  {activePreviewArtifact.fileName} · {activePreviewArtifact.mimeType}
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </section>
  );
}
