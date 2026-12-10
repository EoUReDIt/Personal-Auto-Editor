import {
  ArrayBufferTarget,
  FileSystemWritableFileStreamTarget,
  Muxer,
} from 'mp4-muxer';
import type {
  ClipCandidate,
  ClipContent,
  ExportTransitionStyle,
  FacecamCorner,
  FramingTemplateId,
  TranscriptSegment,
} from '../types/cutbench';
import { releaseMediaResources } from './edgeSnapping';
import { getOrDecodeFileAudio } from './audioCache';
import {
  buildFfmpegVideoFilter,
  computeContainRect,
  computeCoverCropRect,
  computeFacecamSourceRect,
  resolveEffectiveFramingMode,
  type ExportFramingMode,
} from './frameLayout';
import { detectBrowserGpuSummary } from './keyframeExtractor';
import {
  DEFAULT_CAPTION_WEIGHTS,
  buildWeightedClipCaptions,
  type KineticCaptionCue,
} from './dialogueCaptionEngine';
import type { CaptionWeights } from '../types/cutbench';

export type { ExportFramingMode };
export type ExportAspectRatioId = '16:9' | '9:16' | '9:30' | '4:5' | '1:1';
export type ExportCaptionStyle = 'bold_gaming' | 'clean_bar' | 'off';
export type ExportCaptionPosition = 'bottom' | 'middle' | 'top';
export type ExportQualityTier = 'standard' | 'high';

export interface FramingTemplateSpec {
  id: FramingTemplateId;
  label: string;
  category: 'gaming' | 'general';
  bestFor: string;
  framingMode: ExportFramingMode;
  usesFacecam: boolean;
  topRatio: number;
  hudBottomRatio: number;
  aiCropGuidance: string;
}

export const FRAMING_TEMPLATES: FramingTemplateSpec[] = [
  {
    id: 'story_cinematic_blur',
    label: 'Full-Frame Blur-Fit (No Crop)',
    category: 'general',
    bestFor: 'Resizes entire 16:9 video intact inside 9:16 with blurred backdrop — nothing cut off.',
    framingMode: 'blur_fit',
    usesFacecam: false,
    topRatio: 0,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Full-frame resize (no crop): preserve 100% of the wide frame, HUD, and subtitles over a smooth blurred backdrop.',
  },
  {
    id: 'clean_matte_fit',
    label: 'Full-Frame Matte Fit (No Crop)',
    category: 'general',
    bestFor: 'Resizes entire video intact with clean dark matte bars and zero cropping.',
    framingMode: 'letterbox_fit',
    usesFacecam: false,
    topRatio: 0,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Full-frame letterbox resize: keep entire horizontal composition intact with zero edge cropping.',
  },
  {
    id: 'tutorial_screen_pip',
    label: 'Full Screen + Cam Split',
    category: 'general',
    bestFor: 'Top 30% facecam + bottom 70% full uncropped screen/gameplay (readable text & HUD).',
    framingMode: 'tutorial_pip',
    usesFacecam: true,
    topRatio: 0.3,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Presenter/Gameplay full-screen split: facecam on top and full uncropped screen below.',
  },
  {
    id: 'opus_30_70_split',
    label: '30/70 Cam + Zoomed Crop',
    category: 'gaming',
    bestFor: 'Optional vertical crop: 30% facecam on top, 70% center-cropped gameplay below.',
    framingMode: 'split_cam',
    usesFacecam: true,
    topRatio: 0.3,
    hudBottomRatio: 0,
    aiCropGuidance:
      '30/70 vertical split: center-cropped gameplay action paired with corner webcam.',
  },
  {
    id: 'reaction_42_58_split',
    label: '42/58 Reaction Crop',
    category: 'gaming',
    bestFor: 'Optional vertical crop: larger 42% facecam for co-op chaos & jumpscare reactions.',
    framingMode: 'split_cam',
    usesFacecam: true,
    topRatio: 0.42,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Reaction-first 42/58 split: emphasize expressive facecam moments paired with center gameplay.',
  },
  {
    id: 'hud_3tier_stack',
    label: '3-Tier HUD Stack Crop',
    category: 'gaming',
    bestFor: 'Optional FPS/MOBA crop: 28% cam + 54% crosshair action + 18% bottom HUD strip.',
    framingMode: 'hud_3tier',
    usesFacecam: true,
    topRatio: 0.28,
    hudBottomRatio: 0.18,
    aiCropGuidance:
      'Competitive 3-tier HUD stack: prioritize high-action kills, crosshair clutches, and bottom HUD.',
  },
  {
    id: 'action_center_crop',
    label: 'Crosshair Center Zoom Crop',
    category: 'gaming',
    bestFor: 'Optional zoomed crop: tightly fills vertical frame on center crosshair action.',
    framingMode: 'fill_crop',
    usesFacecam: false,
    topRatio: 0,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Tight center-crosshair zoom crop: prioritize center action and rapid jump-cut pacing.',
  },
];

export function getFramingTemplate(id: FramingTemplateId): FramingTemplateSpec {
  return FRAMING_TEMPLATES.find((t) => t.id === id) ?? FRAMING_TEMPLATES[0];
}

export interface AspectRatioSpec {
  id: ExportAspectRatioId;
  label: string;
  subtitle: string;
  standardWidth: number;
  standardHeight: number;
  highWidth: number;
  highHeight: number;
}

export const EXPORT_ASPECT_RATIOS: AspectRatioSpec[] = [
  {
    id: '16:9',
    label: '16:9 Landscape',
    subtitle: 'YouTube / Twitch VOD',
    standardWidth: 1280,
    standardHeight: 720,
    highWidth: 1920,
    highHeight: 1080,
  },
  {
    id: '9:16',
    label: '9:16 Vertical',
    subtitle: 'Shorts / TikTok / Reels',
    standardWidth: 720,
    standardHeight: 1280,
    highWidth: 1080,
    highHeight: 1920,
  },
  {
    id: '9:30',
    label: '9:30 Ultra-Tall',
    subtitle: 'Tall Split / Mobile Strip',
    standardWidth: 432,
    standardHeight: 1440,
    highWidth: 540,
    highHeight: 1800,
  },
  {
    id: '4:5',
    label: '4:5 Portrait',
    subtitle: 'Instagram / X Feed',
    standardWidth: 720,
    standardHeight: 900,
    highWidth: 864,
    highHeight: 1080,
  },
  {
    id: '1:1',
    label: '1:1 Square',
    subtitle: 'Square Social Feed',
    standardWidth: 720,
    standardHeight: 720,
    highWidth: 1080,
    highHeight: 1080,
  },
];

export interface VideoExportOptions {
  aspectRatio: ExportAspectRatioId;
  framingTemplateId: FramingTemplateId;
  framingMode: ExportFramingMode;
  facecamCorner: FacecamCorner;
  horizontalPan: number; // -1 (left) to +1 (right)
  captionStyle: ExportCaptionStyle;
  captionPosition: ExportCaptionPosition;
  showHookTitle: boolean;
  quality: ExportQualityTier;
  includeAudio: boolean;
  normalizeAudio: boolean;
  transitionStyle: ExportTransitionStyle;
  includeIntroCard: boolean;
  includeOutroCard: boolean;
  introTitle?: string;
  introSubtitle?: string;
  outroTitle?: string;
  outroSubtitle?: string;
  hookTitleOverride?: string;
  captionOverride?: string;
  captionWeights?: CaptionWeights;
}

export const DEFAULT_VIDEO_EXPORT_OPTIONS: VideoExportOptions = {
  aspectRatio: '9:16',
  framingTemplateId: 'story_cinematic_blur',
  framingMode: 'blur_fit',
  facecamCorner: 'top_right',
  horizontalPan: 0,
  captionStyle: 'bold_gaming',
  captionPosition: 'bottom',
  showHookTitle: true,
  quality: 'standard',
  includeAudio: true,
  normalizeAudio: true,
  transitionStyle: 'auto',
  includeIntroCard: true,
  includeOutroCard: true,
};

export interface VideoExportProgress {
  phase: 'seeking' | 'rendering' | 'audio' | 'finalizing';
  percent: number;
  currentClipSec: number;
  totalClipSec: number;
  etaSec: number;
  clipIndex?: number;
  totalClips?: number;
  encoderLabel?: string;
}

export interface ExportedVideoArtifact {
  id: string;
  candidateId: string;
  fileName: string;
  srtFileName: string;
  srtContent: string;
  blob: Blob;
  objectUrl: string;
  mimeType: string;
  extension: 'mp4' | 'webm';
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  aspectRatio: ExportAspectRatioId;
  framingMode: ExportFramingMode;
  captionStyle: ExportCaptionStyle;
  encoderUsed: string;
  hardwareAccelerated: boolean;
  audioIncluded: boolean;
  audioNote?: string;
  createdAt: string;
}

export interface GpuEncoderCapability {
  usesWebCodecs: boolean;
  hardwareAccelerated: boolean;
  label: string;
  gpuRenderer: string;
  aacSupported: boolean;
  audioCodecLabel: string | null;
}

export async function probeGpuEncoderCapability(): Promise<GpuEncoderCapability> {
  const gpu = detectBrowserGpuSummary();
  const h264 = await probeHardwareH264Config(1280, 720, 30, 6_000_000);
  const audio = await probeBestAudioEncoderConfig();
  if (h264) {
    return {
      usesWebCodecs: true,
      hardwareAccelerated: h264.hardwareAccelerated,
      label: h264.hardwareAccelerated
        ? `GPU Hardware H.264 (${h264.config.codec})`
        : `WebCodecs CPU H.264 (${h264.config.codec})`,
      gpuRenderer: gpu.renderer,
      aacSupported: Boolean(audio),
      audioCodecLabel: audio ? audio.label : null,
    };
  }
  const fallback = detectBestRecorderFormat();
  return {
    usesWebCodecs: false,
    hardwareAccelerated: false,
    label: fallback.label,
    gpuRenderer: gpu.renderer,
    aacSupported: false,
    audioCodecLabel: null,
  };
}

export function getExportDimensions(
  aspectRatio: ExportAspectRatioId,
  quality: ExportQualityTier
): { width: number; height: number } {
  const spec =
    EXPORT_ASPECT_RATIOS.find((item) => item.id === aspectRatio) ?? EXPORT_ASPECT_RATIOS[0];
  const rawW = quality === 'high' ? spec.highWidth : spec.standardWidth;
  const rawH = quality === 'high' ? spec.highHeight : spec.standardHeight;
  // Strictly enforce even pixel dimensions (required by H.264 / YUV420 hardware encoders)
  return {
    width: Math.max(2, Math.floor(rawW / 2) * 2),
    height: Math.max(2, Math.floor(rawH / 2) * 2),
  };
}

