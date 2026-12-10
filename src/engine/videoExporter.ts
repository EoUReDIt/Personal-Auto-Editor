import type {
  ClipCandidate,
  ClipContent,
  FacecamCorner,
  FramingTemplateId,
  TranscriptSegment,
} from '../types/cutbench';
import { releaseMediaResources } from './edgeSnapping';

export type ExportAspectRatioId = '16:9' | '9:16' | '9:30' | '4:5' | '1:1';
export type ExportFramingMode =
  | 'fill_crop'
  | 'blur_fit'
  | 'letterbox_fit'
  | 'split_cam'
  | 'hud_3tier'
  | 'tutorial_pip';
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
    id: 'opus_30_70_split',
    label: '30/70 Cam + Game Split',
    category: 'gaming',
    bestFor: 'OpusClip / StreamLadder standard: 30% facecam on top, 70% gameplay below.',
    framingMode: 'split_cam',
    usesFacecam: true,
    topRatio: 0.3,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Standard 30/70 gaming split: keep center gameplay action and corner webcam reaction aligned.',
  },
  {
    id: 'reaction_42_58_split',
    label: '42/58 Reaction Split',
    category: 'gaming',
    bestFor: 'Co-op chaos, horror jumpscares, and big streamer facial reactions.',
    framingMode: 'split_cam',
    usesFacecam: true,
    topRatio: 0.42,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Reaction-first 42/58 split: emphasize expressive facecam moments paired with gameplay payoff.',
  },
  {
    id: 'hud_3tier_stack',
    label: '3-Tier HUD Stack',
    category: 'gaming',
    bestFor: 'Competitive FPS & MOBA: 28% cam + 54% crosshair action + 18% bottom HUD strip.',
    framingMode: 'hud_3tier',
    usesFacecam: true,
    topRatio: 0.28,
    hudBottomRatio: 0.18,
    aiCropGuidance:
      'Competitive 3-tier HUD stack: prioritize high-action kills, crosshair clutches, and HUD/scoreboard spikes.',
  },
  {
    id: 'action_center_crop',
    label: 'Crosshair Action Crop',
    category: 'gaming',
    bestFor: 'Fast-paced FPS, racing, or no-cam gameplay zoomed tightly on center action.',
    framingMode: 'fill_crop',
    usesFacecam: false,
    topRatio: 0,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Tight center-crosshair action crop: prioritize rapid motion, eliminations, and tight jump-cut pacing.',
  },
  {
    id: 'story_cinematic_blur',
    label: 'Story Cinematic Blur-Fit',
    category: 'gaming',
    bestFor: 'Story RPGs & cutscenes: preserves full wide frame and bottom game subtitles.',
    framingMode: 'blur_fit',
    usesFacecam: false,
    topRatio: 0,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Story/Cutscene full-frame blur-fit: preserve full wide cinematography, dialogue arcs, and bottom subtitles.',
  },
  {
    id: 'clean_matte_fit',
    label: 'Exact Matte Fit (Full Frame)',
    category: 'general',
    bestFor: 'Trailers, ultrawide captures, and reviews with zero cropping and clean bars.',
    framingMode: 'letterbox_fit',
    usesFacecam: false,
    topRatio: 0,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Full-frame letterbox fit: keep entire horizontal composition intact with zero edge cropping.',
  },
  {
    id: 'tutorial_screen_pip',
    label: 'Tutorial / Presenter Split',
    category: 'general',
    bestFor: 'Non-gaming walkthroughs, podcasts & screen demos: presenter cam + readable screen.',
    framingMode: 'tutorial_pip',
    usesFacecam: true,
    topRatio: 0.3,
    hudBottomRatio: 0,
    aiCropGuidance:
      'Tutorial/Podcast split: keep presenter facecam crisp on top and full readable screen/slides below.',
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
  hookTitleOverride?: string;
  captionOverride?: string;
}

export const DEFAULT_VIDEO_EXPORT_OPTIONS: VideoExportOptions = {
  aspectRatio: '9:16',
  framingTemplateId: 'opus_30_70_split',
  framingMode: 'split_cam',
  facecamCorner: 'top_right',
  horizontalPan: 0,
  captionStyle: 'bold_gaming',
  captionPosition: 'bottom',
  showHookTitle: true,
  quality: 'standard',
  includeAudio: true,
  normalizeAudio: true,
};

