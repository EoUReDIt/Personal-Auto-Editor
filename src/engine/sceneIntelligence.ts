import type {
  AfkDetectionWeights,
  AfkWindow,
  ClipCandidate,
  PresetConfig,
  SceneRepetitionGroup,
} from '../types/cutbench';
import { releaseMediaResources } from './edgeSnapping';

/**
 * Ambient-Aware Long-Term AFK & Repetitive Scene Intelligence Engine.
 *
 * Solves two real-world gaming auto-cut failure modes:
 * 1. Long-Term AFK with Active Ambient Environment:
 *    Games left online for minutes/hours still have swaying trees, idle breathing,
 *    rain/snow, UI clocks, and steady ambient soundtracks (-25 dBFS). Simple silence
 *    thresholds or 1-frame diffs miss these! We compare both short-interval center-viewport
 *    motion AND long-window macro anchor drift (15s–60s+ apart) + audio RMS variance
 *    flatness so idle worlds/lobbies/menus are caught accurately.
 * 2. Repetitive Scene / Loop Detection:
 *    Computes an 8x6 spatial block structural hash + 16-bin luma histogram per candidate
 *    to cluster visually identical scenes (repeated hallways, matchmaking lobbies,
 *    boss-retry runbacks, loading screens) and keep only the strongest unique take.
 *
 * All core math functions are 100% pure & Node-testable (zero DOM dependencies).
 */

export const DEFAULT_AFK_WEIGHTS: AfkDetectionWeights = {
  visual_static_weight: 0.35,
  macro_drift_weight: 0.4,
  ambient_audio_flatness_weight: 0.25,
  min_afk_window_sec: 12,
  repetition_penalty_weight: 0.35,
};

export function getPresetAfkWeights(preset: PresetConfig): AfkDetectionWeights {
  const profile = preset.cutting_rules.pacing_profile;
  if (profile === 'afk_cleanup') {
    return {
      visual_static_weight: 0.38,
      macro_drift_weight: 0.42,
      ambient_audio_flatness_weight: 0.2,
      min_afk_window_sec: Math.max(5, preset.cutting_rules.min_afk_gap_sec),
      repetition_penalty_weight: 0.45,
    };
  }
  if (profile === 'fast_paced') {
    return {
      visual_static_weight: 0.36,
      macro_drift_weight: 0.39,
      ambient_audio_flatness_weight: 0.25,
      min_afk_window_sec: Math.max(6, preset.cutting_rules.min_afk_gap_sec),
      repetition_penalty_weight: 0.42,
    };
  }
  if (profile === 'story_rpg') {
    return {
      // Story RPG has dialogue shots & slow cutscenes: require longer macro static lock before calling AFK
      visual_static_weight: 0.28,
      macro_drift_weight: 0.5,
      ambient_audio_flatness_weight: 0.22,
      min_afk_window_sec: Math.max(18, preset.cutting_rules.min_afk_gap_sec),
      repetition_penalty_weight: 0.28,
    };
  }
  return {
    ...DEFAULT_AFK_WEIGHTS,
    min_afk_window_sec: Math.max(8, preset.cutting_rules.min_afk_gap_sec),
  };
}

export interface VisualFrameFingerprint {
  timeSec: number;
  /** 8x6 (48) normalized mean luma blocks covering the center 76% gameplay region (ignores corner HUD/webcams). */
  spatialBlocks: number[];
  /** 16-bin normalized luma histogram. */
  histogram: number[];
  /** Mean brightness (0..1) for black/loading screen detection. */
  meanLuma: number;
}

export interface CandidateSceneAnalysis {
  candidateId: string;
  afkScore: number; // 0..1
  visualMotionScore: number; // 0..1
  repetitionScore: number; // 0..1
  sceneGroupId: number;
  isRepetitive: boolean;
}