export function detectBestRecorderFormat(): {
  mimeType: string;
  extension: 'mp4' | 'webm';
  label: string;
  usesWebCodecs: boolean;
} {
  if (typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined') {
    return {
      mimeType: 'video/mp4',
      extension: 'mp4',
      label: 'WebCodecs GPU H.264 MP4 (Seekable)',
      usesWebCodecs: true,
    };
  }

  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: '', extension: 'webm', label: 'Unsupported', usesWebCodecs: false };
  }

  const candidates: Array<{ mimeType: string; extension: 'mp4' | 'webm'; label: string }> = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', extension: 'mp4', label: 'MediaRecorder MP4' },
    { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', extension: 'mp4', label: 'MediaRecorder MP4' },
    { mimeType: 'video/mp4', extension: 'mp4', label: 'MediaRecorder MP4' },
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm', label: 'MediaRecorder WebM (VP9)' },
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm', label: 'MediaRecorder WebM (VP8)' },
    { mimeType: 'video/webm', extension: 'webm', label: 'MediaRecorder WebM' },
  ];

  for (const candidate of candidates) {
    if (MediaRecorder.isTypeSupported(candidate.mimeType)) {
      return { ...candidate, usesWebCodecs: false };
    }
  }

  return { mimeType: '', extension: 'webm', label: 'Browser Default', usesWebCodecs: false };
}

function formatSrtTimestamp(seconds: number): string {
  const safe = Math.max(0, seconds);
  const hrs = Math.floor(safe / 3600);
  const mins = Math.floor((safe % 3600) / 60);
  const secs = Math.floor(safe % 60);
  const ms = Math.round((safe - Math.floor(safe)) * 1000);
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')},${String(ms).padStart(3, '0')}`;
}

export function buildClipCaptions(
  candidate: ClipCandidate,
  transcriptSegments: TranscriptSegment[],
  clipContent: ClipContent[],
  captionOverride?: string,
  weights?: CaptionWeights
): KineticCaptionCue[] {
  return buildWeightedClipCaptions({
    candidate,
    transcriptSegments,
    clipContent,
    captionOverride,
    weights: weights ?? DEFAULT_CAPTION_WEIGHTS,
  });
}

export function generateSrtContent(
  captions: Array<{ startRel: number; endRel: number; text: string }>
): string {
  return captions
    .map(
      (cap, idx) =>
        `${idx + 1}\n${formatSrtTimestamp(cap.startRel)} --> ${formatSrtTimestamp(cap.endRel)}\n${cap.text}\n`
    )
    .join('\n');
}

function wrapTextLines(
  ctx: CanvasRenderingContext2D,
  text: string,
  maxWidth: number
): string[] {
  const words = text.trim().split(/\s+/);
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const next = current ? `${current} ${word}` : word;
    if (ctx.measureText(next).width <= maxWidth || !current) {
      current = next;
    } else {
      lines.push(current);
      current = word;
    }
  }
  if (current) lines.push(current);
  return lines.slice(0, 4);
}

/**
 * Draws a rectangular region of the source video into a destination rectangle using
 * strict aspect-ratio-preserving cover scaling (PAR = 1:1, mathematically zero stretch).
 */
function drawRegionCover(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  regionX: number,
  regionY: number,
  regionW: number,
  regionH: number,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  horizontalPan: number
) {
  const placement = computeCoverCropRect(
    regionX,
    regionY,
    regionW,
    regionH,
    dx,
    dy,
    dw,
    dh,
    horizontalPan
  );
  ctx.drawImage(
    video,
    placement.src.x,
    placement.src.y,
    placement.src.w,
    placement.src.h,
    placement.dst.x,
    placement.dst.y,
    placement.dst.w,
    placement.dst.h
  );
}

/**
 * Draws the entire source video inside a destination box using strict uniform
 * aspect-ratio-preserving containment (PAR = 1:1, zero crop, zero stretch).
 */
function drawContainFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number
) {
  const vw = video.videoWidth || 1920;
  const vh = video.videoHeight || 1080;
  const placement = computeContainRect(vw, vh, dx, dy, dw, dh);
  ctx.drawImage(
    video,
    placement.src.x,
    placement.src.y,
    placement.src.w,
    placement.src.h,
    placement.dst.x,
    placement.dst.y,
    placement.dst.w,
    placement.dst.h
  );
}

function drawRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  height: number,
  radius: number
) {
  const r = Math.min(radius, width / 2, height / 2);
  ctx.beginPath();
  ctx.moveTo(x + r, y);
  ctx.arcTo(x + width, y, x + width, y + height, r);
  ctx.arcTo(x + width, y + height, x, y + height, r);
  ctx.arcTo(x, y + height, x, y, r);
  ctx.arcTo(x, y, x + width, y, r);
  ctx.closePath();
}

function getFacecamSourceRect(
  vw: number,
  vh: number,
  corner: FacecamCorner
): { x: number; y: number; w: number; h: number } {
  return computeFacecamSourceRect(vw, vh, corner);
}

// Reusable tiny 36x64 offscreen scratch canvas for cross-browser 60 fps blur
// (eliminates slow/Safari-buggy ctx.filter on full 1080p canvases — PilotPenguin Lesson #3)
let sharedBlurScratchCanvas: HTMLCanvasElement | null = null;

function drawFastBlurBackdrop(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  dx: number,
  dy: number,
  dw: number,
  dh: number,
  horizontalPan: number,
  scrimAlpha: number = 0.36
) {
  const vw = video.videoWidth || 1920;
  const vh = video.videoHeight || 1080;

  if (typeof document !== 'undefined') {
    if (!sharedBlurScratchCanvas) {
      sharedBlurScratchCanvas = document.createElement('canvas');
      sharedBlurScratchCanvas.width = 36;
      sharedBlurScratchCanvas.height = 64;
    }
    const scratchCtx = sharedBlurScratchCanvas.getContext('2d', { alpha: false });
    if (scratchCtx) {
      scratchCtx.imageSmoothingEnabled = true;
      scratchCtx.imageSmoothingQuality = 'low';
      drawRegionCover(
        scratchCtx,
        video,
        0,
        0,
        vw,
        vh,
        0,
        0,
        sharedBlurScratchCanvas.width,
        sharedBlurScratchCanvas.height,
        horizontalPan
      );
      ctx.save();
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(
        sharedBlurScratchCanvas,
        0,
        0,
        sharedBlurScratchCanvas.width,
        sharedBlurScratchCanvas.height,
        dx,
        dy,
        dw,
        dh
      );
      ctx.fillStyle = `rgba(0, 0, 0, ${scrimAlpha})`;
      ctx.fillRect(dx, dy, dw, dh);
      ctx.restore();
      return;
    }
  }

  // Fallback if document unavailable
  drawRegionCover(ctx, video, 0, 0, vw, vh, dx, dy, dw, dh, horizontalPan);
  ctx.fillStyle = `rgba(0, 0, 0, ${scrimAlpha})`;
  ctx.fillRect(dx, dy, dw, dh);
}