export interface VideoExportProgress {
  phase: 'seeking' | 'rendering' | 'finalizing';
  percent: number;
  currentClipSec: number;
  totalClipSec: number;
  etaSec: number;
  clipIndex?: number;
  totalClips?: number;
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
  createdAt: string;
}

export function getExportDimensions(
  aspectRatio: ExportAspectRatioId,
  quality: ExportQualityTier
): { width: number; height: number } {
  const spec =
    EXPORT_ASPECT_RATIOS.find((item) => item.id === aspectRatio) ?? EXPORT_ASPECT_RATIOS[0];
  return quality === 'high'
    ? { width: spec.highWidth, height: spec.highHeight }
    : { width: spec.standardWidth, height: spec.standardHeight };
}

export function detectBestRecorderFormat(): {
  mimeType: string;
  extension: 'mp4' | 'webm';
  label: string;
} {
  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: '', extension: 'webm', label: 'Unsupported' };
  }

  const candidates: Array<{ mimeType: string; extension: 'mp4' | 'webm'; label: string }> = [
    { mimeType: 'video/mp4;codecs=avc1.42E01E,mp4a.40.2', extension: 'mp4', label: 'MP4 (H.264 + AAC)' },
    { mimeType: 'video/mp4;codecs=avc1,mp4a.40.2', extension: 'mp4', label: 'MP4 (H.264 + AAC)' },
    { mimeType: 'video/mp4', extension: 'mp4', label: 'MP4' },
    { mimeType: 'video/webm;codecs=vp9,opus', extension: 'webm', label: 'WebM (VP9 + Opus)' },
    { mimeType: 'video/webm;codecs=vp8,opus', extension: 'webm', label: 'WebM (VP8 + Opus)' },
    { mimeType: 'video/webm', extension: 'webm', label: 'WebM' },
  ];

  for (const candidate of candidates) {
    if (MediaRecorder.isTypeSupported(candidate.mimeType)) {
      return candidate;
    }
  }

  return { mimeType: '', extension: 'webm', label: 'Browser Default' };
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
  captionOverride?: string
): Array<{ startRel: number; endRel: number; text: string }> {
  const clipDuration = Math.max(1, candidate.end_sec - candidate.start_sec);

  if (captionOverride && captionOverride.trim().length > 0) {
    const words = captionOverride.trim().split(/\s+/);
    const chunkSize = 7;
    const chunks: string[] = [];
    for (let i = 0; i < words.length; i += chunkSize) {
      chunks.push(words.slice(i, i + chunkSize).join(' '));
    }
    const segLen = clipDuration / Math.max(1, chunks.length);
    return chunks.map((text, idx) => ({
      startRel: Number((idx * segLen).toFixed(2)),
      endRel: Number(Math.min(clipDuration, (idx + 1) * segLen).toFixed(2)),
      text,
    }));
  }

  const overlapping = transcriptSegments
    .filter((seg) => seg.end_sec > candidate.start_sec && seg.start_sec < candidate.end_sec)
    .map((seg) => ({
      startRel: Math.max(0, seg.start_sec - candidate.start_sec),
      endRel: Math.min(clipDuration, seg.end_sec - candidate.start_sec),
      text: seg.text.trim(),
    }))
    .filter((seg) => seg.text.length > 0 && seg.endRel > seg.startRel);

  if (overlapping.length > 0) {
    return overlapping;
  }

  const fallbackCaption =
    clipContent.find((c) => c.candidate_id === candidate.id && c.content_type === 'caption')?.text ||
    clipContent.find((c) => c.candidate_id === candidate.id && c.content_type === 'title')?.text ||
    `${candidate.narrative_primary_family} (${candidate.tags.join(' · ')})`;

  return [
    {
      startRel: 0.4,
      endRel: Math.max(2, clipDuration - 0.4),
      text: fallbackCaption,
    },
  ];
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
  const safeRegW = Math.max(2, regionW);
  const safeRegH = Math.max(2, regionH);
  const srcRatio = safeRegW / safeRegH;
  const dstRatio = dw / dh;

  let sx = regionX;
  let sy = regionY;
  let sw = safeRegW;
  let sh = safeRegH;

  if (srcRatio > dstRatio) {
    // Source region is wider than target box -> crop width symmetrically/panned, preserve full height
    sw = safeRegH * dstRatio;
    const maxOffset = Math.max(0, safeRegW - sw);
    const normalizedPan = (Math.max(-1, Math.min(1, horizontalPan)) + 1) / 2;
    sx = regionX + maxOffset * normalizedPan;
  } else {
    // Source region is taller than target box -> crop height centered, preserve full width
    sh = safeRegW / dstRatio;
    sy = regionY + Math.max(0, (safeRegH - sh) / 2);
  }

  ctx.drawImage(video, sx, sy, sw, sh, dx, dy, dw, dh);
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
  const scale = Math.min(dw / vw, dh / vh);
  const fitW = Math.round(vw * scale);
  const fitH = Math.round(vh * scale);
  const fitX = dx + Math.round((dw - fitW) / 2);
  const fitY = dy + Math.round((dh - fitH) / 2);
  ctx.drawImage(video, 0, 0, vw, vh, fitX, fitY, fitW, fitH);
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
  const w = Math.round(vw * 0.36);
  const h = Math.round(vh * 0.42);
  const x = corner === 'top_right' || corner === 'bottom_right' ? Math.max(0, vw - w) : 0;
  const y = corner === 'bottom_left' || corner === 'bottom_right' ? Math.max(0, vh - h) : 0;
  return { x, y, w, h };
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
  activeCaptionText: string | null
) {
  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.fillStyle = '#070A10';
  ctx.fillRect(0, 0, width, height);

  const vw = video.videoWidth || 1920;
  const vh = video.videoHeight || 1080;
  const template = getFramingTemplate(options.framingTemplateId);

  if (options.framingMode === 'blur_fit') {
    // Fast 36x64 downscale-upscale blurred backdrop + 36% black scrim (60 fps cross-browser)
    drawFastBlurBackdrop(ctx, video, 0, 0, width, height, options.horizontalPan, 0.36);

    // Exact uniform-scaled uncropped foreground (PAR 1:1)
    drawContainFrame(ctx, video, 0, 0, width, height);
  } else if (options.framingMode === 'letterbox_fit') {
    // Exact uniform-scaled uncropped video over clean solid matte bars (PAR 1:1)
    drawContainFrame(ctx, video, 0, 0, width, height);
  } else if (options.framingMode === 'hud_3tier' && height > width) {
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
  } else if (options.framingMode === 'tutorial_pip' && height > width) {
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
  } else if (options.framingMode === 'split_cam' && height > width) {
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

  // Burned-in Captions
  if (options.captionStyle !== 'off' && activeCaptionText && activeCaptionText.trim().length > 0) {
    const isBoldGaming = options.captionStyle === 'bold_gaming';
    const fontSize = Math.max(
      22,
      Math.round(width * (isBoldGaming ? 0.056 : 0.042))
    );
    ctx.font = `${isBoldGaming ? '800' : '600'} ${fontSize}px "Inter", system-ui, sans-serif`;
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    const displayText = isBoldGaming ? activeCaptionText.toUpperCase() : activeCaptionText;
    const lines = wrapTextLines(ctx, displayText, width * 0.84);
    const lineHeight = Math.round(fontSize * 1.28);
    const totalTextHeight = lines.length * lineHeight;

    let anchorY = Math.round(height * 0.82);
    if (options.captionPosition === 'middle') {
      anchorY = Math.round(height * 0.52);
    } else if (options.captionPosition === 'top') {
      anchorY = Math.round(height * 0.2);
    }

    const startY = anchorY - totalTextHeight / 2;

    if (!isBoldGaming) {
      const maxW = Math.max(...lines.map((l) => ctx.measureText(l).width), width * 0.25);
      const padX = Math.round(fontSize * 0.75);
      const padY = Math.round(fontSize * 0.4);
      const rectW = Math.min(width * 0.92, maxW + padX * 2);
      const rectH = totalTextHeight + padY * 2;
      ctx.fillStyle = 'rgba(11, 15, 23, 0.78)';
      drawRoundedRect(ctx, (width - rectW) / 2, startY - padY, rectW, rectH, 10);
      ctx.fill();
    }

    lines.forEach((line, idx) => {
      const y = startY + lineHeight * (idx + 0.5);
      if (isBoldGaming) {
        ctx.lineJoin = 'round';
        ctx.strokeStyle = 'rgba(0, 0, 0, 0.95)';
        ctx.lineWidth = Math.max(5, Math.round(fontSize * 0.2));
        ctx.strokeText(line, width / 2, y);
        ctx.fillStyle = idx === lines.length - 1 ? '#FACC15' : '#FFFFFF';
        ctx.fillText(line, width / 2, y);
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

    if (Math.abs(video.currentTime - clamped) < 0.04 && video.readyState >= 2) {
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

/**
 * Cuts a real clip from a local video file (10 GB-safe via URL.createObjectURL streaming),
 * reframes to the selected aspect ratio, burns in captions/title hooks, mixes synchronized audio,
 * and exports a playable MP4/WebM Blob + SRT subtitle file.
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

  if (typeof MediaRecorder === 'undefined') {
    throw new Error('MediaRecorder is not supported in this browser. Use Chrome, Edge, or Firefox.');
  }

  const recorderFormat = detectBestRecorderFormat();
  const { width, height } = getExportDimensions(options.aspectRatio, options.quality);
  const fps = 30;
  const videoBitsPerSecond = options.quality === 'high' ? 8_500_000 : 4_500_000;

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

  const sourceUrl = URL.createObjectURL(sourceFile);
  const video = document.createElement('video');
  video.src = sourceUrl;
  video.preload = 'auto';
  video.playsInline = true;
  video.muted = false; // Must stay unmuted for Web Audio MediaElementSource capture; routed silently to MediaStreamDestination

  let audioCtx: AudioContext | null = null;
  let canvasStream: MediaStream | null = null;
  let exportCanvas: HTMLCanvasElement | null = null;
  let recorder: MediaRecorder | null = null;
  let rafId: number | null = null;

  try {
    onProgress?.({
      phase: 'seeking',
      percent: 2,
      currentClipSec: 0,
      totalClipSec: Math.max(1, candidate.end_sec - candidate.start_sec),
      etaSec: Math.max(1, candidate.end_sec - candidate.start_sec),
      clipIndex,
      totalClips,
    });

    await waitForLoadedMetadata(video);

    if (signal?.aborted) {
      throw new Error('Export cancelled by user.');
    }

    const safeStart = Math.max(0, Math.min(candidate.start_sec, Math.max(0, video.duration - 0.5)));
    const safeEnd = Math.min(
      video.duration > 0 ? video.duration : candidate.end_sec,
      Math.max(safeStart + 0.5, candidate.end_sec)
    );
    const clipDuration = Math.max(0.5, safeEnd - safeStart);

    await waitForVideoSeek(video, safeStart);

    if (signal?.aborted) {
      throw new Error('Export cancelled by user.');
    }

    const canvas = document.createElement('canvas');
    exportCanvas = canvas;
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) {
      throw new Error('Unable to initialize 2D canvas context for video export.');
    }

    // Draw initial frame before starting recorder
    drawExportFrame(ctx, video, width, height, options, 0, hookTitle, captions[0]?.text ?? null);

    canvasStream = canvas.captureStream(fps);
    const combinedTracks: MediaStreamTrack[] = [...canvasStream.getVideoTracks()];

    if (options.includeAudio) {
      try {
        const AudioContextCtor =
          window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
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
        // Fallback silently to video-only track if browser blocks Web Audio routing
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
    if (recorderFormat.mimeType) {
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
      const step = () => {
        if (signal?.aborted) {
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
        });

        if (video.currentTime >= safeEnd - 0.03 || video.ended) {
          video.pause();
          resolve();
          return;
        }

        rafId = window.requestAnimationFrame(step);
      };

      rafId = window.requestAnimationFrame(step);
    });

    onProgress?.({
      phase: 'finalizing',
      percent: 99,
      currentClipSec: Number(clipDuration.toFixed(1)),
      totalClipSec: Number(clipDuration.toFixed(1)),
      etaSec: 0,
      clipIndex,
      totalClips,
    });

    if (recorder.state !== 'inactive') {
      recorder.stop();
    }
    await stoppedPromise;

    if (signal?.aborted) {
      throw new Error('Export cancelled by user.');
    }

    const finalMime = recorder.mimeType || recorderFormat.mimeType || 'video/webm';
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
      createdAt: new Date().toISOString(),
    };
  } finally {
    if (rafId !== null) window.cancelAnimationFrame(rafId);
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
  const camXExpr =
    options.facecamCorner === 'top_right' || options.facecamCorner === 'bottom_right'
      ? 'iw*0.64'
      : '0';
  const camYExpr =
    options.facecamCorner === 'bottom_left' || options.facecamCorner === 'bottom_right'
      ? 'ih*0.58'
      : '0';

  let vfFilter: string;
  if (options.framingMode === 'blur_fit') {
    vfFilter = `split[bg][fg];[bg]scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},boxblur=20:5[bgb];[fg]scale=${width}:${height}:force_original_aspect_ratio=decrease[fgf];[bgb][fgf]overlay=(W-w)/2:(H-h)/2,setsar=1`;
  } else if (options.framingMode === 'letterbox_fit') {
    vfFilter = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#070A10,setsar=1`;
  } else if (options.framingMode === 'hud_3tier' && height > width) {
    const topH = Math.round((height * (template.topRatio || 0.28)) / 2) * 2;
    const hudH = Math.round((height * (template.hudBottomRatio || 0.18)) / 2) * 2;
    const midH = height - topH - hudH;
    vfFilter = `split=3[cam][game][hud];[cam]crop=iw*0.36:ih*0.42:${camXExpr}:${camYExpr},scale=${width}:${topH}:force_original_aspect_ratio=increase,crop=${width}:${topH}[top];[game]scale=${width}:${midH}:force_original_aspect_ratio=increase,crop=${width}:${midH}[mid];[hud]crop=iw*0.64:ih*0.26:iw*0.18:ih*0.74,scale=${width}:${hudH}:force_original_aspect_ratio=increase,crop=${width}:${hudH}[bot];[top][mid][bot]vstack=inputs=3,setsar=1`;
  } else if (options.framingMode === 'tutorial_pip' && height > width) {
    const topH = Math.round((height * (template.topRatio || 0.3)) / 2) * 2;
    const botH = height - topH;
    vfFilter = `split[cam][scr];[cam]crop=iw*0.36:ih*0.42:${camXExpr}:${camYExpr},scale=${width}:${topH}:force_original_aspect_ratio=increase,crop=${width}:${topH}[top];[scr]scale=${width}:${botH}:force_original_aspect_ratio=decrease,pad=${width}:${botH}:(ow-iw)/2:(oh-ih)/2:color=#070A10[bot];[top][bot]vstack,setsar=1`;
  } else if (options.framingMode === 'split_cam' && height > width) {
    const topH = Math.round((height * (template.topRatio || 0.3)) / 2) * 2;
    const botH = height - topH;
    vfFilter = `split[cam][game];[cam]crop=iw*0.36:ih*0.42:${camXExpr}:${camYExpr},scale=${width}:${topH}:force_original_aspect_ratio=increase,crop=${width}:${topH}[top];[game]scale=${width}:${botH}:force_original_aspect_ratio=increase,crop=${width}:${botH}[bot];[top][bot]vstack,setsar=1`;
  } else {
    vfFilter = `scale=${width}:${height}:force_original_aspect_ratio=increase,crop=${width}:${height},setsar=1`;
  }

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

  candidates.forEach((cand, idx) => {
    const clipNum = String(idx + 1).padStart(2, '0');
    const dur = Math.max(1, cand.end_sec - cand.start_sec);
    lines.push(
      `echo [${clipNum}/${String(candidates.length).padStart(2, '0')}] Cutting ${cand.narrative_primary_family} (${cand.start_sec}s - ${cand.end_sec}s)...`
    );
    lines.push(
      `ffmpeg -y -ss ${cand.start_sec} -i "%INPUT_VIDEO%" -t ${dur} ${encoderArgs} -vf "${vfFilter}" -c:a aac -b:a 192k -movflags +faststart "%OUT_DIR%\\clip_${clipNum}_${ratioSlug}.mp4"`
    );
  });

  lines.push('', 'echo Done! Exported clips saved to %OUT_DIR%', 'pause');
  return `${lines.join('\r\n')}\r\n`;
}