export interface FullSceneIntelligenceResult {
  afkWindows: AfkWindow[];
  repetitionGroups: SceneRepetitionGroup[];
  candidateMetrics: Map<string, CandidateSceneAnalysis>;
  totalAfkSeconds: number;
  repetitiveCandidatesCount: number;
  usedRealFrames: boolean;
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

/**
 * Extracts a compact 8x6 center-weighted spatial block fingerprint + 16-bin luma histogram
 * from a downscaled RGBA frame (typically 64x36). Pure function (Node-testable).
 */
export function computeVisualFrameFingerprint(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  timeSec: number
): VisualFrameFingerprint {
  const cols = 8;
  const rows = 6;
  const blockSums = new Float64Array(cols * rows);
  const blockCounts = new Uint32Array(cols * rows);
  const hist = new Float64Array(16);

  // Crop out outer 12% margin on all 4 sides to avoid static corner webcams, HUD clocks, and chat overlays
  const x0 = Math.floor(width * 0.12);
  const x1 = Math.max(x0 + cols, Math.ceil(width * 0.88));
  const y0 = Math.floor(height * 0.12);
  const y1 = Math.max(y0 + rows, Math.ceil(height * 0.88));
  const roiW = Math.max(1, x1 - x0);
  const roiH = Math.max(1, y1 - y0);

  let totalLuma = 0;
  let totalPixels = 0;

  for (let y = y0; y < y1; y++) {
    const r = Math.min(rows - 1, Math.floor(((y - y0) / roiH) * rows));
    for (let x = x0; x < x1; x++) {
      const c = Math.min(cols - 1, Math.floor(((x - x0) / roiW) * cols));
      const idx = (y * width + x) * 4;
      const luma = (0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2]) / 255;
      const bIdx = r * cols + c;
      blockSums[bIdx] += luma;
      blockCounts[bIdx]++;
      const hBin = Math.min(15, Math.floor(luma * 16));
      hist[hBin]++;
      totalLuma += luma;
      totalPixels++;
    }
  }

  const spatialBlocks: number[] = [];
  for (let i = 0; i < cols * rows; i++) {
    spatialBlocks.push(
      Number((blockCounts[i] > 0 ? blockSums[i] / blockCounts[i] : 0).toFixed(4))
    );
  }
  const denom = Math.max(1, totalPixels);
  const histogram = Array.from(hist, (v) => Number((v / denom).toFixed(4)));
  const meanLuma = Number((totalLuma / denom).toFixed(4));

  return { timeSec, spatialBlocks, histogram, meanLuma };
}

/**
 * Computes visual similarity (0 = completely different scene, 1 = identical layout/scene)
 * between two frame fingerprints. Robust to small idle character sway, swaying trees, and weather particles.
 */
export function computeVisualFingerprintSimilarity(
  a: VisualFrameFingerprint,
  b: VisualFrameFingerprint
): number {
  if (a.spatialBlocks.length === 0 || b.spatialBlocks.length === 0) return 0;

  // 1. L1 similarity on 8x6 macro spatial blocks (ignores sub-block particle jitter)
  let blockDiff = 0;
  const len = Math.min(a.spatialBlocks.length, b.spatialBlocks.length);
  for (let i = 0; i < len; i++) {
    blockDiff += Math.abs(a.spatialBlocks[i] - b.spatialBlocks[i]);
  }
  const meanBlockDiff = blockDiff / Math.max(1, len);
  const spatialSim = clamp01(1 - meanBlockDiff * 2.4);

  // 2. Histogram intersection (0..1)
  let histOverlap = 0;
  const hLen = Math.min(a.histogram.length, b.histogram.length);
  for (let i = 0; i < hLen; i++) {
    histOverlap += Math.min(a.histogram[i], b.histogram[i]);
  }
  const histSim = clamp01(histOverlap);

  return Number((spatialSim * 0.68 + histSim * 0.32).toFixed(4));
}

/**
 * Computes audio variance flatness over a time slice [startSec, endSec].
 * Returns 0 (dynamic speech/action bursts) to 1 (steady flat ambient hum or silence).
 */
export function computeAudioFlatness(
  secRmsDb: number[],
  startSec: number,
  endSec: number
): number {
  if (secRmsDb.length === 0) return 0.5;
  const s0 = Math.max(0, Math.floor(startSec));
  const s1 = Math.min(secRmsDb.length, Math.max(s0 + 1, Math.ceil(endSec)));
  const slice = secRmsDb.slice(s0, s1);
  if (slice.length === 0) return 0.5;

  const mean = slice.reduce((a, b) => a + b, 0) / slice.length;
  // Dead silence (< -44 dB mean) is strongly flat/AFK
  if (mean <= -44) return 0.96;

  let varSum = 0;
  let maxDb = -60;
  for (const v of slice) {
    varSum += (v - mean) * (v - mean);
    if (v > maxDb) maxDb = v;
  }
  const stdDev = Math.sqrt(varSum / slice.length);
  const peakRange = maxDb - mean;

  // Ambient music/rain/wind has low stdDev (< 2.5 dB) and low peakRange (< 4 dB)
  // Active combat / commentary has high stdDev (> 5 dB) and punchy peaks (> 7 dB)
  const stdFlatness = clamp01(1 - stdDev / 6.5);
  const peakFlatness = clamp01(1 - peakRange / 10.5);
  return Number((stdFlatness * 0.65 + peakFlatness * 0.35).toFixed(3));
}

