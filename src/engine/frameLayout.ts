import type { FacecamCorner, FramingTemplateId } from '../types/cutbench';

export type ExportFramingMode =
  | 'fill_crop'
  | 'blur_fit'
  | 'letterbox_fit'
  | 'split_cam'
  | 'hud_3tier'
  | 'tutorial_pip';

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface CoverCropPlacement {
  src: Rect;
  dst: Rect;
  pixelAspectRatio: number;
  croppedWidthRatio: number;
  croppedHeightRatio: number;
}

export interface ContainPlacement {
  src: Rect;
  dst: Rect;
  scale: number;
  pixelAspectRatio: number;
  visibleWidthRatio: number;
  visibleHeightRatio: number;
}

/**
 * Pure Full-Frame Resize math (Zero Crop, Zero Stretch, PAR = 1:1).
 * Scales the entire source frame uniformly using Math.min(dw/vw, dh/vh)
 * so 100% of the source width and 100% of the source height fit inside the target box.
 *
 * Examples:
 * - 1920x1080 (16:9) -> 1080x1920 (9:16): placed at 1080x608 centered vertically (y=656), 0 pixels cropped.
 * - 1080x1920 (9:16) -> 1920x1080 (16:9): placed at 608x1080 centered horizontally (x=656), 0 pixels cropped.
 */
export function computeContainRect(
  srcW: number,
  srcH: number,
  dstX: number,
  dstY: number,
  dstW: number,
  dstH: number
): ContainPlacement {
  const safeSrcW = Math.max(2, srcW);
  const safeSrcH = Math.max(2, srcH);
  const safeDstW = Math.max(2, dstW);
  const safeDstH = Math.max(2, dstH);

  const scale = Math.min(safeDstW / safeSrcW, safeDstH / safeSrcH);
  const fitW = Math.max(2, Math.round(safeSrcW * scale));
  const fitH = Math.max(2, Math.round(safeSrcH * scale));
  const fitX = dstX + Math.round((safeDstW - fitW) / 2);
  const fitY = dstY + Math.round((safeDstH - fitH) / 2);

  const srcAspect = safeSrcW / safeSrcH;
  const dstAspect = fitW / fitH;

  return {
    src: { x: 0, y: 0, w: safeSrcW, h: safeSrcH },
    dst: { x: fitX, y: fitY, w: fitW, h: fitH },
    scale,
    pixelAspectRatio: Number((dstAspect / srcAspect).toFixed(4)),
    visibleWidthRatio: 1,
    visibleHeightRatio: 1,
  };
}

/**
 * Pure Aspect-Preserving Cover Crop math (PAR = 1:1, Zero Stretch).
 * Used only when the user explicitly opts into a zoomed crop or split panel.
 * Supports horizontal pan in [-1 (left) .. 0 (center) .. +1 (right)].
 */
export function computeCoverCropRect(
  regionX: number,
  regionY: number,
  regionW: number,
  regionH: number,
  dstX: number,
  dstY: number,
  dstW: number,
  dstH: number,
  horizontalPan: number
): CoverCropPlacement {
  const safeRegW = Math.max(2, regionW);
  const safeRegH = Math.max(2, regionH);
  const safeDstW = Math.max(2, dstW);
  const safeDstH = Math.max(2, dstH);

  const srcRatio = safeRegW / safeRegH;
  const dstRatio = safeDstW / safeDstH;

  let sx = regionX;
  let sy = regionY;
  let sw = safeRegW;
  let sh = safeRegH;

  if (srcRatio > dstRatio) {
    // Source region is wider than target box -> crop width with horizontal pan, preserve full height
    sw = safeRegH * dstRatio;
    const maxOffset = Math.max(0, safeRegW - sw);
    const normalizedPan = (Math.max(-1, Math.min(1, horizontalPan)) + 1) / 2;
    sx = regionX + maxOffset * normalizedPan;
  } else {
    // Source region is taller than target box -> crop height centered, preserve full width
    sh = safeRegW / dstRatio;
    sy = regionY + Math.max(0, (safeRegH - sh) / 2);
  }

  const cropAspect = sw / sh;

  return {
    src: { x: sx, y: sy, w: sw, h: sh },
    dst: { x: dstX, y: dstY, w: safeDstW, h: safeDstH },
    pixelAspectRatio: Number((dstRatio / cropAspect).toFixed(4)),
    croppedWidthRatio: Number((1 - sw / safeRegW).toFixed(4)),
    croppedHeightRatio: Number((1 - sh / safeRegH).toFixed(4)),
  };
}

export function computeFacecamSourceRect(
  srcW: number,
  srcH: number,
  corner: FacecamCorner
): Rect {
  const w = Math.max(2, Math.round(srcW * 0.36));
  const h = Math.max(2, Math.round(srcH * 0.42));
  const x = corner === 'top_right' || corner === 'bottom_right' ? Math.max(0, srcW - w) : 0;
  const y = corner === 'bottom_left' || corner === 'bottom_right' ? Math.max(0, srcH - h) : 0;
  return { x, y, w, h };
}

/**
 * Resolves the effective framing mode for a given output aspect ratio.
 * Fixes Bug 5A: Vertical split templates (`split_cam`, `hud_3tier`, `tutorial_pip`)
 * require a portrait canvas (height > width). When the user switches output aspect ratio
 * to landscape (16:9) or square (1:1), fall back to `blur_fit` (Full-Frame Resize, 0 crop)
 * instead of silently falling through to `fill_crop`!
 */