export function drawExportFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  width: number,
  height: number,
  options: VideoExportOptions,
  relativeSec: number,
  hookTitle: string,
  activeCaption: string | KineticCaptionCue | null
) {
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#070A10';
  ctx.fillRect(0, 0, width, height);

  const vw = video.videoWidth || 1920;
  const vh = video.videoHeight || 1080;
  const template = getFramingTemplate(options.framingTemplateId);
  const effectiveMode = resolveEffectiveFramingMode(options.framingMode, width, height);

  if (effectiveMode === 'blur_fit') {
    // Fast 36x64 downscale-upscale blurred backdrop + 36% black scrim (60 fps cross-browser)
    drawFastBlurBackdrop(ctx, video, 0, 0, width, height, options.horizontalPan, 0.36);

    // Exact uniform-scaled uncropped foreground (PAR 1:1)
    drawContainFrame(ctx, video, 0, 0, width, height);
  } else if (effectiveMode === 'letterbox_fit') {
    // Exact uniform-scaled uncropped video over clean solid matte bars (PAR 1:1)
    drawContainFrame(ctx, video, 0, 0, width, height);
  } else if (effectiveMode === 'hud_3tier') {
    // 3-Tier Competitive Gaming Stack (PAR 1:1 on all 3 tiers):
    // Top: Facecam corner, Middle: Center Crosshair Action, Bottom: Lower HUD / Health / Killfeed bar
    const topH = Math.round(height * (template.topRatio || 0.28));
    const hudH = Math.round(height * (template.hudBottomRatio || 0.18));
    const midH = height - topH - hudH;
    const cam = getFacecamSourceRect(vw, vh, options.facecamCorner);

    drawRegionCover(ctx, video, cam.x, cam.y, cam.w, cam.h, 0, 0, width, topH, 0);

    ctx.fillStyle = '#0B0F17';
    ctx.fillRect(0, topH - 2, width, 4);

    drawRegionCover(ctx, video, 0, 0, vw, vh, 0, topH + 2, width, midH - 4, options.horizontalPan);

    ctx.fillStyle = '#0B0F17';
    ctx.fillRect(0, topH + midH - 2, width, 4);

    // Lower HUD source strip: bottom 26% height, central 64% width (captures ammo, health, minimap/abilities)
    const hudSrcW = Math.round(vw * 0.64);
    const hudSrcH = Math.round(vh * 0.26);
    const hudSrcX = Math.round((vw - hudSrcW) / 2);
    const hudSrcY = Math.max(0, vh - hudSrcH);
    drawRegionCover(ctx, video, hudSrcX, hudSrcY, hudSrcW, hudSrcH, 0, topH + midH + 2, width, hudH - 2, 0);
  } else if (effectiveMode === 'tutorial_pip') {
    // Tutorial / Podcast / Screen-Share Split (PAR 1:1):
    // Top 30%: Presenter facecam corner, Bottom 70%: Full readable screen contained over subtle blurred fill
    const topH = Math.round(height * (template.topRatio || 0.3));
    const botH = height - topH;
    const cam = getFacecamSourceRect(vw, vh, options.facecamCorner);

    drawRegionCover(ctx, video, cam.x, cam.y, cam.w, cam.h, 0, 0, width, topH, 0);

    ctx.fillStyle = '#0B0F17';
    ctx.fillRect(0, topH - 2, width, 4);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, topH + 2, width, botH - 2);
    ctx.clip();
    drawFastBlurBackdrop(ctx, video, 0, topH + 2, width, botH - 2, 0, 0.45);
    ctx.restore();

    drawContainFrame(ctx, video, 0, topH + 2, width, botH - 2);
  } else if (effectiveMode === 'split_cam') {
    // 30/70 or 42/58 Stacked Facecam + Gameplay Split (PAR 1:1 on both panels, zero stretch even on 9:30!)
    const topH = Math.round(height * (template.topRatio || 0.3));
    const botH = height - topH;
    const cam = getFacecamSourceRect(vw, vh, options.facecamCorner);

    drawRegionCover(ctx, video, cam.x, cam.y, cam.w, cam.h, 0, 0, width, topH, 0);

    ctx.fillStyle = '#0B0F17';
    ctx.fillRect(0, topH - 2, width, 4);

    drawRegionCover(ctx, video, 0, 0, vw, vh, 0, topH + 2, width, botH - 2, options.horizontalPan);
  } else {
    // fill_crop: strict aspect-preserving cover crop (PAR 1:1)
    drawRegionCover(ctx, video, 0, 0, vw, vh, 0, 0, width, height, options.horizontalPan);
  }

  // Optional Hook Title Banner during first 3.5 seconds
  if (options.showHookTitle && hookTitle.trim().length > 0 && relativeSec <= 3.5) {
    const titleFontSize = Math.max(20, Math.round(width * 0.044));
    ctx.font = `700 ${titleFontSize}px "Inter", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const maxTextWidth = width * 0.84;
    const titleLines = wrapTextLines(ctx, hookTitle, maxTextWidth).slice(0, 2);
    const lineH = Math.round(titleFontSize * 1.28);
    const boxPadX = Math.round(width * 0.04);
    const boxPadY = Math.round(titleFontSize * 0.45);
    const maxLineW = Math.max(...titleLines.map((l) => ctx.measureText(l).width), width * 0.35);
    const boxW = Math.min(width * 0.92, maxLineW + boxPadX * 2);
    const boxH = titleLines.length * lineH + boxPadY * 2;
    const boxX = (width - boxW) / 2;
    const boxY = Math.round(height * 0.065);

    ctx.fillStyle = 'rgba(11, 15, 23, 0.82)';
    drawRoundedRect(ctx, boxX, boxY, boxW, boxH, 12);
    ctx.fill();

    ctx.strokeStyle = 'rgba(59, 130, 246, 0.85)';
    ctx.lineWidth = 2;
    ctx.stroke();

    ctx.fillStyle = '#F8FAFC';
    titleLines.forEach((line, idx) => {
      const textY = boxY + boxPadY + lineH * (idx + 0.5);
      ctx.fillText(line, width / 2, textY);
    });
  }

  // Burned-in Kinetic Safe-Zone Captions (1-3 word beats, selective trigger-word highlight, UI safe zone)
  const activeCaptionText =
    typeof activeCaption === 'string' ? activeCaption : activeCaption?.text ?? null;
  const emphasisWordIdx =
    activeCaption && typeof activeCaption !== 'string' ? activeCaption.emphasisWordIndex : -1;

  if (options.captionStyle !== 'off' && activeCaptionText && activeCaptionText.trim().length > 0) {
    const isBoldGaming = options.captionStyle === 'bold_gaming';
    const fontSize = Math.max(
      24,
      Math.round(width * (isBoldGaming ? 0.062 : 0.044))
    );
    ctx.font = `${isBoldGaming ? '800' : '600'} ${fontSize}px "Inter", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const displayText = isBoldGaming ? activeCaptionText.toUpperCase() : activeCaptionText;
    // Keep text inside horizontal safe zone (80% width, clear of right 10% platform buttons)
    const lines = wrapTextLines(ctx, displayText, width * 0.8);
    const lineHeight = Math.round(fontSize * 1.26);
    const totalTextHeight = lines.length * lineHeight;

    // UI Safe-Zone anchor: default bottom at 0.72 (strictly above bottom 18% TikTok/Shorts/Reels overlay)
    const safeBottomRatio = options.captionWeights?.safe_zone_y_ratio ?? DEFAULT_CAPTION_WEIGHTS.safe_zone_y_ratio;
    let anchorY = Math.round(height * Math.min(0.76, Math.max(0.62, safeBottomRatio)));
    if (options.captionPosition === 'middle') {
      anchorY = Math.round(height * 0.5);
    } else if (options.captionPosition === 'top') {
      anchorY = Math.round(height * 0.22);
    }

    const startY = anchorY - totalTextHeight / 2;

    if (!isBoldGaming) {
      const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width), width * 0.24);
      const padX = Math.round(fontSize * 0.72);
      const padY = Math.round(fontSize * 0.38);
      const rectW = Math.min(width * 0.86, maxW + padX * 2);
      const rectH = totalTextHeight + padY * 2;
      ctx.fillStyle = 'rgba(11, 15, 23, 0.82)';
      drawRoundedRect(ctx, (width - rectW) / 2, startY - padY, rectW, rectH, 10);
      ctx.fill();
    }

    let runningWordIdx = 0;
    lines.forEach((line, idx) => {
      const y = startY + lineHeight * (idx + 0.5);
      if (isBoldGaming) {
        const lineWords = line.split(/\s+/).filter(Boolean);
        const spaceW = ctx.measureText(' ').width;
        const wordWidths = lineWords.map((w) => ctx.measureText(w).width);
        const totalLineW =
          wordWidths.reduce((s, w) => s + w, 0) + spaceW * Math.max(0, lineWords.length - 1);
        let cursorX = (width - totalLineW) / 2;

        ctx.textAlign = 'left';
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.96)';
        ctx.lineWidth = Math.max(6, Math.round(fontSize * 0.22));

        for (let wi = 0; wi < lineWords.length; wi++) {
          const word = lineWords[wi];
          const isEmphasized = emphasisWordIdx >= 0 && runningWordIdx === emphasisWordIdx;
          ctx.strokeText(word, cursorX, y);
          ctx.fillStyle = isEmphasized ? '#FACC15' : '#FFFFFF';
          ctx.fillText(word, cursorX, y);
          cursorX += wordWidths[wi] + spaceW;
          runningWordIdx++;
        }
        ctx.textAlign = 'center';
      } else {
        ctx.fillStyle = '#F8FAFC';
        ctx.fillText(line, width / 2, y);
      }
    });
  }

  ctx.restore();
}

function waitForVideoSeek(video: HTMLVideoElement, targetSec: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const clamped = Math.max(
      0,
      Number.isFinite(video.duration) && video.duration > 0
        ? Math.min(targetSec, Math.max(0, video.duration - 0.05))
        : targetSec
    );

    // Strict 8 ms tolerance (< 1/4 of a 30 fps frame = 33.3 ms) so sequential frame stepping NEVER skips frames!
    if (Math.abs(video.currentTime - clamped) < 0.008 && video.readyState >= 2) {
      resolve();
      return;
    }

    const timeout = window.setTimeout(() => {
      cleanup();
      resolve();
    }, 6000);

    const onSeeked = () => {
      cleanup();
      resolve();
    };
    const onError = () => {
      cleanup();
      reject(new Error('Failed to seek local video source to clip start timestamp.'));
    };
    const cleanup = () => {
      window.clearTimeout(timeout);
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onError);
    };

    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onError, { once: true });
    video.currentTime = clamped;
  });
}