/**
 * Detects long-term AFK windows from sampled timeline fingerprints + per-second audio RMS,
 * catching BOTH silent AFK and active-ambient AFK (character standing still in a live world/lobby).
 * 100% pure & Node-testable.
 */
export function detectLongTermAfkWindows(params: {
  timelineFrames: VisualFrameFingerprint[];
  secRmsDb: number[];
  weights: AfkDetectionWeights;
}): AfkWindow[] {
  const { timelineFrames, secRmsDb, weights } = params;
  if (timelineFrames.length < 3) return [];

  const sorted = [...timelineFrames].sort((a, b) => a.timeSec - b.timeSec);
  const wSum = Math.max(
    0.01,
    weights.visual_static_weight +
      weights.macro_drift_weight +
      weights.ambient_audio_flatness_weight
  );

  // Track running anchor frame to detect long-term macro stillness even if ambient particles flicker
  let anchorIdx = 0;
  const frameIdleScores: Array<{ timeSec: number; score: number; reason: string }> = [];

  for (let i = 0; i < sorted.length; i++) {
    const cur = sorted[i];
    const prev = sorted[Math.max(0, i - 1)];
    const anchor = sorted[anchorIdx];

    const stepSim = i === 0 ? 0.5 : computeVisualFingerprintSimilarity(prev, cur);
    const macroSim = i === 0 ? 0.5 : computeVisualFingerprintSimilarity(anchor, cur);

    // If macro scene genuinely changed (camera moved / new area), reset the anchor
    if (macroSim < 0.84) {
      anchorIdx = i;
    }

    const dt = i > 0 ? Math.max(1, cur.timeSec - prev.timeSec) : 2;
    const audioFlat = computeAudioFlatness(secRmsDb, Math.max(0, cur.timeSec - dt), cur.timeSec + 1);

    // Visual static: similarity >= 0.88 means virtually no real player camera/gameplay motion
    const visualStaticSignal = clamp01((stepSim - 0.82) / 0.16);
    const macroStaticSignal = clamp01((macroSim - 0.84) / 0.14);
    const isNearBlackLoading = cur.meanLuma < 0.055;

    const weightedIdle = isNearBlackLoading
      ? 0.92
      : (visualStaticSignal * weights.visual_static_weight +
          macroStaticSignal * weights.macro_drift_weight +
          audioFlat * weights.ambient_audio_flatness_weight) /
        wSum;

    const reason = isNearBlackLoading
      ? 'Dark loading screen / transition hold'
      : audioFlat >= 0.65 && macroStaticSignal >= 0.6
      ? 'Long-term AFK (static scene with flat ambient audio)'
      : 'Static camera / idle lobby or menu screen';

    frameIdleScores.push({
      timeSec: cur.timeSec,
      score: Number(clamp01(weightedIdle).toFixed(3)),
      reason,
    });
  }

  // Group contiguous frames with idle score >= 0.66 into AFK windows >= min_afk_window_sec
  const windows: AfkWindow[] = [];
  let runStartIdx: number | null = null;

  const flushRun = (endIdx: number) => {
    if (runStartIdx === null) return;
    const startSec = frameIdleScores[runStartIdx].timeSec;
    const endSec = frameIdleScores[endIdx].timeSec;
    const dur = Number((endSec - startSec).toFixed(1));
    if (dur >= weights.min_afk_window_sec) {
      const slice = frameIdleScores.slice(runStartIdx, endIdx + 1);
      const avgConf = slice.reduce((s, f) => s + f.score, 0) / Math.max(1, slice.length);
      windows.push({
        start_sec: Number(startSec.toFixed(1)),
        end_sec: Number(endSec.toFixed(1)),
        duration_sec: dur,
        confidence: Number(avgConf.toFixed(2)),
        reason: slice[Math.floor(slice.length / 2)]?.reason ?? 'Long-term AFK window',
      });
    }
    runStartIdx = null;
  };

  for (let i = 0; i < frameIdleScores.length; i++) {
    if (frameIdleScores[i].score >= 0.66) {
      if (runStartIdx === null) runStartIdx = i;
    } else {
      if (runStartIdx !== null) flushRun(i - 1);
    }
  }
  if (runStartIdx !== null) {
    flushRun(frameIdleScores.length - 1);
  }

  return windows;
}

