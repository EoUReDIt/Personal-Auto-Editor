import type {
  ClipCandidate,
  ClipContent,
  LoudnessBucket,
  PresetConfig,
  TranscriptSegment,
} from '../types/cutbench';
import { getFeatureLimits } from '../config/featureLimits';
import { getOrDecodeFileAudio, mixAudioBufferToMono } from './audioCache';
import { analyzeMonoAudioSamples, type AudioExcitementPeak } from './edgeSnapping';
import { resolveCandidateOverlaps } from './highlightPolicy';
import { estimateClipBytes } from './mediaProcessor';

export interface RealAudioScanResult {
  usedRealAudio: boolean;
  loudnessProfile: LoudnessBucket[];
  excitementPeaks: AudioExcitementPeak[];
  candidates: ClipCandidate[];
  clipContent: ClipContent[];
  transcriptSegments: TranscriptSegment[];
  note?: string;
}

const PEAK_FAMILIES = [
  'High-Energy Peak',
  'Clutch Action Spike',
  'Crowd / Reaction Burst',
  'Key Momentum Shift',
  'Highlight Payoff',
  'Fast-Paced Sequence',
] as const;

/**
 * Pure, Node-testable builder that turns real per-second audio RMS & excitement peaks
 * into non-overlapping highlight candidates respecting preset cutting rules.
 */
