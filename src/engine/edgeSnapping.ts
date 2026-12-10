import type { ClipCandidate } from '../types/cutbench';
import { MIN_FIT_CUT_SEC, restoreTargetBand } from './highlightPolicy';

/**
 * Pure + Browser Edge-Snapping Module inspired by PilotPenguin Highlighters:
 * 1. Visual Shot-Boundary Snapping:
 *    - 64x36 grayscale luma ((77R + 150G + 29B) >> 8) + 32-bin histogram
 *    - score = (chi² / 2) + (MAD / 255)
 *    - Hard-cut threshold = max(0.30, median + 6 * max(MAD_stat, 0.01))
 *    - Calm point = local min <= 0.5 * median (when median >= 0.04)
 *    - Snap radii: ±1.0s hard-cut, ±0.5s calm point
 * 2. Speech-Safe Audio Snapping (runs AFTER visual snapping so speech wins conflicts):
 *    - 20ms hop (16 kHz mono), RMS dBFS floor -100 dB, digital silence ignored <= -90 dB
 *    - Noise floor = quietest 0.2s sliding mean; peak = 95th percentile
 *    - Requires dynamic range >= 15 dB (cleanly disables on constant music/wind)
 *    - Silence threshold = floor + max(10 dB, 0.35 * (peak - floor))
 *    - Min gap 0.2s, speech edge pad 0.1s, search radius ±0.75s bidirectional / ±2.0s outward
 * 3. Audio Excitement Peaks Extractor (ISS-005):
 *    - Extracts lightweight per-second dBFS loudness peaks to feed directly into VLM prompts.
 */

export const SHOT_FRAME_WIDTH = 64;
export const SHOT_FRAME_HEIGHT = 36;
export const HISTOGRAM_BINS = 32;
export const MAX_AUDIO_DECODE_BYTES = 600 * 1024 * 1024; // 600 MB cap so multi-GB VODs never OOM

export interface GrayFrameSample {
  timeSec: number;
  luma: Uint8Array;
  histogram: Float32Array;
}

export interface ShotBoundaryAnalysis {
  hardCutTimes: number[];
  calmTimes: number[];
  medianDiff: number;
  hardCutThreshold: number;
}

export interface SilenceGap {
  startSec: number;
  endSec: number;
}

export interface AudioExcitementPeak {
  sec: number;
  rmsDb: number;
  relativeSpikeDb: number;
}

export interface AudioCutAnalysisResult {
  enabled: boolean;
  reason: string;
  noiseFloorDb: number;
  peakDb: number;
  dynamicRangeDb: number;
  silenceThresholdDb: number;
  silenceGaps: SilenceGap[];
  excitementPeaks: AudioExcitementPeak[];
}

export interface EdgeSnapSummary {
  candidates: ClipCandidate[];
  visualSnapsApplied: number;
  audioSnapsApplied: number;
  revertedByGuardrail: number;
  audioSkippedReason?: string;
  excitementPeaks: AudioExcitementPeak[];
}

// ============================================================================
// PURE MATH: Visual Shot-Boundary Detection (Node-testable, zero DOM)
// ============================================================================

export function computeLumaAndHistogram(rgba: Uint8ClampedArray | Uint8Array): {
  luma: Uint8Array;
  histogram: Float32Array;
} {
  const pixelCount = Math.floor(rgba.length / 4);
  const luma = new Uint8Array(pixelCount);
  const histogram = new Float32Array(HISTOGRAM_BINS);
  const invCount = pixelCount > 0 ? 1 / pixelCount : 0;

  for (let i = 0; i < pixelCount; i++) {
    const base = i * 4;
    const y = (77 * rgba[base] + 150 * rgba[base + 1] + 29 * rgba[base + 2]) >> 8;
    luma[i] = y;
    const bin = Math.min(HISTOGRAM_BINS - 1, y >> 3);
    histogram[bin] += invCount;
  }

  return { luma, histogram };
}

export function computeShotDiffScore(a: GrayFrameSample, b: GrayFrameSample): number {
  let chiSq = 0;
  for (let i = 0; i < HISTOGRAM_BINS; i++) {
    const sum = a.histogram[i] + b.histogram[i];
    if (sum > 1e-6) {
      const diff = a.histogram[i] - b.histogram[i];
      chiSq += (diff * diff) / sum;
    }
  }

  const len = Math.min(a.luma.length, b.luma.length);
  let madSum = 0;
  for (let i = 0; i < len; i++) {
    madSum += Math.abs(a.luma[i] - b.luma[i]);
  }
  const mad = len > 0 ? madSum / len : 0;

  // Equal 0.5 / 0.5 effective blend over [0..1] + [0..1]
  return Number((chiSq / 2 + mad / 255).toFixed(4));
}