/**
 * Analyzes per-candidate frame pairs (start/mid/end) + timeline AFK windows to score:
 * - afkScore (0..1): overlap with long-term AFK windows + intra-clip visual stasis + audio flatness
 * - visualMotionScore (0..1): genuine gameplay motion inside the clip
 * - repetitionScore (0..1) + sceneGroupId: pairwise visual similarity across all candidates
 *
 * 100% pure & Node-testable.
 */
export function analyzeCandidatesSceneIntelligence(params: {
  candidates: ClipCandidate[];
  candidateFrames: Map<string, VisualFrameFingerprint[]>;
  timelineFrames: VisualFrameFingerprint[];
  secRmsDb: number[];
  weights: AfkDetectionWeights;
  similarityThreshold?: number;
}): FullSceneIntelligenceResult {
  const {
    candidates,
    candidateFrames,
    timelineFrames,
    secRmsDb,
    weights,
    similarityThreshold = 0.87,
  } = params;

  const afkWindows = detectLongTermAfkWindows({
    timelineFrames,
    secRmsDb,
    weights,
  });

  // 1. Representative fingerprint & intra-clip motion per candidate
  const repFrameByCand = new Map<string, VisualFrameFingerprint>();
  const motionByCand = new Map<string, number>();
  const afkByCand = new Map<string, number>();

  for (const cand of candidates) {
    const frames = candidateFrames.get(cand.id) ?? [];
    let visualMotion = 0.55;
    let intraStatic = 0.25;

    if (frames.length >= 2) {
      let totalDiff = 0;
      for (let i = 1; i < frames.length; i++) {
        const sim = computeVisualFingerprintSimilarity(frames[i - 1], frames[i]);
        totalDiff += 1 - sim;
      }
      const avgDiff = totalDiff / (frames.length - 1);
      // Also compare first vs last frame of the clip for macro gameplay progress
      const endToEndSim = computeVisualFingerprintSimilarity(frames[0], frames[frames.length - 1]);
      visualMotion = clamp01(avgDiff * 3.2 + (1 - endToEndSim) * 1.4);
      intraStatic = clamp01((endToEndSim - 0.83) / 0.15);
      repFrameByCand.set(cand.id, frames[Math.floor(frames.length / 2)]);
    } else if (frames.length === 1) {
      repFrameByCand.set(cand.id, frames[0]);
    }

    // Overlap ratio with detected long-term AFK windows
    let afkOverlapSec = 0;
    for (const win of afkWindows) {
      const ovStart = Math.max(cand.start_sec, win.start_sec);
      const ovEnd = Math.min(cand.end_sec, win.end_sec);
      if (ovEnd > ovStart) afkOverlapSec += ovEnd - ovStart;
    }
    const overlapRatio = clamp01(afkOverlapSec / Math.max(1, cand.duration_sec));
    const audioFlat = computeAudioFlatness(secRmsDb, cand.start_sec, cand.end_sec);

    const wSum = Math.max(
      0.01,
      weights.visual_static_weight +
        weights.macro_drift_weight +
        weights.ambient_audio_flatness_weight
    );
    const combinedAfk =
      overlapRatio >= 0.45
        ? Math.max(overlapRatio, 0.72)
        : clamp01(
            (intraStatic * weights.visual_static_weight +
              overlapRatio * weights.macro_drift_weight +
              audioFlat * weights.ambient_audio_flatness_weight) /
              wSum
          );

    motionByCand.set(cand.id, Number(visualMotion.toFixed(3)));
    afkByCand.set(cand.id, Number(combinedAfk.toFixed(3)));
  }

  // 2. Pairwise Visual Scene Repetition Clustering (Connected Components over similarity >= threshold)
  const parent = new Map<string, string>();
  const find = (id: string): string => {
    const p = parent.get(id) ?? id;
    if (p === id) return id;
    const root = find(p);
    parent.set(id, root);
    return root;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const maxSimByCand = new Map<string, number>();
  for (const c of candidates) {
    parent.set(c.id, c.id);
    maxSimByCand.set(c.id, 0);
  }

  const pairSims = new Map<string, number>();
  for (let i = 0; i < candidates.length; i++) {
    const ci = candidates[i];
    const fi = repFrameByCand.get(ci.id);
    if (!fi) continue;
    for (let j = i + 1; j < candidates.length; j++) {
      const cj = candidates[j];
      const fj = repFrameByCand.get(cj.id);
      if (!fj) continue;
      const sim = computeVisualFingerprintSimilarity(fi, fj);
      if (sim > (maxSimByCand.get(ci.id) ?? 0)) maxSimByCand.set(ci.id, sim);
      if (sim > (maxSimByCand.get(cj.id) ?? 0)) maxSimByCand.set(cj.id, sim);
      if (sim >= similarityThreshold) {
        union(ci.id, cj.id);
        pairSims.set(`${ci.id}|${cj.id}`, sim);
      }
    }
  }

  const components = new Map<string, ClipCandidate[]>();
  for (const c of candidates) {
    const root = find(c.id);
    const list = components.get(root) ?? [];
    list.push(c);
    components.set(root, list);
  }

  const repetitionGroups: SceneRepetitionGroup[] = [];
  const sceneGroupIdByCand = new Map<string, number>();
  const isRepetitiveByCand = new Map<string, boolean>();
  let nextGroupId = 1;
  let repetitiveCandidatesCount = 0;

  for (const members of components.values()) {
    const gid = nextGroupId++;
    // Keep the highest-impact, least-AFK take inside every visual scene group
    const sortedMembers = [...members].sort((a, b) => {
      const aRank = a.score * (1 - (afkByCand.get(a.id) ?? 0) * 0.65);
      const bRank = b.score * (1 - (afkByCand.get(b.id) ?? 0) * 0.65);
      return bRank - aRank;
    });
    const keeper = sortedMembers[0];

    for (let k = 0; k < sortedMembers.length; k++) {
      const m = sortedMembers[k];
      sceneGroupIdByCand.set(m.id, gid);
      const isDup = members.length > 1 && k > 0;
      isRepetitiveByCand.set(m.id, isDup);
      if (isDup) repetitiveCandidatesCount++;
    }

    if (members.length > 1) {
      let simSum = 0;
      let simCount = 0;
      for (let i = 0; i < members.length; i++) {
        for (let j = i + 1; j < members.length; j++) {
          const v =
            pairSims.get(`${members[i].id}|${members[j].id}`) ??
            pairSims.get(`${members[j].id}|${members[i].id}`);
          if (typeof v === 'number') {
            simSum += v;
            simCount++;
          }
        }
      }
      repetitionGroups.push({
        groupId: gid,
        memberCandidateIds: sortedMembers.map((m) => m.id),
        avgSimilarity: Number((simCount > 0 ? simSum / simCount : similarityThreshold).toFixed(3)),
        keptCandidateId: keeper.id,
        label: `Repeated Scene #${repetitionGroups.length + 1} (${members.length} similar takes)`,
      });
    }
  }

  const candidateMetrics = new Map<string, CandidateSceneAnalysis>();
  for (const c of candidates) {
    const maxSim = maxSimByCand.get(c.id) ?? 0;
    const repScore = isRepetitiveByCand.get(c.id)
      ? clamp01((maxSim - 0.72) / 0.28)
      : clamp01((maxSim - 0.88) / 0.12) * 0.35;
    candidateMetrics.set(c.id, {
      candidateId: c.id,
      afkScore: afkByCand.get(c.id) ?? 0,
      visualMotionScore: motionByCand.get(c.id) ?? 0.55,
      repetitionScore: Number(repScore.toFixed(3)),
      sceneGroupId: sceneGroupIdByCand.get(c.id) ?? 0,
      isRepetitive: Boolean(isRepetitiveByCand.get(c.id)),
    });
  }

  const totalAfkSeconds = Number(
    afkWindows.reduce((sum, w) => sum + w.duration_sec, 0).toFixed(1)
  );

  return {
    afkWindows,
    repetitionGroups,
    candidateMetrics,
    totalAfkSeconds,
    repetitiveCandidatesCount,
    usedRealFrames: timelineFrames.length > 0 || candidateFrames.size > 0,
  };
}

async function fastSeek(video: HTMLVideoElement, targetSec: number): Promise<void> {
  return new Promise((resolve) => {
    const maxT =
      Number.isFinite(video.duration) && video.duration > 0.1
        ? video.duration - 0.05
        : targetSec;
    const clamped = Math.max(0, Math.min(targetSec, maxT));
    if (Math.abs(video.currentTime - clamped) < 0.02 && video.readyState >= 2) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      video.removeEventListener('seeked', done);
      resolve();
    }, 900);
    const done = () => {
      window.clearTimeout(timer);
      resolve();
    };
    video.addEventListener('seeked', done, { once: true });
    video.currentTime = clamped;
  });
}