export function resolveEffectiveFramingMode(
  requestedMode: ExportFramingMode,
  targetWidth: number,
  targetHeight: number
): ExportFramingMode {
  const isPortrait = targetHeight > targetWidth;
  if (
    !isPortrait &&
    (requestedMode === 'split_cam' ||
      requestedMode === 'hud_3tier' ||
      requestedMode === 'tutorial_pip')
  ) {
    return 'blur_fit';
  }
  return requestedMode;
}

/**
 * Builds an FFmpeg crop expression that honors horizontalPan (-1..+1).
 * Fixes Bug 5B where Windows FFmpeg scripts ignored the user's pan slider.
 */
export function buildFfmpegCropPanExpr(
  width: number,
  height: number,
  horizontalPan: number
): string {
  const clamped = Math.max(-1, Math.min(1, horizontalPan));
  const normalized = Number(((clamped + 1) / 2).toFixed(4));
  return `crop=${width}:${height}:(iw-${width})*${normalized}:(ih-${height})/2`;
}

/**
 * Pure FFmpeg -vf filter builder matching drawExportFrame 1-for-1.
 */
export function buildFfmpegVideoFilter(params: {
  width: number;
  height: number;
  framingMode: ExportFramingMode;
  framingTemplateId: FramingTemplateId;
  facecamCorner: FacecamCorner;
  horizontalPan: number;
  topRatio: number;
  hudBottomRatio: number;
}): string {
  const {
    width,
    height,
    framingMode,
    facecamCorner,
    horizontalPan,
    topRatio,
    hudBottomRatio,
  } = params;

  const effectiveMode = resolveEffectiveFramingMode(framingMode, width, height);
  const camXExpr =
    facecamCorner === 'top_right' || facecamCorner === 'bottom_right' ? 'iw*0.64' : '0';
  const camYExpr =
    facecamCorner === 'bottom_left' || facecamCorner === 'bottom_right' ? 'ih*0.58' : '0';

  if (effectiveMode === 'blur_fit') {
    const bgCrop = buildFfmpegCropPanExpr(width, height, horizontalPan);
    return `split[bg][fg];[bg]scale=${width}:${height}:force_original_aspect_ratio=increase,${bgCrop},boxblur=20:5[bgb];[fg]scale=${width}:${height}:force_original_aspect_ratio=decrease[fgf];[bgb][fgf]overlay=(W-w)/2:(H-h)/2,setsar=1`;
  }

  if (effectiveMode === 'letterbox_fit') {
    return `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#070A10,setsar=1`;
  }

  if (effectiveMode === 'hud_3tier') {
    const topH = Math.max(2, Math.round((height * (topRatio || 0.28)) / 2) * 2);
    const hudH = Math.max(2, Math.round((height * (hudBottomRatio || 0.18)) / 2) * 2);
    const midH = Math.max(2, height - topH - hudH);
    const midCrop = buildFfmpegCropPanExpr(width, midH, horizontalPan);
    return `split=3[cam][game][hud];[cam]crop=iw*0.36:ih*0.42:${camXExpr}:${camYExpr},scale=${width}:${topH}:force_original_aspect_ratio=increase,crop=${width}:${topH}[top];[game]scale=${width}:${midH}:force_original_aspect_ratio=increase,${midCrop}[mid];[hud]crop=iw*0.64:ih*0.26:iw*0.18:ih*0.74,scale=${width}:${hudH}:force_original_aspect_ratio=increase,crop=${width}:${hudH}[bot];[top][mid][bot]vstack=inputs=3,setsar=1`;
  }

  if (effectiveMode === 'tutorial_pip') {
    const topH = Math.max(2, Math.round((height * (topRatio || 0.3)) / 2) * 2);
    const botH = Math.max(2, height - topH);
    return `split[cam][scr];[cam]crop=iw*0.36:ih*0.42:${camXExpr}:${camYExpr},scale=${width}:${topH}:force_original_aspect_ratio=increase,crop=${width}:${topH}[top];[scr]scale=${width}:${botH}:force_original_aspect_ratio=decrease,pad=${width}:${botH}:(ow-iw)/2:(oh-ih)/2:color=#070A10[bot];[top][bot]vstack,setsar=1`;
  }

  if (effectiveMode === 'split_cam') {
    const topH = Math.max(2, Math.round((height * (topRatio || 0.3)) / 2) * 2);
    const botH = Math.max(2, height - topH);
    const botCrop = buildFfmpegCropPanExpr(width, botH, horizontalPan);
    return `split[cam][game];[cam]crop=iw*0.36:ih*0.42:${camXExpr}:${camYExpr},scale=${width}:${topH}:force_original_aspect_ratio=increase,crop=${width}:${topH}[top];[game]scale=${width}:${botH}:force_original_aspect_ratio=increase,${botCrop}[bot];[top][bot]vstack,setsar=1`;
  }

  const fillCrop = buildFfmpegCropPanExpr(width, height, horizontalPan);
  return `scale=${width}:${height}:force_original_aspect_ratio=increase,${fillCrop},setsar=1`;
}