function medianOf(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export function detectShotBoundaries(samples: GrayFrameSample[]): ShotBoundaryAnalysis {
  if (samples.length < 3) {
    return { hardCutTimes: [], calmTimes: [], medianDiff: 0, hardCutThreshold: 0.3 };
  }

  const diffs: Array<{ timeSec: number; score: number }> = [];
  for (let i = 1; i < samples.length; i++) {
    diffs.push({
      timeSec: samples[i].timeSec,
      score: computeShotDiffScore(samples[i - 1], samples[i]),
    });
  }

  const scores = diffs.map((d) => d.score);
  const med = medianOf(scores);
  const madStat = medianOf(scores.map((s) => Math.abs(s - med)));
  const hardCutThreshold = Math.max(0.3, med + 6 * Math.max(madStat, 0.01));

  const hardCutTimes: number[] = [];
  const calmTimes: number[] = [];

  for (let i = 0; i < diffs.length; i++) {
    const cur = diffs[i];
    if (cur.score >= hardCutThreshold) {
      hardCutTimes.push(Number(cur.timeSec.toFixed(2)));
    } else if (med >= 0.04 && cur.score <= 0.5 * med) {
      const prev = i > 0 ? diffs[i - 1].score : Infinity;
      const next = i < diffs.length - 1 ? diffs[i + 1].score : Infinity;
      if (cur.score <= prev && cur.score <= next) {
        calmTimes.push(Number(cur.timeSec.toFixed(2)));
      }
    }
  }

  return {
    hardCutTimes,
    calmTimes,
    medianDiff: Number(med.toFixed(4)),
    hardCutThreshold: Number(hardCutThreshold.toFixed(4)),
  };
}

export function snapEdgeToShotBoundary(
  edgeSec: number,
  analysis: ShotBoundaryAnalysis
): { snappedSec: number; snapped: boolean; kind: 'hard_cut' | 'calm' | 'none' } {
  // Prefer hard cut within ±1.0s
  let bestHard: number | null = null;
  let bestHardDist = 1.01;
  for (const t of analysis.hardCutTimes) {
    const d = Math.abs(t - edgeSec);
    if (d <= 1.0 && d < bestHardDist) {
      bestHardDist = d;
      bestHard = t;
    }
  }
  if (bestHard !== null) {
    return { snappedSec: bestHard, snapped: true, kind: 'hard_cut' };
  }

  // Fallback to calm motion minimum within ±0.5s
  let bestCalm: number | null = null;
  let bestCalmDist = 0.51;
  for (const t of analysis.calmTimes) {
    const d = Math.abs(t - edgeSec);
    if (d <= 0.5 && d < bestCalmDist) {
      bestCalmDist = d;
      bestCalm = t;
    }
  }
  if (bestCalm !== null) {
    return { snappedSec: bestCalm, snapped: true, kind: 'calm' };
  }

  return { snappedSec: edgeSec, snapped: false, kind: 'none' };
}

// ============================================================================
// PURE MATH: Speech-Safe Silence & Audio Excitement Detection (Node-testable)
// ============================================================================

export function analyzeMonoAudioSamples(
  samples: Float32Array,
  sampleRateHz: number
): AudioCutAnalysisResult {
  const hopSamples = Math.max(1, Math.round(sampleRateHz * 0.02)); // 20ms hop
  const frameCount = Math.floor(samples.length / hopSamples);
  if (frameCount < 25) {
    return {
      enabled: false,
      reason: 'Audio clip too short for silence analysis.',
      noiseFloorDb: -100,
      peakDb: -100,
      dynamicRangeDb: 0,
      silenceThresholdDb: -40,
      silenceGaps: [],
      excitementPeaks: [],
    };
  }

  const rmsDbFrames = new Float32Array(frameCount);
  const nonSilentDb: number[] = [];

  for (let f = 0; f < frameCount; f++) {
    const start = f * hopSamples;
    let sumSq = 0;
    for (let i = 0; i < hopSamples; i++) {
      const v = samples[start + i];
      sumSq += v * v;
    }
    const rms = Math.sqrt(sumSq / hopSamples);
    const db = rms > 1e-5 ? Math.max(-100, 20 * Math.log10(rms)) : -100;
    rmsDbFrames[f] = db;
    if (db > -90) {
      nonSilentDb.push(db);
    }
  }

  if (nonSilentDb.length < 15) {
    return {
      enabled: false,
      reason: 'Track is mostly digital silence (<= -90 dBFS).',
      noiseFloorDb: -100,
      peakDb: -100,
      dynamicRangeDb: 0,
      silenceThresholdDb: -45,
      silenceGaps: [],
      excitementPeaks: [],
    };
  }

  // Noise floor = quietest 0.2s (10-frame) sliding mean among non-digital-silence windows
  const winFrames = 10;
  let noiseFloorDb = Infinity;
  for (let f = 0; f <= frameCount - winFrames; f++) {
    let sum = 0;
    let valid = 0;
    for (let k = 0; k < winFrames; k++) {
      const v = rmsDbFrames[f + k];
      if (v > -90) {
        sum += v;
        valid++;
      }
    }
    if (valid >= 6) {
      const avg = sum / valid;
      if (avg < noiseFloorDb) noiseFloorDb = avg;
    }
  }
  if (!Number.isFinite(noiseFloorDb)) {
    noiseFloorDb = -60;
  }

  // Peak = 95th percentile of non-silent dB
  const sorted = [...nonSilentDb].sort((a, b) => a - b);
  const peakDb = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
  const dynamicRangeDb = peakDb - noiseFloorDb;

  // Build per-second excitement peaks (ISS-005) regardless of speech-snap enablement
  const framesPerSec = Math.max(1, Math.round(1 / 0.02));
  const totalSeconds = Math.floor(frameCount / framesPerSec);
  const secMeans: number[] = [];
  for (let s = 0; s < totalSeconds; s++) {
    let sum = 0;
    for (let k = 0; k < framesPerSec; k++) {
      sum += rmsDbFrames[s * framesPerSec + k];
    }
    secMeans.push(sum / framesPerSec);
  }
  const globalMeanDb =
    secMeans.length > 0 ? secMeans.reduce((a, b) => a + b, 0) / secMeans.length : -30;

  const excitementPeaks: AudioExcitementPeak[] = [];
  for (let s = 0; s < secMeans.length; s++) {
    const rel = secMeans[s] - globalMeanDb;
    if (rel >= 4.5 && secMeans[s] > -32) {
      excitementPeaks.push({
        sec: s,
        rmsDb: Number(secMeans[s].toFixed(1)),
        relativeSpikeDb: Number(rel.toFixed(1)),
      });
    }
  }
  excitementPeaks.sort((a, b) => b.relativeSpikeDb - a.relativeSpikeDb);
  const topExcitementPeaks = excitementPeaks.slice(0, 24).sort((a, b) => a.sec - b.sec);

  if (dynamicRangeDb < 15) {
    return {
      enabled: false,
      reason: `Dynamic range ${dynamicRangeDb.toFixed(1)} dB (< 15 dB required; constant music/noise detected).`,
      noiseFloorDb: Number(noiseFloorDb.toFixed(1)),
      peakDb: Number(peakDb.toFixed(1)),
      dynamicRangeDb: Number(dynamicRangeDb.toFixed(1)),
      silenceThresholdDb: Number((noiseFloorDb + 10).toFixed(1)),
      silenceGaps: [],
      excitementPeaks: topExcitementPeaks,
    };
  }

  const silenceThresholdDb = noiseFloorDb + Math.max(10, 0.35 * dynamicRangeDb);
  const minGapFrames = 10; // 0.20s at 20ms hop
  const silenceGaps: SilenceGap[] = [];
  let gapStartFrame = -1;

  for (let f = 0; f < frameCount; f++) {
    const isSilent = rmsDbFrames[f] <= silenceThresholdDb;
    if (isSilent && gapStartFrame === -1) {
      gapStartFrame = f;
    } else if (!isSilent && gapStartFrame !== -1) {
      if (f - gapStartFrame >= minGapFrames) {
        silenceGaps.push({
          startSec: Number((gapStartFrame * 0.02).toFixed(2)),
          endSec: Number((f * 0.02).toFixed(2)),
        });
      }
      gapStartFrame = -1;
    }
  }
  if (gapStartFrame !== -1 && frameCount - gapStartFrame >= minGapFrames) {
    silenceGaps.push({
      startSec: Number((gapStartFrame * 0.02).toFixed(2)),
      endSec: Number((frameCount * 0.02).toFixed(2)),
    });
  }

  return {
    enabled: true,
    reason: `Detected ${silenceGaps.length} silence gaps (floor ${noiseFloorDb.toFixed(1)} dB, peak ${peakDb.toFixed(1)} dB, threshold ${silenceThresholdDb.toFixed(1)} dB).`,
    noiseFloorDb: Number(noiseFloorDb.toFixed(1)),
    peakDb: Number(peakDb.toFixed(1)),
    dynamicRangeDb: Number(dynamicRangeDb.toFixed(1)),
    silenceThresholdDb: Number(silenceThresholdDb.toFixed(1)),
    silenceGaps,
    excitementPeaks: topExcitementPeaks,
  };
}

/**
 * Moves a cut edge sitting inside active speech to the nearest silence gap.
 * Search radius: ±0.75s bidirectional, or ±2.0s outward extension if no bidirectional gap found.
 * Applies 0.1s speech edge pad so words never clip on entry/exit.
 */
export function snapEdgeToSpeechSilence(
  edgeSec: number,
  edgeType: 'start' | 'end',
  gaps: SilenceGap[],
  sourceDurationSec: number
): { snappedSec: number; snapped: boolean } {
  const pad = 0.1;
  // Already safely inside a silence gap?
  for (const g of gaps) {
    if (edgeSec >= g.startSec && edgeSec <= g.endSec) {
      return { snappedSec: edgeSec, snapped: false };
    }
  }

  // Helper to pick ideal padded timestamp inside a gap
  const pickPointInGap = (g: SilenceGap) => {
    if (edgeType === 'start') {
      return Math.max(g.startSec, Math.min(g.endSec, g.endSec - pad));
    }
    return Math.min(g.endSec, Math.max(g.startSec, g.startSec + pad));
  };

  // Pass 1: Bidirectional within ±0.75s
  let bestSec: number | null = null;
  let bestDist = 0.76;
  for (const g of gaps) {
    const pt = pickPointInGap(g);
    const dist = Math.abs(pt - edgeSec);
    if (dist <= 0.75 && dist < bestDist) {
      bestDist = dist;
      bestSec = pt;
    }
  }

  // Pass 2: Outward-only extension within ±2.0s (start goes earlier, end goes later)
  if (bestSec === null) {
    let bestOutDist = 2.01;
    for (const g of gaps) {
      const pt = pickPointInGap(g);
      const isOutward = edgeType === 'start' ? pt < edgeSec : pt > edgeSec;
      const dist = Math.abs(pt - edgeSec);
      if (isOutward && dist <= 2.0 && dist < bestOutDist) {
        bestOutDist = dist;
        bestSec = pt;
      }
    }
  }

  if (bestSec !== null) {
    return {
      snappedSec: Number(Math.max(0, Math.min(sourceDurationSec, bestSec)).toFixed(2)),
      snapped: true,
    };
  }

  return { snappedSec: edgeSec, snapped: false };
}

// ============================================================================
// BROWSER MEDIA UTILITIES: Explicit disposal & real file snapping runner
// ============================================================================

export function releaseMediaResources(
  video?: HTMLVideoElement | null,
  canvas?: HTMLCanvasElement | null
): void {
  if (video) {
    try {
      video.pause();
      video.removeAttribute('src');
      video.load();
      if (video.parentNode) {
        video.parentNode.removeChild(video);
      }
    } catch {
      // ignore teardown errors
    }
  }
  if (canvas) {
    try {
      canvas.width = 0;
      canvas.height = 0;
    } catch {
      // ignore teardown errors
    }
  }
}

async function seekVideoFast(video: HTMLVideoElement, targetSec: number): Promise<void> {
  return new Promise((resolve) => {
    const clamped = Math.max(0, Math.min(targetSec, Math.max(0, (video.duration || targetSec) - 0.05)));
    if (Math.abs(video.currentTime - clamped) < 0.03 && video.readyState >= 2) {
      resolve();
      return;
    }
    const timer = window.setTimeout(() => {
      video.removeEventListener('seeked', done);
      resolve();
    }, 1200);
    const done = () => {
      window.clearTimeout(timer);
      resolve();
    };
    video.addEventListener('seeked', done, { once: true });
    video.currentTime = clamped;
  });
}

/**
 * Runs Stage 6 (Visual Shot-Boundary Snapping) -> restoreTargetBand ->
 * Stage 7 (Speech-Safe Audio Snapping) -> restoreTargetBand on a real local file.
 * Strictly respects the 15s visual deadline, 600 MB audio decode cap, and explicit media cleanup.
 */
export async function refineCandidateEdgesFromFile(params: {
  sourceFile: File;
  candidates: ClipCandidate[];
  sourceDurationSec: number;
  effectiveTargetSec: number;
  enableSpeechSnap: boolean;
  onProgress?: (label: string) => void;
}): Promise<EdgeSnapSummary> {
  const {
    sourceFile,
    candidates,
    sourceDurationSec,
    effectiveTargetSec,
    enableSpeechSnap,
    onProgress,
  } = params;

  const selected = candidates.filter((c) => c.status === 'selected');
  if (selected.length === 0) {
    return {
      candidates,
      visualSnapsApplied: 0,
      audioSnapsApplied: 0,
      revertedByGuardrail: 0,
      excitementPeaks: [],
    };
  }

  let currentSelected = selected.map((c) => ({ ...c }));
  let visualSnapsApplied = 0;
  let audioSnapsApplied = 0;
  let revertedByGuardrail = 0;
  let audioSkippedReason: string | undefined;
  let excitementPeaks: AudioExcitementPeak[] = [];

  // Stage 6: Visual Shot-Boundary Snapping (64x36 grayscale @ 5–10fps within ±1.5s, 15s hard deadline)
  onProgress?.('Scanning ±1.5s cut edges for visual shot boundaries (64×36 luma)...');
  const sourceUrl = URL.createObjectURL(sourceFile);
  const video = document.createElement('video');
  const canvas = document.createElement('canvas');
  canvas.width = SHOT_FRAME_WIDTH;
  canvas.height = SHOT_FRAME_HEIGHT;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  try {
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.src = sourceUrl;

    await new Promise<void>((resolve, reject) => {
      const onLoaded = () => resolve();
      const onErr = () => reject(new Error('Could not decode video for shot-boundary scan.'));
      video.addEventListener('loadeddata', onLoaded, { once: true });
      video.addEventListener('error', onErr, { once: true });
    });

    const deadlineMs = performance.now() + 15_000;
    const beforeVisual = currentSelected.map((c) => ({ ...c }));

    if (ctx) {
      for (let i = 0; i < currentSelected.length; i++) {
        if (performance.now() > deadlineMs) break;
        const cand = currentSelected[i];

        const sampleWindow = async (centerSec: number): Promise<ShotBoundaryAnalysis> => {
          const samples: GrayFrameSample[] = [];
          const winStart = Math.max(0, centerSec - 1.5);
          const winEnd = Math.min(sourceDurationSec, centerSec + 1.5);
          const stepSec = 0.2; // 5 fps sweep balances precision & fast seek budget
          for (let t = winStart; t <= winEnd; t += stepSec) {
            if (performance.now() > deadlineMs) break;
            await seekVideoFast(video, t);
            ctx.drawImage(video, 0, 0, SHOT_FRAME_WIDTH, SHOT_FRAME_HEIGHT);
            const imgData = ctx.getImageData(0, 0, SHOT_FRAME_WIDTH, SHOT_FRAME_HEIGHT);
            const { luma, histogram } = computeLumaAndHistogram(imgData.data);
            samples.push({ timeSec: Number(t.toFixed(2)), luma, histogram });
          }
          return detectShotBoundaries(samples);
        };

        const startAnalysis = await sampleWindow(cand.start_sec);
        const startSnap = snapEdgeToShotBoundary(cand.start_sec, startAnalysis);

        const endAnalysis = await sampleWindow(cand.end_sec);
        const endSnap = snapEdgeToShotBoundary(cand.end_sec, endAnalysis);

        let nextStart = cand.start_sec;
        let nextEnd = cand.end_sec;

        if (startSnap.snapped && cand.end_sec - startSnap.snappedSec >= MIN_FIT_CUT_SEC) {
          nextStart = startSnap.snappedSec;
          visualSnapsApplied++;
        }
        if (endSnap.snapped && endSnap.snappedSec - nextStart >= MIN_FIT_CUT_SEC) {
          nextEnd = endSnap.snappedSec;
          visualSnapsApplied++;
        }

        currentSelected[i] = {
          ...cand,
          start_sec: Number(nextStart.toFixed(2)),
          end_sec: Number(nextEnd.toFixed(2)),
          duration_sec: Number(Math.max(MIN_FIT_CUT_SEC, nextEnd - nextStart).toFixed(2)),
        };
      }
    }

    if (effectiveTargetSec > 0) {
      const guarded = restoreTargetBand(beforeVisual, currentSelected, effectiveTargetSec);
      currentSelected = guarded.items;
      revertedByGuardrail += guarded.revertedIds.length;
    }
  } finally {
    releaseMediaResources(video, canvas);
    URL.revokeObjectURL(sourceUrl);
  }

  // Stage 7: Speech-Safe Audio Snapping (runs AFTER visual snap so speech wins conflicts)
  if (enableSpeechSnap) {
    if (sourceFile.size > MAX_AUDIO_DECODE_BYTES) {
      audioSkippedReason = `Skipped full-file audio decode (${Math.round(sourceFile.size / (1024 * 1024))} MB > 600 MB RAM safety cap).`;
    } else {
      onProgress?.('Analyzing mono audio silence gaps & excitement peaks...');
      const AudioContextCtor =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
      if (AudioContextCtor) {
        const audioCtx = new AudioContextCtor();
        try {
          const buf = await sourceFile.arrayBuffer();
          const decoded = await audioCtx.decodeAudioData(buf);
          // Mix down to mono Float32Array
          const len = decoded.length;
          const mono = new Float32Array(len);
          const chCount = decoded.numberOfChannels;
          for (let ch = 0; ch < chCount; ch++) {
            const data = decoded.getChannelData(ch);
            for (let i = 0; i < len; i++) {
              mono[i] += data[i] / chCount;
            }
          }
          const analysis = analyzeMonoAudioSamples(mono, decoded.sampleRate);
          excitementPeaks = analysis.excitementPeaks;

          if (!analysis.enabled) {
            audioSkippedReason = analysis.reason;
          } else {
            const beforeAudio = currentSelected.map((c) => ({ ...c }));
            currentSelected = currentSelected.map((cand) => {
              const sSnap = snapEdgeToSpeechSilence(
                cand.start_sec,
                'start',
                analysis.silenceGaps,
                sourceDurationSec
              );
              const eSnap = snapEdgeToSpeechSilence(
                cand.end_sec,
                'end',
                analysis.silenceGaps,
                sourceDurationSec
              );
              let nextStart = cand.start_sec;
              let nextEnd = cand.end_sec;
              if (sSnap.snapped && cand.end_sec - sSnap.snappedSec >= MIN_FIT_CUT_SEC) {
                nextStart = sSnap.snappedSec;
                audioSnapsApplied++;
              }
              if (eSnap.snapped && eSnap.snappedSec - nextStart >= MIN_FIT_CUT_SEC) {
                nextEnd = eSnap.snappedSec;
                audioSnapsApplied++;
              }
              return {
                ...cand,
                start_sec: Number(nextStart.toFixed(2)),
                end_sec: Number(nextEnd.toFixed(2)),
                duration_sec: Number(Math.max(MIN_FIT_CUT_SEC, nextEnd - nextStart).toFixed(2)),
              };
            });

            if (effectiveTargetSec > 0) {
              const guarded = restoreTargetBand(beforeAudio, currentSelected, effectiveTargetSec);
              currentSelected = guarded.items;
              revertedByGuardrail += guarded.revertedIds.length;
            }
          }
        } catch {
          audioSkippedReason = 'Browser could not decode audio track for speech-safe snapping.';
        } finally {
          await audioCtx.close().catch(() => undefined);
        }
      }
    }
  }

  // Merge refined selected candidates back into the full candidate list
  const refinedMap = new Map(currentSelected.map((c) => [c.id, c]));
  const merged = candidates.map((c) => refinedMap.get(c.id) ?? c);

  return {
    candidates: merged,
    visualSnapsApplied,
    audioSnapsApplied,
    revertedByGuardrail,
    audioSkippedReason,
    excitementPeaks,
  };
}