export function buildCandidatesFromAudioEnergy(params: {
  jobId: string;
  sourceDurationSec: number;
  sourceSizeBytes: number;
  secRmsDb: number[];
  excitementPeaks: AudioExcitementPeak[];
  preset: PresetConfig;
  isTestMode: boolean;
}): {
  loudnessProfile: LoudnessBucket[];
  candidates: ClipCandidate[];
  clipContent: ClipContent[];
  transcriptSegments: TranscriptSegment[];
} {
  const {
    jobId,
    sourceDurationSec,
    sourceSizeBytes,
    secRmsDb,
    excitementPeaks,
    preset,
    isTestMode,
  } = params;

  const safeDuration = Math.max(4, sourceDurationSec);
  const limits = getFeatureLimits(isTestMode);
  const rules = preset.cutting_rules;

  // 1. Build 24–48 real loudness display buckets across the actual duration
  const bucketCount = Math.max(8, Math.min(48, Math.round(safeDuration / 2) || 12));
  const secPerBucket = safeDuration / bucketCount;
  const globalMeanDb =
    secRmsDb.length > 0
      ? secRmsDb.reduce((sum, v) => sum + v, 0) / secRmsDb.length
      : -24;

  const loudnessProfile: LoudnessBucket[] = [];
  for (let b = 0; b < bucketCount; b++) {
    const sStart = Math.floor(b * secPerBucket);
    const sEnd = Math.min(secRmsDb.length, Math.max(sStart + 1, Math.ceil((b + 1) * secPerBucket)));
    let maxDb = -48;
    for (let s = sStart; s < sEnd; s++) {
      if (secRmsDb[s] > maxDb) maxDb = secRmsDb[s];
    }
    const rmsDb = Number(Math.max(-48, Math.min(-1, maxDb)).toFixed(1));
    loudnessProfile.push({
      minute: b + 1,
      rmsDb,
      isSpike: rmsDb >= globalMeanDb + 4.0 && rmsDb > -28,
    });
  }

  // 2. Pick peak anchor timestamps (favoring real excitement peaks, supplemented by top RMS windows)
  const targetClipLen = Math.min(
    Math.max(4, Math.round(safeDuration * 0.22)),
    Math.max(6, Math.round((rules.clip_min_sec + rules.clip_max_sec) / 2))
  );
  const minClipLen = Math.min(targetClipLen, Math.max(3, Math.min(rules.clip_min_sec, Math.round(safeDuration * 0.14))));
  const minSpacingSec = Math.max(minClipLen + 1, Math.round(targetClipLen * 0.9));
  const maxRawCandidates = Math.min(
    20,
    Math.max(3, Math.floor(safeDuration / Math.max(4, minSpacingSec)))
  );

  // Rank every second by real RMS energy
  const rankedSeconds: Array<{ sec: number; rmsDb: number; relSpike: number }> = [];
  const peakLookup = new Map(excitementPeaks.map((p) => [p.sec, p]));
  for (let s = 0; s < secRmsDb.length; s++) {
    const peak = peakLookup.get(s);
    const db = secRmsDb[s];
    const rel = peak ? peak.relativeSpikeDb : Number((db - globalMeanDb).toFixed(1));
    // Skip dead silence / AFK stretches when afk_silence_removal is enabled
    if (rules.afk_silence_removal && !rules.preserve_dramatic_pauses && db < rules.silence_threshold_db) {
      continue;
    }
    rankedSeconds.push({ sec: s, rmsDb: db, relSpike: rel });
  }
  rankedSeconds.sort((a, b) => b.rmsDb + b.relSpike * 0.6 - (a.rmsDb + a.relSpike * 0.6));

  const chosenAnchors: Array<{ sec: number; rmsDb: number; relSpike: number }> = [];
  for (const item of rankedSeconds) {
    if (chosenAnchors.length >= maxRawCandidates) break;
    const tooClose = chosenAnchors.some((existing) => Math.abs(existing.sec - item.sec) < minSpacingSec);
    if (!tooClose) {
      chosenAnchors.push(item);
    }
  }

  // Fallback for completely silent/very short videos so there is always at least 1 valid highlight
  if (chosenAnchors.length === 0) {
    const fallbackCount = Math.min(4, Math.max(1, Math.floor(safeDuration / Math.max(4, minClipLen))));
    for (let i = 0; i < fallbackCount; i++) {
      const center = Math.round(((i + 0.5) / fallbackCount) * safeDuration);
      chosenAnchors.push({ sec: center, rmsDb: -18, relSpike: 2 });
    }
  }

  // 3. Build ClipCandidates centered slightly before each energy peak (35% lead-in, 65% payoff)
  const rawCandidates: ClipCandidate[] = chosenAnchors.map((anchor, idx) => {
    const leadIn = Math.round(targetClipLen * 0.35);
    const startSec = Number(
      Math.max(0, Math.min(anchor.sec - leadIn, Math.max(0, safeDuration - minClipLen))).toFixed(2)
    );
    const endSec = Number(
      Math.min(safeDuration, Math.max(startSec + minClipLen, startSec + targetClipLen)).toFixed(2)
    );
    const dur = Number(Math.max(1.5, endSec - startSec).toFixed(2));

    const normLoud = Math.max(0.15, Math.min(1, (anchor.rmsDb + 42) / 36));
    const normSpike = Math.max(0.1, Math.min(1, (anchor.relSpike + 2) / 14));
    const hook = Number(Math.min(1, (0.45 + normSpike * 0.55) * preset.scoring_weights.hook_strength).toFixed(2));
    const payoff = Number(Math.min(1, (0.45 + normLoud * 0.55) * preset.scoring_weights.payoff_strength).toFixed(2));
    const reaction = Number(
      Math.min(1, (normLoud * 0.5 + normSpike * 0.5) * preset.scoring_weights.reaction_strength).toFixed(2)
    );
    const score = Number(Math.min(99.5, 42 + normLoud * 32 + normSpike * 25).toFixed(1));
    const family = PEAK_FAMILIES[idx % PEAK_FAMILIES.length];
    const estimatedBytes = estimateClipBytes(sourceSizeBytes, safeDuration, dur);

    return {
      id: `${jobId}_real_${String(idx + 1).padStart(2, '0')}`,
      job_id: jobId,
      start_sec: startSec,
      end_sec: endSec,
      duration_sec: dur,
      score,
      heuristic_score: score,
      hook_strength: hook,
      payoff_strength: payoff,
      reaction_strength: reaction,
      loudness_db: Number(anchor.rmsDb.toFixed(1)),
      face_presence_ratio: 0.65,
      narrative_primary_family: family,
      tags: ['real-audio-peak', anchor.relSpike >= 4.5 ? 'loud-spike' : 'active', preset.name],
      estimated_clip_bytes: estimatedBytes,
      export_strategy:
        estimatedBytes <= limits.maxWasmMemfsOutputBytes
          ? 'workerfs_stream_copy'
          : 'webcodecs_chunked',
      status: 'selected',
    };
  });

  // Resolve any boundary overlaps cleanly, then keep top candidates selected (ranked by score, displayed in chronological order)
  const nonOverlapping = resolveCandidateOverlaps(rawCandidates, safeDuration);
  const byScore = [...nonOverlapping].sort((a, b) => b.score - a.score);
  const activeLimit = Math.min(
    nonOverlapping.length,
    Math.max(5, Math.min(limits.maxCandidatesToAnalyze, preset.ai_settings.max_candidates_for_llm))
  );
  const selectedIdSet = new Set(byScore.slice(0, activeLimit).map((c) => c.id));

  const candidates = nonOverlapping
    .map((c) => ({
      ...c,
      status: (selectedIdSet.has(c.id) ? 'selected' : 'capped_by_test_mode') as ClipCandidate['status'],
    }))
    .sort((a, b) => a.start_sec - b.start_sec);

  const clipContent: ClipContent[] = [];
  // Keep transcriptSegments clean (empty until real dialogue transcription runs — NEVER stuff internal dBFS debug notes into captions!)
  const transcriptSegments: TranscriptSegment[] = [];

  candidates.forEach((cand, idx) => {
    const tpl =
      preset.title_templates[idx % Math.max(1, preset.title_templates.length)] ??
      '{{ tag }} Highlight';
    const title = tpl.replace(/\{\{\s*tag\s*\}\}/g, cand.narrative_primary_family);

    clipContent.push({
      id: `${jobId}_real_title_${idx + 1}`,
      candidate_id: cand.id,
      job_id: jobId,
      content_type: 'title',
      text: title,
      generator: `real-audio-scan:${preset.name}`,
    });
  });

  return { loudnessProfile, candidates, clipContent, transcriptSegments };
}