function waitForLoadedMetadata(video: HTMLVideoElement): Promise<void> {
  return new Promise((resolve, reject) => {
    if (video.readyState >= 1) {
      resolve();
      return;
    }
    const onLoaded = () => {
      video.removeEventListener('error', onError);
      resolve();
    };
    const onError = () => {
      video.removeEventListener('loadedmetadata', onLoaded);
      reject(new Error('Browser could not decode this video container/codec. Try MP4 (H.264) or WebM, or use the generated FFmpeg batch script for MKV/AV1 files.'));
    };
    video.addEventListener('loadedmetadata', onLoaded, { once: true });
    video.addEventListener('error', onError, { once: true });
  });
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

async function probeHardwareH264Config(
  width: number,
  height: number,
  fps: number,
  bitrate: number
): Promise<{
  config: VideoEncoderConfig;
  hardwareAccelerated: boolean;
  label: string;
} | null> {
  if (typeof VideoEncoder === 'undefined' || typeof VideoFrame === 'undefined') {
    return null;
  }

  // Main / High / Baseline H.264 Level 4.0 & 4.2 profiles for maximum player compatibility
  // (Windows Movie Maker, Windows Media Player, VLC, Premiere, TikTok, YouTube Shorts, iOS/Android)
  const codecs = [
    'avc1.4d0028', // Main Profile Level 4.0 (best legacy + modern balance)
    'avc1.42E028', // Constrained Baseline Level 4.0
    'avc1.640028', // High Profile Level 4.0
    'avc1.64002a', // High Profile Level 4.2
    'avc1.4d001f', // Main Profile Level 3.1
    'avc1.42E01F', // Constrained Baseline Level 3.1
  ];

  const attempts: Array<{
    accel: HardwareAcceleration;
    latency: LatencyMode;
    isHw: boolean;
  }> = [
    // Probe low-latency hardware path FIRST: unlocks true NVENC/AMF/QSV/VideoToolbox GPU acceleration
    { accel: 'prefer-hardware', latency: 'realtime', isHw: true },
    { accel: 'prefer-hardware', latency: 'quality', isHw: true },
    { accel: 'no-preference', latency: 'realtime', isHw: false },
    { accel: 'no-preference', latency: 'quality', isHw: false },
  ];

  for (const pref of attempts) {
    for (const codec of codecs) {
      const cfg: VideoEncoderConfig = {
        codec,
        width,
        height,
        bitrate,
        bitrateMode: 'variable',
        framerate: fps,
        hardwareAcceleration: pref.accel,
        latencyMode: pref.latency,
        avc: { format: 'avc' },
      };
      try {
        const support = await VideoEncoder.isConfigSupported(cfg);
        if (support.supported) {
          return {
            config: support.config ?? cfg,
            hardwareAccelerated: pref.isHw,
            label: pref.isHw
              ? `GPU Hardware H.264 (${codec} · ${pref.latency})`
              : `WebCodecs H.264 (${codec})`,
          };
        }
      } catch {
        // try next codec
      }
    }
  }
  return null;
}

interface ProbedAudioEncoder {
  config: AudioEncoderConfig;
  muxerCodec: 'aac' | 'opus';
  sampleRate: number;
  numberOfChannels: number;
  label: string;
}

/**
 * Probes an ordered ladder of AAC-LC (mp4a.40.2) and Opus audio encoder configs
 * supported by BOTH WebCodecs AudioEncoder and mp4-muxer.
 * Fixes silent exports on Windows Media Foundation (which rejects some bitrates/formats)
 * and Linux/Chromium builds without proprietary AAC (seamless Opus-in-MP4 fallback).
 */
async function probeBestAudioEncoderConfig(): Promise<ProbedAudioEncoder | null> {
  if (typeof AudioEncoder === 'undefined' || typeof AudioData === 'undefined') {
    return null;
  }

  const attempts: Array<{
    config: AudioEncoderConfig;
    muxerCodec: 'aac' | 'opus';
    label: string;
  }> = [
    {
      config: {
        codec: 'mp4a.40.2',
        sampleRate: 48000,
        numberOfChannels: 2,
        bitrate: 192_000,
        aac: { format: 'aac' },
      } as AudioEncoderConfig,
      muxerCodec: 'aac',
      label: 'AAC-LC 48kHz 192k',
    },
    {
      config: {
        codec: 'mp4a.40.2',
        sampleRate: 48000,
        numberOfChannels: 2,
        bitrate: 128_000,
        aac: { format: 'aac' },
      } as AudioEncoderConfig,
      muxerCodec: 'aac',
      label: 'AAC-LC 48kHz',
    },
    {
      config: {
        codec: 'mp4a.40.2',
        sampleRate: 48000,
        numberOfChannels: 2,
        bitrate: 128_000,
      },
      muxerCodec: 'aac',
      label: 'AAC-LC 48kHz',
    },
    {
      config: {
        codec: 'mp4a.40.2',
        sampleRate: 44100,
        numberOfChannels: 2,
        bitrate: 128_000,
        aac: { format: 'aac' },
      } as AudioEncoderConfig,
      muxerCodec: 'aac',
      label: 'AAC-LC 44.1kHz',
    },
    {
      config: {
        codec: 'mp4a.40.2',
        sampleRate: 44100,
        numberOfChannels: 2,
        bitrate: 128_000,
      },
      muxerCodec: 'aac',
      label: 'AAC-LC 44.1kHz',
    },
    {
      config: {
        codec: 'mp4a.40.2',
        sampleRate: 48000,
        numberOfChannels: 2,
        bitrate: 96_000,
      },
      muxerCodec: 'aac',
      label: 'AAC-LC 48kHz',
    },
    {
      config: {
        codec: 'opus',
        sampleRate: 48000,
        numberOfChannels: 2,
        bitrate: 128_000,
      },
      muxerCodec: 'opus',
      label: 'Opus 48kHz',
    },
  ];

  for (const attempt of attempts) {
    try {
      const support = await AudioEncoder.isConfigSupported(attempt.config);
      if (support.supported) {
        const finalCfg = support.config ?? attempt.config;
        return {
          config: finalCfg,
          muxerCodec: attempt.muxerCodec,
          sampleRate: finalCfg.sampleRate ?? attempt.config.sampleRate,
          numberOfChannels: finalCfg.numberOfChannels ?? 2,
          label: attempt.label,
        };
      }
    } catch {
      // try next config
    }
  }
  return null;
}

interface ExportTimelineSegment {
  candidate: ClipCandidate;
  safeStart: number;
  safeEnd: number;
  durationSec: number;
  reelOffsetSec: number;
  hookTitle: string;
  captions: KineticCaptionCue[];
}

/**
 * Fallback real-time muted audio extractor using <video> + MediaElementAudioSourceNode.
 * Handles > 600 MB multi-GB files AND containers/multi-track OBS MP4s where decodeAudioData fails,
 * without loading the raw file into RAM or playing loud audio through speakers.
 */
async function captureSegmentsAudioFromVideoElement(params: {
  sourceFile: File;
  segments: ExportTimelineSegment[];
  totalDurationSec: number;
  targetRate: number;
  normalizeAudio: boolean;
  signal?: AbortSignal;
}): Promise<AudioBuffer | null> {
  const { sourceFile, segments, totalDurationSec, targetRate, normalizeAudio, signal } = params;
  const AudioContextCtor =
    window.AudioContext ||
    (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  if (!AudioContextCtor || segments.length === 0) return null;

  const sourceUrl = URL.createObjectURL(sourceFile);
  const video = document.createElement('video');
  video.src = sourceUrl;
  video.preload = 'auto';
  video.playsInline = true;
  video.muted = false;
  video.volume = 1;

  let audioCtx: AudioContext | null = null;
  let processor: ScriptProcessorNode | null = null;

  try {
    await waitForLoadedMetadata(video);
    audioCtx = new AudioContextCtor({ sampleRate: targetRate });
    if (audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }

    const mediaSrc = audioCtx.createMediaElementSource(video);
    processor = audioCtx.createScriptProcessor(4096, 2, 2);
    const muteGain = audioCtx.createGain();
    muteGain.gain.value = 0; // Silent to speakers while still pulling PCM samples!

    if (normalizeAudio) {
      const compressor = audioCtx.createDynamicsCompressor();
      compressor.threshold.value = -18;
      compressor.knee.value = 18;
      compressor.ratio.value = 4;
      compressor.attack.value = 0.005;
      compressor.release.value = 0.15;
      mediaSrc.connect(compressor);
      compressor.connect(processor);
    } else {
      mediaSrc.connect(processor);
    }
    processor.connect(muteGain);
    muteGain.connect(audioCtx.destination);

    let capturing = false;
    const chunksL: Float32Array[] = [];
    const chunksR: Float32Array[] = [];

    processor.onaudioprocess = (ev) => {
      if (!capturing) return;
      const inL = ev.inputBuffer.getChannelData(0);
      const inR = ev.inputBuffer.numberOfChannels > 1 ? ev.inputBuffer.getChannelData(1) : inL;
      chunksL.push(new Float32Array(inL));
      chunksR.push(new Float32Array(inR));
    };

    for (const seg of segments) {
      if (signal?.aborted) throw new Error('Export cancelled by user.');
      await waitForVideoSeek(video, seg.safeStart);
      capturing = true;
      await video.play();
      await new Promise<void>((resolve) => {
        const stopAt = seg.safeEnd;
        const interval = window.setInterval(() => {
          if (signal?.aborted || video.ended || video.currentTime >= stopAt - 0.02) {
            window.clearInterval(interval);
            capturing = false;
            video.pause();
            resolve();
          }
        }, 25);
      });
    }

    const actualRate = audioCtx.sampleRate;
    const rawLen = chunksL.reduce((sum, c) => sum + c.length, 0);
    if (rawLen < 512) return null;

    const leadSamples = Math.max(0, Math.round((segments[0]?.reelOffsetSec ?? 0) * actualRate));
    const totalLen = Math.max(leadSamples + rawLen, Math.ceil(totalDurationSec * actualRate));
    const merged = audioCtx.createBuffer(2, totalLen, actualRate);
    const outL = merged.getChannelData(0);
    const outR = merged.getChannelData(1);
    let writePos = leadSamples;
    for (let i = 0; i < chunksL.length; i++) {
      const remaining = totalLen - writePos;
      if (remaining <= 0) break;
      const sliceLen = Math.min(chunksL[i].length, remaining);
      outL.set(chunksL[i].subarray(0, sliceLen), writePos);
      outR.set(chunksR[i].subarray(0, sliceLen), writePos);
      writePos += sliceLen;
    }
    return merged;
  } catch {
    return null;
  } finally {
    if (processor) {
      processor.onaudioprocess = null;
      try {
        processor.disconnect();
      } catch {
        // ignore
      }
    }
    releaseMediaResources(video);
    if (audioCtx && audioCtx.state !== 'closed') {
      await audioCtx.close().catch(() => undefined);
    }
    URL.revokeObjectURL(sourceUrl);
  }
}

/**
 * Renders 1 or N stitched highlight segments into a synchronized stereo AudioBuffer
 * with smooth 12 ms anti-pop fades at cut joins.
 * Uses fast cached OfflineAudioContext first, with automatic <video> WebAudio capture fallback
 * if decodeAudioData cannot decode the container or the file exceeds 600 MB.
 */
async function renderSegmentsAudio(params: {
  sourceFile: File;
  segments: ExportTimelineSegment[];
  totalDurationSec: number;
  targetRate: number;
  normalizeAudio: boolean;
  signal?: AbortSignal;
}): Promise<{ buffer: AudioBuffer | null; note?: string }> {
  const { sourceFile, segments, totalDurationSec, targetRate, normalizeAudio, signal } = params;
  const OfflineCtxCtor =
    window.OfflineAudioContext ||
    (window as unknown as { webkitOfflineAudioContext: typeof OfflineAudioContext })
      .webkitOfflineAudioContext;

  const decodedRes = await getOrDecodeFileAudio(sourceFile);
  if (decodedRes.buffer && OfflineCtxCtor) {
    try {
      const decoded = decodedRes.buffer;
      const frameCount = Math.max(1024, Math.ceil(totalDurationSec * targetRate));
      const offline = new OfflineCtxCtor(2, frameCount, targetRate);

      let masterDest: AudioNode = offline.destination;
      if (normalizeAudio) {
        const compressor = offline.createDynamicsCompressor();
        compressor.threshold.value = -18;
        compressor.knee.value = 18;
        compressor.ratio.value = 4;
        compressor.attack.value = 0.005;
        compressor.release.value = 0.15;
        compressor.connect(offline.destination);
        masterDest = compressor;
      }

      const fadeSec = 0.012; // 12 ms anti-pop micro-fade at each cut boundary
      for (const seg of segments) {
        const safeOffset = Math.max(0, Math.min(seg.safeStart, Math.max(0, decoded.duration - 0.05)));
        const availDur = Math.max(0.05, Math.min(seg.durationSec, decoded.duration - safeOffset));
        const src = offline.createBufferSource();
        src.buffer = decoded;

        const gain = offline.createGain();
        const t0 = seg.reelOffsetSec;
        const t1 = t0 + availDur;
        if (availDur > fadeSec * 3) {
          gain.gain.setValueAtTime(0, t0);
          gain.gain.linearRampToValueAtTime(1, t0 + fadeSec);
          gain.gain.setValueAtTime(1, Math.max(t0 + fadeSec, t1 - fadeSec));
          gain.gain.linearRampToValueAtTime(0, t1);
        } else {
          gain.gain.setValueAtTime(1, t0);
        }

        src.connect(gain);
        gain.connect(masterDest);
        src.start(t0, safeOffset, availDur);
      }

      const rendered = await offline.startRendering();
      return { buffer: rendered };
    } catch {
      // fall through to <video> audio capture fallback
    }
  }

  // Fallback path: capture real audio from <video> (works for > 600 MB files & multi-track OBS MP4s)
  // Keep total real-time capture reasonable (<= 180s combined clip duration)
  if (totalDurationSec <= 180) {
    const captured = await captureSegmentsAudioFromVideoElement({
      sourceFile,
      segments,
      totalDurationSec,
      targetRate,
      normalizeAudio,
      signal,
    });
    if (captured) {
      return { buffer: captured };
    }
  }

  return {
    buffer: null,
    note:
      decodedRes.reason ??
      'Could not extract decodable audio track in browser (use the 1-click Windows FFmpeg .BAT script to preserve all tracks).',
  };
}

/**
 * Normalizes WebCodecs EncodedVideoChunkMetadata so mp4-muxer never chokes on
 * decoderConfig.colorSpace === null (PilotPenguin Lesson #2).
 */
function sanitizeVideoMeta(
  meta?: EncodedVideoChunkMetadata
): EncodedVideoChunkMetadata | undefined {
  if (!meta) return undefined;
  if (!meta.decoderConfig) return meta;
  const cfg = { ...meta.decoderConfig };
  if (cfg.colorSpace === null) {
    delete (cfg as { colorSpace?: VideoColorSpaceInit | null }).colorSpace;
  }
  return { ...meta, decoderConfig: cfg };
}

/**
 * Renders a sleek animated Intro or Outro slate over a blurred preview of the video frame.
 */
function drawSlateFrame(
  ctx: CanvasRenderingContext2D,
  video: HTMLVideoElement,
  width: number,
  height: number,
  kind: 'intro' | 'outro',
  progress01: number,
  title: string,
  subtitle: string
): void {
  ctx.save();
  ctx.fillStyle = '#070B12';
  ctx.fillRect(0, 0, width, height);

  // Ultra-fast 36x64 downscale-upscale blurred backdrop (eliminates slow CPU ctx.filter Gaussian blur!)
  drawFastBlurBackdrop(ctx, video, 0, 0, width, height, 0, 0.54);

  // Vignette scrim
  const grad = ctx.createRadialGradient(
    width / 2,
    height / 2,
    Math.min(width, height) * 0.15,
    width / 2,
    height / 2,
    Math.max(width, height) * 0.72
  );
  grad.addColorStop(0, 'rgba(11, 15, 23, 0.25)');
  grad.addColorStop(1, 'rgba(5, 8, 14, 0.85)');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, width, height);

  // Smooth fade in/out envelope
  const fadeIn = Math.min(1, progress01 / 0.22);
  const fadeOut = Math.min(1, (1 - progress01) / 0.22);
  const alpha = kind === 'intro' ? Math.min(fadeIn, Math.max(0.25, fadeOut)) : Math.min(fadeIn, fadeOut);
  ctx.globalAlpha = Math.max(0, Math.min(1, alpha));

  const titleFontSize = Math.round(Math.min(width, height) * 0.068);
  const subFontSize = Math.round(Math.min(width, height) * 0.032);
  const badgeFontSize = Math.round(Math.min(width, height) * 0.024);

  // Accent bar
  const barW = Math.round(Math.min(width, height) * 0.16 * (0.4 + 0.6 * fadeIn));
  const centerY = height * 0.48;
  ctx.fillStyle = '#3B82F6';
  ctx.fillRect((width - barW) / 2, centerY - titleFontSize * 1.45, barW, Math.max(3, Math.round(height * 0.004)));

  // Kicker label
  ctx.font = `700 ${badgeFontSize}px "Inter", system-ui, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillStyle = '#93C5FD';
  ctx.fillText(
    kind === 'intro' ? 'AUTO-CUT HIGHLIGHT REEL' : 'FINAL CUT',
    width / 2,
    centerY - titleFontSize * 0.95
  );

  // Main title (wrapped cleanly to max 2 lines)
  ctx.font = `800 ${titleFontSize}px "Inter", system-ui, sans-serif`;
  ctx.fillStyle = '#F8FAFC';
  const maxTextW = width * 0.84;
  const words = (title || (kind === 'intro' ? 'HIGHLIGHTS' : 'THANKS FOR WATCHING')).split(/\s+/);
  const lines: string[] = [];
  let line = '';
  for (const w of words) {
    const test = line ? `${line} ${w}` : w;
    if (ctx.measureText(test).width > maxTextW && line) {
      lines.push(line);
      line = w;
    } else {
      line = test;
    }
  }
  if (line) lines.push(line);
  const shownLines = lines.slice(0, 2);
  shownLines.forEach((ln, idx) => {
    const y = centerY + idx * titleFontSize * 1.18;
    ctx.fillText(ln, width / 2, y);
  });

  // Subtitle
  if (subtitle) {
    ctx.font = `500 ${subFontSize}px "Inter", system-ui, sans-serif`;
    ctx.fillStyle = '#CBD5E1';
    ctx.fillText(
      subtitle.slice(0, 64),
      width / 2,
      centerY + shownLines.length * titleFontSize * 1.18 + subFontSize * 0.8
    );
  }

  ctx.restore();
}

/**
 * Primary GPU-Accelerated WebCodecs + mp4-muxer Exporter for BOTH Single Clips
 * and Multi-Highlight Stitched Final Cut Reels:
 * - Uses VideoEncoder with hardwareAcceleration: 'prefer-hardware' (H.264 AVCC)
 * - Deterministic 30 fps CFR frame-stepping (8 ms seek precision, works in background tabs)
 * - Keyframe every 2 seconds (60 frames) + fastStart moov atom at front -> 100% seekable in
 *   Windows Media Player, Windows Movie Maker, VLC, Premiere, TikTok, YouTube & mobile!
 * - Multi-config AAC-LC / Opus audio encoder with monotonic non-negative timestamps &
 *   12 ms anti-pop crossfades across highlight cuts!
 */
async function exportSegmentsWithWebCodecsMp4(params: {
  sourceFile: File;
  candidates: ClipCandidate[];
  transcriptSegments: TranscriptSegment[];
  clipContent: ClipContent[];
  options: VideoExportOptions;
  isStitchedReel: boolean;
  clipIndex?: number;
  totalClips?: number;
  signal?: AbortSignal;
  onProgress?: (progress: VideoExportProgress) => void;
}): Promise<ExportedVideoArtifact> {
  const {
    sourceFile,
    candidates,
    transcriptSegments,
    clipContent,
    options,
    isStitchedReel,
    clipIndex,
    totalClips,
    signal,
    onProgress,
  } = params;

  if (candidates.length === 0) {
    throw new Error('No highlight candidates selected for export.');
  }

  const { width, height } = getExportDimensions(options.aspectRatio, options.quality);
  const fps = 30;
  const videoBitrate = options.quality === 'high' ? 12_000_000 : 6_000_000;

  const h264Probe = await probeHardwareH264Config(width, height, fps, videoBitrate);
  if (!h264Probe) {
    throw new Error('WEBCODECS_UNAVAILABLE');
  }

  const sourceUrl = URL.createObjectURL(sourceFile);
  const video = document.createElement('video');
  video.src = sourceUrl;
  video.preload = 'auto';
  video.playsInline = true;
  video.muted = true;

  let exportCanvas: HTMLCanvasElement | null = null;
  let videoEncoder: VideoEncoder | null = null;
  let audioEncoder: AudioEncoder | null = null;
  let opfsRoot: FileSystemDirectoryHandle | null = null;
  let opfsFileName: string | null = null;
  let opfsWritable: FileSystemWritableFileStream | null = null;

  try {
    const roughTotalSec = candidates.reduce(
      (sum, c) => sum + Math.max(0.5, c.end_sec - c.start_sec),
      0
    );
    onProgress?.({
      phase: 'seeking',
      percent: 2,
      currentClipSec: 0,
      totalClipSec: Number(roughTotalSec.toFixed(1)),
      etaSec: Math.max(1, Math.round(roughTotalSec * 0.6)),
      clipIndex,
      totalClips,
      encoderLabel: h264Probe.label,
    });

    await waitForLoadedMetadata(video);
    if (signal?.aborted) throw new Error('Export cancelled by user.');

    // Build unified timeline of 1 or N stitched highlight segments (+ automated intro/outro slates for reels)
    const introDurationSec = isStitchedReel && options.includeIntroCard ? 1.5 : 0;
    const outroDurationSec = isStitchedReel && options.includeOutroCard ? 1.5 : 0;
    const segments: ExportTimelineSegment[] = [];
    const combinedCaptions: Array<{ startRel: number; endRel: number; text: string }> = [];
    let runningOffsetSec = introDurationSec;

    for (const cand of candidates) {
      const safeStart = Math.max(
        0,
        Math.min(cand.start_sec, Math.max(0, (video.duration || cand.end_sec) - 0.5))
      );
      const safeEnd = Math.min(
        video.duration > 0 ? video.duration : cand.end_sec,
        Math.max(safeStart + 0.5, cand.end_sec)
      );
      const durationSec = Math.max(0.5, safeEnd - safeStart);
      const segCaptions = buildClipCaptions(
        cand,
        transcriptSegments,
        clipContent,
        !isStitchedReel ? options.captionOverride : undefined,
        options.captionWeights
      );
      const segTitle =
        (!isStitchedReel ? options.hookTitleOverride?.trim() : '') ||
        clipContent.find((c) => c.candidate_id === cand.id && c.content_type === 'title')?.text ||
        cand.narrative_primary_family;

      segments.push({
        candidate: cand,
        safeStart,
        safeEnd,
        durationSec,
        reelOffsetSec: runningOffsetSec,
        hookTitle: segTitle,
        captions: segCaptions,
      });

      for (const cap of segCaptions) {
        combinedCaptions.push({
          startRel: Number((runningOffsetSec + cap.startRel).toFixed(2)),
          endRel: Number((runningOffsetSec + Math.min(durationSec, cap.endRel)).toFixed(2)),
          text: cap.text,
        });
      }
      runningOffsetSec += durationSec;
    }

    const totalDurationSec = Math.max(0.5, runningOffsetSec + outroDurationSec);
    const introFrames = Math.round(introDurationSec * fps);
    const outroFrames = Math.round(outroDurationSec * fps);
    const totalFrames = Math.max(1, Math.round(totalDurationSec * fps));
    const srtContent = generateSrtContent(combinedCaptions);

    // Phase A: Probe AAC/Opus encoder & render synchronized stitched audio BEFORE opening VideoEncoder
    let renderedAudio: AudioBuffer | null = null;
    let audioProbe: ProbedAudioEncoder | null = null;
    let audioNote: string | undefined;

    if (options.includeAudio) {
      onProgress?.({
        phase: 'audio',
        percent: 5,
        currentClipSec: 0,
        totalClipSec: Number(totalDurationSec.toFixed(1)),
        etaSec: Math.max(1, Math.round(totalDurationSec * 0.6)),
        clipIndex,
        totalClips,
        encoderLabel: h264Probe.label,
      });
      audioProbe = await probeBestAudioEncoderConfig();
      if (audioProbe) {
        const audioResult = await renderSegmentsAudio({
          sourceFile,
          segments,
          totalDurationSec,
          targetRate: audioProbe.sampleRate,
          normalizeAudio: options.normalizeAudio,
          signal,
        });
        renderedAudio = audioResult.buffer;
        audioNote = audioResult.note;
        // Re-align audio probe sample rate if video-element fallback ran at a different device sample rate
        if (renderedAudio && renderedAudio.sampleRate !== audioProbe.sampleRate) {
          audioProbe = {
            ...audioProbe,
            sampleRate: renderedAudio.sampleRate,
            config: {
              ...audioProbe.config,
              sampleRate: renderedAudio.sampleRate,
            },
          };
        }
      } else {
        audioNote = 'Browser WebCodecs AudioEncoder (AAC & Opus) unavailable in this browser.';
      }
    }

    if (signal?.aborted) throw new Error('Export cancelled by user.');

    // Setup MP4 Muxer with firstTimestampBehavior: 'offset' so AAC/Opus priming timestamps never throw!
    let useOpfs = false;
    let arrayTarget: ArrayBufferTarget | null = null;
    let muxer: Muxer<ArrayBufferTarget | FileSystemWritableFileStreamTarget>;

    const muxerAudioOpts =
      renderedAudio && audioProbe
        ? {
            codec: audioProbe.muxerCodec,
            numberOfChannels: audioProbe.numberOfChannels,
            sampleRate: audioProbe.sampleRate,
          }
        : undefined;

    if (
      totalDurationSec > 120 &&
      typeof navigator !== 'undefined' &&
      navigator.storage &&
      typeof navigator.storage.getDirectory === 'function'
    ) {
      try {
        opfsRoot = await navigator.storage.getDirectory();
        opfsFileName = `cutbench_tmp_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp4`;
        const handle = await opfsRoot.getFileHandle(opfsFileName, { create: true });
        if (typeof handle.createWritable === 'function') {
          opfsWritable = await handle.createWritable();
          useOpfs = true;
        }
      } catch {
        useOpfs = false;
      }
    }

    if (useOpfs && opfsWritable) {
      const target = new FileSystemWritableFileStreamTarget(opfsWritable, {
        chunkSize: 4 * 1024 * 1024,
      });
      muxer = new Muxer({
        target,
        video: { codec: 'avc', width, height, frameRate: fps },
        audio: muxerAudioOpts,
        fastStart: false,
        firstTimestampBehavior: 'offset',
      });
    } else {
      arrayTarget = new ArrayBufferTarget();
      muxer = new Muxer({
        target: arrayTarget,
        video: { codec: 'avc', width, height, frameRate: fps },
        audio: muxerAudioOpts,
        fastStart: 'in-memory',
        firstTimestampBehavior: 'offset',
      });
    }

    const canvas = document.createElement('canvas');
    exportCanvas = canvas;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Unable to initialize 2D canvas context for GPU video export.');
    }

    // Phase B: Hardware-Accelerated VideoEncoder pass across all stitched segments
    let videoEncoderError: Error | null = null;
    let recoveryCount = 0;
    const createVideoEncoder = (): VideoEncoder => {
      const enc = new VideoEncoder({
        output: (chunk, meta) => {
          muxer.addVideoChunk(chunk, sanitizeVideoMeta(meta));
        },
        error: (err) => {
          videoEncoderError =
            err instanceof Error ? err : new Error('Hardware VideoEncoder failed.');
        },
      });
      enc.configure(h264Probe.config);
      return enc;
    };

    videoEncoder = createVideoEncoder();

    // Offscreen snapshot canvas for smooth crossfade / flash / dip-to-black transitions between cuts
    const prevFrameCanvas = document.createElement('canvas');
    prevFrameCanvas.width = width;
    prevFrameCanvas.height = height;
    const prevFrameCtx = prevFrameCanvas.getContext('2d', { alpha: false });
    let hasPrevFrame = false;

    const frameDurationUs = Math.round(1_000_000 / fps);
    const keyframeIntervalFrames = fps * 2;
    const transitionFrames = Math.round(0.34 * fps); // ~10 frames @ 30fps
    const startedWallMs = performance.now();
    let globalFrameIdx = 0;

    const encodeCurrentCanvasFrame = async (forceKeyframe: boolean) => {
      let forceRecoveryKeyframe = false;
      if ((videoEncoderError || videoEncoder!.state === 'closed') && recoveryCount < 1) {
        recoveryCount++;
        videoEncoderError = null;
        try {
          if (videoEncoder!.state !== 'closed') videoEncoder!.close();
        } catch {
          // ignore
        }
        videoEncoder = createVideoEncoder();
        forceRecoveryKeyframe = true;
      } else if (videoEncoderError) {
        throw videoEncoderError;
      }

      while (videoEncoder!.encodeQueueSize > 16) {
        await sleepMs(2);
        if (videoEncoderError) throw videoEncoderError;
      }

      const timestampUs = Math.round(globalFrameIdx * (1_000_000 / fps));
      const frame = new VideoFrame(canvas, {
        timestamp: timestampUs,
        duration: frameDurationUs,
      });
      videoEncoder!.encode(frame, {
        keyFrame:
          forceRecoveryKeyframe ||
          forceKeyframe ||
          globalFrameIdx % keyframeIntervalFrames === 0,
      });
      frame.close();
      globalFrameIdx++;
    };

    try {
      // 1. Optional Automated Intro Slate (blurred kinetic title card from Clip #1 — zero per-frame seeks!)
      if (introFrames > 0 && segments.length > 0) {
        await waitForVideoSeek(video, segments[0].safeStart);
        const introTitle =
          options.introTitle?.trim() || segments[0].hookTitle || 'HIGHLIGHT REEL';
        const introSubtitle =
          options.introSubtitle?.trim() || `${segments.length} Automated Highlight Cuts`;
        for (let f = 0; f < introFrames; f++) {
          if (signal?.aborted) throw new Error('Export cancelled by user.');
          drawSlateFrame(
            ctx,
            video,
            width,
            height,
            'intro',
            f / Math.max(1, introFrames - 1),
            introTitle,
            introSubtitle
          );
          await encodeCurrentCanvasFrame(f === 0);
        }
        if (prevFrameCtx) {
          prevFrameCtx.drawImage(canvas, 0, 0);
          hasPrevFrame = true;
        }
      }

      // Helper to render and encode a single frame of a segment with transitions + progress telemetry
      const renderAndEncodeSegmentFrame = async (
        seg: ExportTimelineSegment,
        segIdx: number,
        localFrame: number,
        resolvedTransition: Exclude<ExportTransitionStyle, 'auto'>
      ) => {
        const localRelSec = localFrame / fps;
        const activeCap =
          seg.captions.find((c) => localRelSec >= c.startRel && localRelSec <= c.endRel) ?? null;
        const titleRelSec = isStitchedReel && localRelSec > 2.5 ? 99 : localRelSec;
        drawExportFrame(ctx, video, width, height, options, titleRelSec, seg.hookTitle, activeCap);

        if (
          isStitchedReel &&
          hasPrevFrame &&
          localFrame < transitionFrames &&
          resolvedTransition !== 'hard_cut'
        ) {
          const t = (localFrame + 1) / transitionFrames;
          ctx.save();
          if (resolvedTransition === 'crossfade') {
            ctx.globalAlpha = Math.max(0, 1 - t);
            ctx.drawImage(prevFrameCanvas, 0, 0);
          } else if (resolvedTransition === 'flash_cut') {
            if (t < 0.35) {
              ctx.globalAlpha = 1;
              ctx.drawImage(prevFrameCanvas, 0, 0);
            }
            const flashAlpha = Math.sin(t * Math.PI) * 0.72;
            ctx.fillStyle = `rgba(226, 239, 255, ${flashAlpha.toFixed(3)})`;
            ctx.fillRect(0, 0, width, height);
          } else if (resolvedTransition === 'dip_to_black') {
            if (t < 0.5) {
              ctx.drawImage(prevFrameCanvas, 0, 0);
              ctx.fillStyle = `rgba(0, 0, 0, ${(t * 2).toFixed(3)})`;
              ctx.fillRect(0, 0, width, height);
            } else {
              ctx.fillStyle = `rgba(0, 0, 0, ${((1 - t) * 2).toFixed(3)})`;
              ctx.fillRect(0, 0, width, height);
            }
          }
          ctx.restore();
        }

        await encodeCurrentCanvasFrame(localFrame === 0);

        if (globalFrameIdx % 5 === 0 || globalFrameIdx >= totalFrames - 1) {
          const frac = Math.min(1, globalFrameIdx / Math.max(1, totalFrames));
          const elapsedSec = (performance.now() - startedWallMs) / 1000;
          const estTotalSec = frac > 0.02 ? elapsedSec / frac : totalDurationSec;
          const etaSec = Math.max(0, Math.round(estTotalSec - elapsedSec));
          onProgress?.({
            phase: 'rendering',
            percent: Math.min(89, Math.max(8, Math.round(8 + frac * 81))),
            currentClipSec: Number((globalFrameIdx / fps).toFixed(1)),
            totalClipSec: Number(totalDurationSec.toFixed(1)),
            etaSec,
            clipIndex: isStitchedReel ? segIdx + 1 : clipIndex,
            totalClips: isStitchedReel ? segments.length : totalClips,
            encoderLabel: `${h264Probe.label}${audioProbe ? ` + ${audioProbe.label}` : ''}`,
          });
        }
      };

      // 2. Stitched Highlight Segments using FAST SEQUENTIAL GPU DECODE (requestVideoFrameCallback @ 2x)
      // Eliminates 1,000+ random per-frame GOP seeks (5x–15x faster than per-frame seek!)
      // Automatically falls back to deterministic frame-step if the tab is backgrounded or rVFC unavailable.
      const supportsRvfc =
        typeof (video as HTMLVideoElement & { requestVideoFrameCallback?: unknown })
          .requestVideoFrameCallback === 'function';

      for (let segIdx = 0; segIdx < segments.length; segIdx++) {
        const seg = segments[segIdx];
        const segFrames = Math.max(1, Math.round(seg.durationSec * fps));
        const resolvedTransition: Exclude<ExportTransitionStyle, 'auto'> =
          options.transitionStyle === 'auto'
            ? seg.candidate.transition_in ?? 'crossfade'
            : options.transitionStyle;

        // Seek ONCE to segment start (zero mid-segment GOP rewinds!)
        await waitForVideoSeek(video, seg.safeStart);
        let localFrame = 0;

        if (supportsRvfc && typeof document !== 'undefined' && !document.hidden) {
          try {
            // 2.0x sequential hardware decode feeds ~30 source frames/sec at 60Hz display cadence (2x real-time!)
            video.playbackRate = 2.0;
            await video.play();

            await new Promise<void>((resolve, reject) => {
              let settled = false;
              let rvfcHandle: number | null = null;
              let watchdogTimer: number | null = null;
              let processing = false;

              const finish = (err?: Error) => {
                if (settled) return;
                settled = true;
                if (watchdogTimer !== null) window.clearTimeout(watchdogTimer);
                if (rvfcHandle !== null && typeof video.cancelVideoFrameCallback === 'function') {
                  try {
                    video.cancelVideoFrameCallback(rvfcHandle);
                  } catch {
                    // ignore
                  }
                }
                video.pause();
                if (err) reject(err);
                else resolve();
              };

              const armWatchdog = () => {
                if (watchdogTimer !== null) window.clearTimeout(watchdogTimer);
                // If user backgrounds the tab or decoder stalls > 850ms, cleanly break to fallback loop
                watchdogTimer = window.setTimeout(() => finish(), 850);
              };

              const onVideoFrame = async (
                _now: DOMHighResTimeStamp,
                metadata: VideoFrameCallbackMetadata
              ) => {
                if (settled) return;
                if (signal?.aborted) {
                  finish(new Error('Export cancelled by user.'));
                  return;
                }
                if (processing) {
                  rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
                  return;
                }
                processing = true;
                armWatchdog();

                try {
                  const mediaTime = Number.isFinite(metadata.mediaTime)
                    ? metadata.mediaTime
                    : video.currentTime;
                  // Adaptive drop-guard: if a slow machine jumps > 3 source frames in one tick, drop rate to 1.0x
                  const expectedNow = seg.safeStart + localFrame / fps;
                  if (mediaTime - expectedNow > 0.12 && video.playbackRate > 1.0) {
                    video.playbackRate = 1.0;
                  }

                  // Emit CFR frames up to the current GPU-decoded video frame
                  let emittedThisTick = 0;
                  while (
                    localFrame < segFrames &&
                    seg.safeStart + localFrame / fps <= Math.min(seg.safeEnd, mediaTime + 0.012)
                  ) {
                    await renderAndEncodeSegmentFrame(seg, segIdx, localFrame, resolvedTransition);
                    localFrame++;
                    emittedThisTick++;
                    if (emittedThisTick >= 4) break;
                  }

                  if (
                    localFrame >= segFrames ||
                    mediaTime >= seg.safeEnd - 0.01 ||
                    video.ended ||
                    document.hidden
                  ) {
                    finish();
                    return;
                  }

                  processing = false;
                  rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
                } catch (err) {
                  finish(err instanceof Error ? err : new Error('GPU frame encode error.'));
                }
              };

              armWatchdog();
              rvfcHandle = video.requestVideoFrameCallback(onVideoFrame);
            });
          } catch (err) {
            if (signal?.aborted) throw err;
            video.pause();
            // Seamless continuation via deterministic seek fallback below
          } finally {
            video.pause();
            video.playbackRate = 1.0;
          }
        }

        // Deterministic fallback for any remaining tail frames (or background tab / non-rVFC browser)
        while (localFrame < segFrames) {
          if (signal?.aborted) throw new Error('Export cancelled by user.');
          const targetTime = Math.min(seg.safeEnd, seg.safeStart + localFrame / fps);
          await waitForVideoSeek(video, targetTime);
          await renderAndEncodeSegmentFrame(seg, segIdx, localFrame, resolvedTransition);
          localFrame++;
        }

        // Snapshot final frame of this segment for transition into the next segment / outro
        if (prevFrameCtx) {
          prevFrameCtx.drawImage(canvas, 0, 0);
          hasPrevFrame = true;
        }
      }

      // 3. Optional Automated Outro Slate
      if (outroFrames > 0 && segments.length > 0) {
        const lastSeg = segments[segments.length - 1];
        await waitForVideoSeek(video, lastSeg.safeEnd);
        const outroTitle = options.outroTitle?.trim() || 'FINAL CUT COMPLETE';
        const outroSubtitle =
          options.outroSubtitle?.trim() || `${segments.length} Highlights · Auto-Edited`;
        for (let f = 0; f < outroFrames; f++) {
          if (signal?.aborted) throw new Error('Export cancelled by user.');
          drawSlateFrame(
            ctx,
            video,
            width,
            height,
            'outro',
            f / Math.max(1, outroFrames - 1),
            outroTitle,
            outroSubtitle
          );
          await encodeCurrentCanvasFrame(f === 0);
        }
      }
    } finally {
      releaseMediaResources(null, prevFrameCanvas);
    }

    await videoEncoder.flush();
    videoEncoder.close();
    videoEncoder = null;
    if (videoEncoderError) throw videoEncoderError;

    // Phase C: AAC-LC / Opus AudioEncoder pass (instantiated strictly AFTER VideoEncoder closed)
    let encodedAudioChunks = 0;
    if (renderedAudio && audioProbe) {
      onProgress?.({
        phase: 'audio',
        percent: 93,
        currentClipSec: Number(totalDurationSec.toFixed(1)),
        totalClipSec: Number(totalDurationSec.toFixed(1)),
        etaSec: 1,
        clipIndex,
        totalClips,
        encoderLabel: `${h264Probe.label} + ${audioProbe.label}`,
      });

      let audioEncoderError: Error | null = null;
      let lastAudioTsUs = 0;

      audioEncoder = new AudioEncoder({
        output: (chunk, meta) => {
          // Guard against negative priming timestamps from Windows AAC / Opus encoders
          const rawTs = Number.isFinite(chunk.timestamp) ? chunk.timestamp : lastAudioTsUs;
          const safeTs = Math.max(lastAudioTsUs, Math.max(0, rawTs));
          lastAudioTsUs = safeTs;
          muxer.addAudioChunk(chunk, meta, safeTs);
          encodedAudioChunks++;
        },
        error: (err) => {
          audioEncoderError =
            err instanceof Error ? err : new Error('AudioEncoder failed while encoding sound.');
        },
      });
      audioEncoder.configure(audioProbe.config);

      const sampleRate = renderedAudio.sampleRate;
      const totalSamples = renderedAudio.length;
      const ch0 = renderedAudio.getChannelData(0);
      const ch1 =
        renderedAudio.numberOfChannels > 1 ? renderedAudio.getChannelData(1) : ch0;
      const chunkFrames = audioProbe.muxerCodec === 'opus' ? 960 : 1024;

      for (let offset = 0; offset < totalSamples; offset += chunkFrames) {
        if (signal?.aborted) throw new Error('Export cancelled by user.');
        if (audioEncoderError) throw audioEncoderError;

        const framesThisChunk = Math.min(chunkFrames, totalSamples - offset);
        const planar = new Float32Array(framesThisChunk * 2);
        planar.set(ch0.subarray(offset, offset + framesThisChunk), 0);
        planar.set(ch1.subarray(offset, offset + framesThisChunk), framesThisChunk);

        const audioData = new AudioData({
          format: 'f32-planar',
          sampleRate,
          numberOfFrames: framesThisChunk,
          numberOfChannels: 2,
          timestamp: Math.round((offset / sampleRate) * 1_000_000),
          data: planar,
        });

        while (audioEncoder.encodeQueueSize > 16) {
          await sleepMs(2);
          if (audioEncoderError) throw audioEncoderError;
        }
        audioEncoder.encode(audioData);
        audioData.close();
      }

      await audioEncoder.flush();
      audioEncoder.close();
      audioEncoder = null;
      if (audioEncoderError) throw audioEncoderError;
    }

    // Phase D: Finalize standards-compliant MP4 container
    onProgress?.({
      phase: 'finalizing',
      percent: 98,
      currentClipSec: Number(totalDurationSec.toFixed(1)),
      totalClipSec: Number(totalDurationSec.toFixed(1)),
      etaSec: 0,
      clipIndex,
      totalClips,
      encoderLabel: `${h264Probe.label}${encodedAudioChunks > 0 && audioProbe ? ` + ${audioProbe.label}` : ''}`,
    });

    muxer.finalize();

    let finalBlob: Blob;
    if (useOpfs && opfsWritable && opfsRoot && opfsFileName) {
      await opfsWritable.close();
      opfsWritable = null;
      const handle = await opfsRoot.getFileHandle(opfsFileName);
      const fileObj = await handle.getFile();
      finalBlob = await new Response(fileObj.stream(), {
        headers: { 'Content-Type': 'video/mp4' },
      }).blob();
      await opfsRoot.removeEntry(opfsFileName).catch(() => undefined);
      opfsFileName = null;
    } else if (arrayTarget) {
      finalBlob = new Blob([arrayTarget.buffer], { type: 'video/mp4' });
    } else {
      throw new Error('MP4 muxer target did not produce output buffer.');
    }

    const baseStem = sourceFile.name
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 40);
    const ratioSlug = options.aspectRatio.replace(':', 'x');
    const fileTag = isStitchedReel
      ? `FinalCut_${candidates.length}clips`
      : `clip_${candidates[0].id.split('_').pop() ?? '01'}`;
    const fileName = `${baseStem}_${fileTag}_${ratioSlug}.mp4`;
    const srtFileName = `${baseStem}_${fileTag}_${ratioSlug}.srt`;

    return {
      id: `exp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      candidateId: isStitchedReel ? `final_cut_${candidates.length}` : candidates[0].id,
      fileName,
      srtFileName,
      srtContent,
      blob: finalBlob,
      objectUrl: URL.createObjectURL(finalBlob),
      mimeType: 'video/mp4',
      extension: 'mp4',
      sizeBytes: finalBlob.size,
      durationSec: Number(totalDurationSec.toFixed(1)),
      width,
      height,
      aspectRatio: options.aspectRatio,
      framingMode: options.framingMode,
      captionStyle: options.captionStyle,
      encoderUsed: `${h264Probe.label}${encodedAudioChunks > 0 && audioProbe ? ` + ${audioProbe.label}` : ''}`,
      hardwareAccelerated: h264Probe.hardwareAccelerated,
      audioIncluded: encodedAudioChunks > 0,
      audioNote:
        encodedAudioChunks > 0
          ? undefined
          : audioNote ?? (options.includeAudio ? 'Audio track was empty or unavailable.' : undefined),
      createdAt: new Date().toISOString(),
    };
  } finally {
    try {
      if (videoEncoder && videoEncoder.state !== 'closed') videoEncoder.close();
    } catch {
      // ignore
    }
    try {
      if (audioEncoder && audioEncoder.state !== 'closed') audioEncoder.close();
    } catch {
      // ignore
    }
    try {
      if (opfsWritable) await opfsWritable.close();
    } catch {
      // ignore
    }
    if (opfsRoot && opfsFileName) {
      await opfsRoot.removeEntry(opfsFileName).catch(() => undefined);
    }
    releaseMediaResources(video, exportCanvas);
    URL.revokeObjectURL(sourceUrl);
  }
}