/**
 * Browser-side fast GPU-decoded frame sampler that fingerprints BOTH:
 * - Coarse timeline samples (up to 36 evenly spaced frames across the whole video) for Long-Term AFK detection
 * - 2-3 frames per highlight candidate (start / mid / end) for intra-clip motion & Repetitive Scene detection
 *
 * Strictly bounded by timeoutMs (default 7s) and uses a tiny 64x36 canvas so memory is < 20 KB.
 */
export async function scanRealVideoSceneIntelligence(params: {
  sourceFile: File;
  candidates: ClipCandidate[];
  sourceDurationSec: number;
  secRmsDb: number[];
  weights: AfkDetectionWeights;
  timeoutMs?: number;
}): Promise<FullSceneIntelligenceResult> {
  const {
    sourceFile,
    candidates,
    sourceDurationSec,
    secRmsDb,
    weights,
    timeoutMs = 7500,
  } = params;

  if (typeof document === 'undefined' || candidates.length === 0) {
    return analyzeCandidatesSceneIntelligence({
      candidates,
      candidateFrames: new Map(),
      timelineFrames: [],
      secRmsDb,
      weights,
    });
  }

  const sourceUrl = URL.createObjectURL(sourceFile);
  const video = document.createElement('video');
  const canvas = document.createElement('canvas');
  const W = 64;
  const H = 36;
  canvas.width = W;
  canvas.height = H;

  const timelineFrames: VisualFrameFingerprint[] = [];
  const candidateFrames = new Map<string, VisualFrameFingerprint[]>();

  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = sourceUrl;

    await new Promise<void>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error('Scene scan timeout')), 3500);
      const onLoaded = () => {
        window.clearTimeout(timer);
        resolve();
      };
      const onErr = () => {
        window.clearTimeout(timer);
        reject(new Error('Video decode unavailable for scene scan'));
      };
      video.addEventListener('loadeddata', onLoaded, { once: true });
      video.addEventListener('error', onErr, { once: true });
    });

    const ctx = canvas.getContext('2d', { alpha: false, willReadFrequently: true });
    if (!ctx) {
      return analyzeCandidatesSceneIntelligence({
        candidates,
        candidateFrames,
        timelineFrames,
        secRmsDb,
        weights,
      });
    }

    const duration = Math.max(sourceDurationSec, Number.isFinite(video.duration) ? video.duration : 0);
    const deadline = performance.now() + timeoutMs;

    const sampleAt = async (t: number): Promise<VisualFrameFingerprint> => {
      await fastSeek(video, t);
      ctx.drawImage(video, 0, 0, W, H);
      const img = ctx.getImageData(0, 0, W, H);
      return computeVisualFrameFingerprint(img.data, W, H, t);
    };

    // Pass 1: Coarse timeline sweep (18-32 frames) for long-term AFK window detection
    const timelineCount = Math.max(8, Math.min(28, Math.round(duration / Math.max(4, weights.min_afk_window_sec * 0.6))));
    for (let i = 0; i < timelineCount; i++) {
      if (performance.now() > deadline * 0.55) break;
      const t = (i / Math.max(1, timelineCount - 1)) * Math.max(0.5, duration - 0.5);
      timelineFrames.push(await sampleAt(t));
    }

    // Pass 2: Candidate visual fingerprinting (2 frames per candidate: 20% and 78% of clip)
    for (const cand of candidates.slice(0, 20)) {
      if (performance.now() > deadline) break;
      const dur = Math.max(0.5, cand.end_sec - cand.start_sec);
      const f1 = await sampleAt(cand.start_sec + dur * 0.22);
      const f2 = await sampleAt(cand.start_sec + dur * 0.78);
      candidateFrames.set(cand.id, [f1, f2]);
    }

    return analyzeCandidatesSceneIntelligence({
      candidates,
      candidateFrames,
      timelineFrames,
      secRmsDb,
      weights,
    });
  } catch {
    return analyzeCandidatesSceneIntelligence({
      candidates,
      candidateFrames,
      timelineFrames,
      secRmsDb,
      weights,
    });
  } finally {
    releaseMediaResources(video, canvas);
    URL.revokeObjectURL(sourceUrl);
  }
}