/**
 * Scans a real loaded local video file's audio track (<= 600 MB via shared WeakMap cache)
 * AND runs fast GPU-decoded visual fingerprinting for ambient-aware Long-Term AFK detection
 * and Repetitive Scene / Loop detection.
 */
export async function scanRealLocalVideoHighlights(params: {
  sourceFile: File;
  jobId: string;
  sourceDurationSec: number;
  preset: PresetConfig;
  isTestMode: boolean;
  afkWeights?: import('../types/cutbench').AfkDetectionWeights;
}): Promise<
  RealAudioScanResult & {
    afkWindows?: import('../types/cutbench').AfkWindow[];
    repetitionGroups?: import('../types/cutbench').SceneRepetitionGroup[];
    totalAfkSeconds?: number;
    repetitiveCandidatesCount?: number;
  }
> {
  const { sourceFile, jobId, sourceDurationSec, preset, isTestMode, afkWeights } = params;
  const decodedRes = await getOrDecodeFileAudio(sourceFile);
  if (!decodedRes.buffer) {
    return {
      usedRealAudio: false,
      loudnessProfile: [],
      excitementPeaks: [],
      candidates: [],
      clipContent: [],
      transcriptSegments: [],
      note: decodedRes.reason,
    };
  }

  const decoded = decodedRes.buffer;
  const mono = mixAudioBufferToMono(decoded);
  const analysis = analyzeMonoAudioSamples(mono, decoded.sampleRate);

  // Build per-second RMS array directly from the real decoded PCM
  const sr = decoded.sampleRate;
  const totalSecs = Math.max(1, Math.floor(mono.length / sr));
  const secRmsDb: number[] = [];
  for (let s = 0; s < totalSecs; s++) {
    const start = s * sr;
    const end = Math.min(mono.length, start + sr);
    let sumSq = 0;
    // Stride by 4 for speed (still ~12,000 samples/sec, < 0.05 dB variance)
    let count = 0;
    for (let i = start; i < end; i += 4) {
      const v = mono[i];
      sumSq += v * v;
      count++;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, count));
    const db = rms > 1e-5 ? Math.max(-60, 20 * Math.log10(rms)) : -60;
    secRmsDb.push(Number(db.toFixed(1)));
  }

  const effectiveDuration = Math.max(sourceDurationSec, decoded.duration);
  const built = buildCandidatesFromAudioEnergy({
    jobId,
    sourceDurationSec: effectiveDuration,
    sourceSizeBytes: sourceFile.size,
    secRmsDb,
    excitementPeaks: analysis.excitementPeaks,
    preset,
    isTestMode,
  });

  // Visual Scene Intelligence Pass: Ambient-aware Long-Term AFK & Repetitive Scene detection
  const { getPresetAfkWeights, scanRealVideoSceneIntelligence } = await import(
    './sceneIntelligence'
  );
  const resolvedAfkWeights = afkWeights ?? getPresetAfkWeights(preset);
  const sceneIntel = await scanRealVideoSceneIntelligence({
    sourceFile,
    candidates: built.candidates,
    sourceDurationSec: effectiveDuration,
    secRmsDb,
    weights: resolvedAfkWeights,
  });

  const enrichedCandidates = built.candidates.map((cand) => {
    const m = sceneIntel.candidateMetrics.get(cand.id);
    if (!m) return cand;
    const extraTags = [...cand.tags];
    if (m.afkScore >= 0.65 && !extraTags.includes('afk-idle')) extraTags.push('afk-idle');
    if (m.isRepetitive && !extraTags.includes('repetitive-scene')) extraTags.push('repetitive-scene');
    return {
      ...cand,
      afk_score: m.afkScore,
      visual_motion_score: m.visualMotionScore,
      repetition_score: m.repetitionScore,
      scene_group_id: m.sceneGroupId,
      tags: extraTags,
    };
  });

  return {
    usedRealAudio: true,
    loudnessProfile: built.loudnessProfile,
    excitementPeaks: analysis.excitementPeaks,
    candidates: enrichedCandidates,
    clipContent: built.clipContent,
    transcriptSegments: built.transcriptSegments,
    afkWindows: sceneIntel.afkWindows,
    repetitionGroups: sceneIntel.repetitionGroups,
    totalAfkSeconds: sceneIntel.totalAfkSeconds,
    repetitiveCandidatesCount: sceneIntel.repetitiveCandidatesCount,
  };
}