/**
 * Stitches ALL selected highlight candidates in order into ONE continuous, seekable
 * Final Cut Highlight Reel (.mp4) with synchronized audio & crossfaded joins.
 */
export async function exportStitchedHighlightReel(params: {
  sourceFile: File;
  candidates: ClipCandidate[];
  transcriptSegments: TranscriptSegment[];
  clipContent: ClipContent[];
  options: VideoExportOptions;
  signal?: AbortSignal;
  onProgress?: (progress: VideoExportProgress) => void;
}): Promise<ExportedVideoArtifact> {
  return exportSegmentsWithWebCodecsMp4({
    ...params,
    isStitchedReel: true,
  });
}

/**
 * Cuts a single highlight clip from a local video file (50 GB-safe via URL.createObjectURL streaming),
 * reframes to the selected aspect ratio (PAR 1:1), burns in captions/title hooks, mixes synchronized audio,
 * and exports a standards-compliant, fully seekable H.264 + AAC/Opus MP4 via WebCodecs GPU acceleration.
 */
export async function exportCutVideoClip(params: {
  sourceFile: File;
  candidate: ClipCandidate;
  transcriptSegments: TranscriptSegment[];
  clipContent: ClipContent[];
  options: VideoExportOptions;
  clipIndex?: number;
  totalClips?: number;
  signal?: AbortSignal;
  onProgress?: (progress: VideoExportProgress) => void;
}): Promise<ExportedVideoArtifact> {
  const {
    sourceFile,
    candidate,
    transcriptSegments,
    clipContent,
    options,
    clipIndex,
    totalClips,
    signal,
    onProgress,
  } = params;

  const captions = buildClipCaptions(
    candidate,
    transcriptSegments,
    clipContent,
    options.captionOverride
  );
  const srtContent = generateSrtContent(captions);
  const hookTitle =
    options.hookTitleOverride?.trim() ||
    clipContent.find((c) => c.candidate_id === candidate.id && c.content_type === 'title')?.text ||
    candidate.narrative_primary_family;

  // Primary path: WebCodecs GPU-Accelerated H.264 + AAC/Opus MP4 via mp4-muxer
  if (typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined') {
    try {
      return await exportSegmentsWithWebCodecsMp4({
        sourceFile,
        candidates: [candidate],
        transcriptSegments,
        clipContent,
        options,
        isStitchedReel: false,
        clipIndex,
        totalClips,
        signal,
        onProgress,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : '';
      if (msg !== 'WEBCODECS_UNAVAILABLE') {
        throw err;
      }
    }
  }

  // Fallback path: MediaRecorder with background-tab-safe setInterval heartbeat (fixes rAF tab-freeze bug!)
  if (typeof MediaRecorder === 'undefined') {
    throw new Error('Neither WebCodecs nor MediaRecorder is supported in this browser. Use Chrome or Edge.');
  }

  const recorderFormat = detectBestRecorderFormat();
  const { width, height } = getExportDimensions(options.aspectRatio, options.quality);
  const fps = 30;
  const videoBitsPerSecond = options.quality === 'high' ? 8_500_000 : 4_500_000;

  const sourceUrl = URL.createObjectURL(sourceFile);
  const video = document.createElement('video');
  video.src = sourceUrl;
  video.preload = 'auto';
  video.playsInline = true;
  video.muted = false;

  let audioCtx: AudioContext | null = null;
  let canvasStream: MediaStream | null = null;
  let exportCanvas: HTMLCanvasElement | null = null;
  let recorder: MediaRecorder | null = null;
  let intervalId: number | null = null;

  try {
    onProgress?.({
      phase: 'seeking',
      percent: 2,
      currentClipSec: 0,
      totalClipSec: Math.max(1, candidate.end_sec - candidate.start_sec),
      etaSec: Math.max(1, candidate.end_sec - candidate.start_sec),
      clipIndex,
      totalClips,
      encoderLabel: recorderFormat.label,
    });

    await waitForLoadedMetadata(video);
    if (signal?.aborted) throw new Error('Export cancelled by user.');

    const safeStart = Math.max(0, Math.min(candidate.start_sec, Math.max(0, video.duration - 0.5)));
    const safeEnd = Math.min(
      video.duration > 0 ? video.duration : candidate.end_sec,
      Math.max(safeStart + 0.5, candidate.end_sec)
    );
    const clipDuration = Math.max(0.5, safeEnd - safeStart);

    await waitForVideoSeek(video, safeStart);
    if (signal?.aborted) throw new Error('Export cancelled by user.');

    const canvas = document.createElement('canvas');
    exportCanvas = canvas;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Unable to initialize 2D canvas context for video export.');
    }

    drawExportFrame(ctx, video, width, height, options, 0, hookTitle, captions[0]?.text ?? null);

    canvasStream = canvas.captureStream(fps);
    const combinedTracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

    if (options.includeAudio) {
      try {
        const AudioContextCtor =
          window.AudioContext ||
          (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
        if (AudioContextCtor) {
          audioCtx = new AudioContextCtor();
          if (audioCtx.state === 'suspended') {
            await audioCtx.resume();
          }
          const mediaSource = audioCtx.createMediaElementSource(video);
          const audioDest = audioCtx.createMediaStreamDestination();

          if (options.normalizeAudio) {
            const compressor = audioCtx.createDynamicsCompressor();
            compressor.threshold.value = -18;
            compressor.knee.value = 18;
            compressor.ratio.value = 4;
            compressor.attack.value = 0.005;
            compressor.release.value = 0.15;
            mediaSource.connect(compressor);
            compressor.connect(audioDest);
          } else {
            mediaSource.connect(audioDest);
          }

          audioDest.stream.getAudioTracks().forEach((track) => combinedTracks.push(track));
        }
      } catch {
        video.muted = true;
      }
    } else {
      video.muted = true;
    }

    const combinedStream = new MediaStream(combinedTracks);
    const recorderOptions: MediaRecorderOptions = {
      videoBitsPerSecond,
      audioBitsPerSecond: 192_000,
    };
    if (recorderFormat.mimeType && !recorderFormat.usesWebCodecs) {
      recorderOptions.mimeType = recorderFormat.mimeType;
    }

    const chunks: BlobPart[] = [];
    recorder = new MediaRecorder(combinedStream, recorderOptions);
    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) {
        chunks.push(ev.data);
      }
    };

    const stoppedPromise = new Promise<void>((resolve, reject) => {
      if (!recorder) return resolve();
      recorder.onstop = () => resolve();
      recorder.onerror = () => reject(new Error('MediaRecorder failed while encoding clip.'));
    });

    const onAbort = () => {
      video.pause();
      if (recorder && recorder.state !== 'inactive') {
        recorder.stop();
      }
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    recorder.start(250);
    await video.play();

    const startedWallMs = performance.now();

    await new Promise<void>((resolve, reject) => {
      // Background-tab-safe 33ms timer prevents frozen frames when switching tabs
      intervalId = window.setInterval(() => {
        if (signal?.aborted) {
          if (intervalId !== null) window.clearInterval(intervalId);
          intervalId = null;
          reject(new Error('Export cancelled by user.'));
          return;
        }

        const relSec = Math.max(0, video.currentTime - safeStart);
        const activeCap =
          captions.find((c) => relSec >= c.startRel && relSec <= c.endRel)?.text ?? null;

        drawExportFrame(ctx, video, width, height, options, relSec, hookTitle, activeCap);

        const pct = Math.min(99, Math.round((relSec / clipDuration) * 100));
        const elapsedSec = (performance.now() - startedWallMs) / 1000;
        const etaSec = Math.max(0, Math.round(clipDuration - relSec));

        onProgress?.({
          phase: 'rendering',
          percent: Math.max(3, pct),
          currentClipSec: Number(relSec.toFixed(1)),
          totalClipSec: Number(clipDuration.toFixed(1)),
          etaSec: elapsedSec > 0.5 ? etaSec : Math.round(clipDuration),
          clipIndex,
          totalClips,
          encoderLabel: 'MediaRecorder Fallback',
        });

        if (video.currentTime >= safeEnd - 0.03 || video.ended) {
          if (intervalId !== null) window.clearInterval(intervalId);
          intervalId = null;
          video.pause();
          resolve();
        }
      }, 33);
    });

    onProgress?.({
      phase: 'finalizing',
      percent: 99,
      currentClipSec: Number(clipDuration.toFixed(1)),
      totalClipSec: Number(clipDuration.toFixed(1)),
      etaSec: 0,
      clipIndex,
      totalClips,
      encoderLabel: 'MediaRecorder Fallback',
    });

    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
    await stoppedPromise;

    if (signal?.aborted) {
      throw new Error('Export cancelled by user.');
    }

    const finalMime = recorder.mimeType || 'video/webm';
    const extension: 'mp4' | 'webm' = finalMime.includes('mp4') ? 'mp4' : 'webm';
    const blob = new Blob(chunks, { type: finalMime });
    const baseStem = sourceFile.name
      .replace(/\.[^.]+$/, '')
      .replace(/[^a-zA-Z0-9_-]+/g, '_')
      .slice(0, 40);
    const ratioSlug = options.aspectRatio.replace(':', 'x');
    const slugIndex = candidate.id.split('_').pop() ?? '01';
    const fileName = `${baseStem}_clip_${slugIndex}_${ratioSlug}.${extension}`;
    const srtFileName = `${baseStem}_clip_${slugIndex}_${ratioSlug}.srt`;

    return {
      id: `exp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      candidateId: candidate.id,
      fileName,
      srtFileName,
      srtContent,
      blob,
      objectUrl: URL.createObjectURL(blob),
      mimeType: finalMime,
      extension,
      sizeBytes: blob.size,
      durationSec: Number(clipDuration.toFixed(1)),
      width,
      height,
      aspectRatio: options.aspectRatio,
      framingMode: options.framingMode,
      captionStyle: options.captionStyle,
      encoderUsed: 'MediaRecorder Fallback',
      hardwareAccelerated: false,
      audioIncluded: options.includeAudio && !video.muted,
      audioNote: 'Exported via MediaRecorder fallback (WebCodecs unavailable in this browser).',
      createdAt: new Date().toISOString(),
    };
  } finally {
    if (intervalId !== null) window.clearInterval(intervalId);
    canvasStream?.getTracks().forEach((t) => t.stop());
    releaseMediaResources(video, exportCanvas);
    if (audioCtx && audioCtx.state !== 'closed') {
      await audioCtx.close().catch(() => undefined);
    }
    URL.revokeObjectURL(sourceUrl);
  }
}

export function triggerBlobDownload(blob: Blob, fileName: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/**
 * Generates a ready-to-run Windows FFmpeg batch (.bat) script for hardware-accelerated
 * local AMD GPU (h264_amf) or CPU (libx264) cutting with the exact selected aspect ratio & timestamps.
 */
export function generateWindowsFfmpegBatchScript(params: {
  sourceName: string;
  candidates: ClipCandidate[];
  options: VideoExportOptions;
  useAmdAmf: boolean;
}): string {
  const { sourceName, candidates, options, useAmdAmf } = params;
  const { width, height } = getExportDimensions(options.aspectRatio, options.quality);
  const ratioSlug = options.aspectRatio.replace(':', 'x');

  const template = getFramingTemplate(options.framingTemplateId);
  const vfFilter = buildFfmpegVideoFilter({
    width,
    height,
    framingMode: options.framingMode,
    framingTemplateId: options.framingTemplateId,
    facecamCorner: options.facecamCorner,
    horizontalPan: options.horizontalPan,
    topRatio: template.topRatio,
    hudBottomRatio: template.hudBottomRatio,
  });

  const encoderArgs = useAmdAmf
    ? '-hwaccel d3d11va -c:v h264_amf -quality balanced -rc cqp -qp_i 20 -qp_p 22'
    : '-c:v libx264 -preset fast -crf 20';

  const lines = [
    '@echo off',
    'setlocal EnableDelayedExpansion',
    `set "INPUT_VIDEO=${sourceName}"`,
    `set "OUT_DIR=PersonalAutoEditor_Clips_${ratioSlug}"`,
    'if not exist "%OUT_DIR%" mkdir "%OUT_DIR%"',
    'echo ============================================================',
    `echo  Personal Auto Editor - FFmpeg Batch Cutter (${options.aspectRatio} @ ${width}x${height})`,
    'echo ============================================================',
    'if not exist "%INPUT_VIDEO%" (',
    '  echo Place this .bat file in the same folder as "%INPUT_VIDEO%" and run again.',
    '  pause',
    '  exit /b 1',
    ')',
    '',
  ];

  lines.push('if exist "%OUT_DIR%\\concat_list.txt" del "%OUT_DIR%\\concat_list.txt"');

  candidates.forEach((cand, idx) => {
    const clipNum = String(idx + 1).padStart(2, '0');
    const dur = Math.max(1, cand.end_sec - cand.start_sec);
    lines.push(
      `echo [${clipNum}/${String(candidates.length).padStart(2, '0')}] Cutting ${cand.narrative_primary_family} (${cand.start_sec}s - ${cand.end_sec}s)...`
    );
    lines.push(
      `ffmpeg -y -ss ${cand.start_sec} -i "%INPUT_VIDEO%" -t ${dur} ${encoderArgs} -vf "${vfFilter}" -c:a aac -b:a 192k -movflags +faststart "%OUT_DIR%\\clip_${clipNum}_${ratioSlug}.mp4"`
    );
    lines.push(`echo file 'clip_${clipNum}_${ratioSlug}.mp4' >> "%OUT_DIR%\\concat_list.txt"`);
  });

  if (candidates.length > 1) {
    lines.push(
      '',
      `echo Stitching ${candidates.length} highlight clips into FinalCut_Combined_${ratioSlug}.mp4...`,
      `ffmpeg -y -f concat -safe 0 -i "%OUT_DIR%\\concat_list.txt" -c copy -movflags +faststart "%OUT_DIR%\\FinalCut_Combined_${ratioSlug}.mp4"`
    );
  }

  lines.push('', 'echo Done! Exported clips and Final Cut saved to %OUT_DIR%', 'pause');
  return `${lines.join('\r\n')}\r\n`;
}
