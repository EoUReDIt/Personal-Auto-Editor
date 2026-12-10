import type { ClipCandidate } from '../types/cutbench';
import { releaseMediaResources } from './edgeSnapping';

export interface ExtractedVisionKeyframe {
  candidate_id: string;
  timestamp_sec: number;
  dataUrl: string;
  width: number;
  height: number;
}

export interface BrowserGpuSummary {
  webglSupported: boolean;
  renderer: string;
  vendor: string;
  hardwareConcurrency: number;
  webCodecsVideoEncoder: boolean;
  webCodecsAudioEncoder: boolean;
}

/**
 * Safely probes browser GPU renderer / hardware capabilities without crashing
 * in headless or restricted WebGL environments.
 */
export function detectBrowserGpuSummary(): BrowserGpuSummary {
  const base: BrowserGpuSummary = {
    webglSupported: false,
    renderer: 'Unknown GPU',
    vendor: 'Browser',
    hardwareConcurrency:
      typeof navigator !== 'undefined' && typeof navigator.hardwareConcurrency === 'number'
        ? navigator.hardwareConcurrency
        : 4,
    webCodecsVideoEncoder: typeof VideoEncoder !== 'undefined' && typeof VideoFrame !== 'undefined',
    webCodecsAudioEncoder: typeof AudioEncoder !== 'undefined' && typeof AudioData !== 'undefined',
  };

  if (typeof document === 'undefined') return base;

  const canvas = document.createElement('canvas');
  try {
    const gl =
      (canvas.getContext('webgl2') as WebGL2RenderingContext | null) ||
      (canvas.getContext('webgl') as WebGLRenderingContext | null);
    if (!gl) return base;

    base.webglSupported = true;
    const debugExt = gl.getExtension('WEBGL_debug_renderer_info');
    if (debugExt) {
      const renderer = gl.getParameter(debugExt.UNMASKED_RENDERER_WEBGL);
      const vendor = gl.getParameter(debugExt.UNMASKED_VENDOR_WEBGL);
      if (typeof renderer === 'string' && renderer.trim()) base.renderer = renderer.trim();
      if (typeof vendor === 'string' && vendor.trim()) base.vendor = vendor.trim();
    } else {
      const renderer = gl.getParameter(gl.RENDERER);
      const vendor = gl.getParameter(gl.VENDOR);
      if (typeof renderer === 'string' && renderer.trim()) base.renderer = renderer.trim();
      if (typeof vendor === 'string' && vendor.trim()) base.vendor = vendor.trim();
    }
    gl.getExtension('WEBGL_lose_context')?.loseContext();
  } catch {
    // ignore WebGL sandbox errors
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }

  return base;
}

async function seekToTimestamp(video: HTMLVideoElement, targetSec: number): Promise<void> {
  return new Promise((resolve) => {
    const maxT =
      Number.isFinite(video.duration) && video.duration > 0.1
        ? video.duration - 0.05
        : targetSec;
    const clamped = Math.max(0, Math.min(targetSec, maxT));
    if (Math.abs(video.currentTime - clamped) < 0.01 && video.readyState >= 2) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      video.removeEventListener('seeked', done);
      resolve();
    }, 1500);
    const done = () => {
      window.clearTimeout(timer);
      resolve();
    };
    video.addEventListener('seeked', done, { once: true });
    video.currentTime = clamped;
  });
}

/**
 * Extracts compact, downscaled JPEG keyframes (<= 384px wide) directly in the browser
 * using GPU-accelerated video decoding + canvas downscale.
 * Raw video files NEVER leave the user's device; only tiny JPEG frames (~15–25 KB each)
 * are returned for multimodal Cloud AI analysis.
 */
export async function extractCandidateKeyframes(params: {
  sourceFile: File;
  candidates: ClipCandidate[];
  maxFramesTotal?: number;
  targetWidth?: number;
  jpegQuality?: number;
  timeoutMs?: number;
}): Promise<ExtractedVisionKeyframe[]> {
  const {
    sourceFile,
    candidates,
    maxFramesTotal = 8,
    targetWidth = 384,
    jpegQuality = 0.62,
    timeoutMs = 12_000,
  } = params;

  if (typeof document === 'undefined' || candidates.length === 0 || maxFramesTotal <= 0) {
    return [];
  }

  const sourceUrl = URL.createObjectURL(sourceFile);
  const video = document.createElement('video');
  const canvas = document.createElement('canvas');
  const frames: ExtractedVisionKeyframe[] = [];

  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = sourceUrl;

    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Keyframe probe timed out.')), 4500);
      const onLoaded = () => {
        window.clearTimeout(timer);
        resolve();
      };
      const onErr = () => {
        window.clearTimeout(timer);
        reject(new Error('Browser could not decode video for keyframe extraction.'));
      };
      video.addEventListener('loadeddata', onLoaded, { once: true });
      video.addEventListener('error', onErr, { once: true });
    });

    const vw = video.videoWidth || 1280;
    const vh = video.videoHeight || 720;
    const scale = Math.min(1, targetWidth / Math.max(1, vw));
    const outW = Math.max(64, Math.round((vw * scale) / 2) * 2);
    const outH = Math.max(64, Math.round((vh * scale) / 2) * 2);

    canvas.width = outW;
    canvas.height = outH;
    const ctx = canvas.getContext('2d', { alpha: false });
    if (!ctx) return [];

    const deadline = performance.now() + timeoutMs;
    const perCand = candidates.length <= 4 ? 2 : 1;

    for (const cand of candidates) {
      if (frames.length >= maxFramesTotal || performance.now() > deadline) break;
      const dur = Math.max(0.5, cand.end_sec - cand.start_sec);
      const samplePoints =
        perCand === 2
          ? [cand.start_sec + dur * 0.25, cand.start_sec + dur * 0.72]
          : [cand.start_sec + dur * 0.5];

      for (const ts of samplePoints) {
        if (frames.length >= maxFramesTotal || performance.now() > deadline) break;
        await seekToTimestamp(video, ts);
        ctx.drawImage(video, 0, 0, outW, outH);
        const dataUrl = canvas.toDataURL('image/jpeg', jpegQuality);
        if (dataUrl.startsWith('data:image/jpeg;base64,')) {
          frames.push({
            candidate_id: cand.id,
            timestamp_sec: Number(ts.toFixed(1)),
            dataUrl,
            width: outW,
            height: outH,
          });
        }
      }
    }

    return frames;
  } catch {
    return frames;
  } finally {
    releaseMediaResources(video, canvas);
    URL.revokeObjectURL(sourceUrl);
  }
}
