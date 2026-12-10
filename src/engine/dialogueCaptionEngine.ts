import type {
  CaptionWeights,
  ClipCandidate,
  ClipContent,
  TranscriptSegment,
} from '../types/cutbench';
import { getOrDecodeFileAudio, mixAudioBufferToMono } from './audioCache';

/**
 * Research-Weighted Dialogue Analyzer & Viral Kinetic Caption Engine.
 *
 * Distilled from short-form gaming & retention subtitle best practices:
 * 1. Kinetic 1–3 word beats (~150–170 WPM cadence) instead of full-sentence blocks.
 * 2. Selective keyword highlighting: highlight ONLY high-impact trigger words
 *    (numbers, exclamations, clutch/action/emotion words) in contrasting yellow,
 *    keeping surrounding words crisp white.
 * 3. UI Safe-Zone positioning: keep captions above the bottom 18% & right 10%
 *    dead zones where TikTok / Shorts / Reels UI overlays sit.
 * 4. Zero Note-Leak Sanitizer: hard-blocks internal editor metrics (dBFS, scores,
 *    candidate IDs, audio-scan tags) from EVER leaking into video captions or SRT.
 * 5. Dialogue + Scene Hybrid Coverage: uses genuine transcribed speech first
 *    (via Gemini 3.5 Transcribe), and for silent action peaks uses concise,
 *    scene-specific AI visual callouts timed strictly to the action peak.
 */

export const DEFAULT_CAPTION_WEIGHTS: CaptionWeights = {
  dialogue_transcript_weight: 1.0,
  silent_peak_callout_weight: 0.78,
  kinetic_max_words: 3,
  keyword_emphasis_threshold: 0.7,
  dead_air_suppress_sec: 0.5,
  safe_zone_y_ratio: 0.72,
};

export interface KineticCaptionCue {
  startRel: number;
  endRel: number;
  text: string;
  words: string[];
  emphasisWordIndex: number; // -1 if no word crosses keyword_emphasis_threshold
  source: 'override' | 'dialogue' | 'scene_callout';
}

export interface DialogueClipMetrics {
  dialogueDensity: number; // 0..1
  dialogueHookScore: number; // 0..1
  cleanExcerpt: string;
  wordCount: number;
}

const STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'in', 'on', 'at', 'to', 'for', 'of',
  'with', 'is', 'are', 'was', 'were', 'be', 'been', 'it', 'its', 'this', 'that',
  'i', 'you', 'we', 'they', 'he', 'she', 'my', 'your', 'our', 'so', 'as', 'by',
  'from', 'just', 'like', 'um', 'uh',
]);

const HIGH_IMPACT_TRIGGERS = new Set([
  'no', 'way', 'insane', 'clutch', 'ace', 'dead', 'zero', 'never', 'wait', 'what',
  'impossible', 'broken', 'crazy', 'watch', 'stop', 'run', 'gone', 'win', 'won',
  'lost', 'killed', 'headshot', 'boss', 'twist', 'secret', 'mistake', 'finally',
  'actually', 'literally', 'destroyed', 'saved', 'huge', 'massive', 'perfect',
  'clean', 'one', 'last', 'hp', 'omg', 'whoa', 'boom', 'rip', 'ggs', 'gg',
  'betrayal', 'trap', 'flank', 'sniper', 'wipe', 'squad', 'solo', 'comeback',
]);

// Patterns that indicate internal pipeline metadata / editor notes (NEVER valid viewer captions!)
const INTERNAL_NOTE_PATTERNS: RegExp[] = [
  /\bdbfs\b/i,
  /\baudio\s+peak\b/i,
  /\breal-audio-scan\b/i,
  /\breal-audio-peak\b/i,
  /\bloud-spike\b/i,
  /\bcand_\d+/i,
  /\bjob_[a-z0-9_]+/i,
  /\bpeak\s*-\d+(\.\d+)?\s*db/i,
  /\bheuristic\b/i,
  /\bsignature_grade\b/i,
  /\bcluster\s*#?\d+/i,
  /\bfps_clutch|story_rpg|afk_cleanup|coop_chaos|podcast_tutorial\b/i,
  /^(high-energy peak|clutch action spike|crowd \/ reaction burst|key momentum shift|highlight payoff|fast-paced sequence)\s*(\(|·|$)/i,
];

/**
 * Strips internal metadata/editor notes and returns clean viewer-facing caption text,
 * or null if the text is purely an internal pipeline note.
 */
export function sanitizeCaptionText(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw
    .replace(/\[[^\]]*\]/g, ' ') // strip bracketed debug markers like [00:12] or [music]
    .replace(/\s+/g, ' ')
    .trim();
  if (trimmed.length < 2) return null;

  for (const pat of INTERNAL_NOTE_PATTERNS) {
    if (pat.test(trimmed)) return null;
  }

  // Strip stray leading bullet/separator artifacts
  const cleaned = trimmed.replace(/^[\-·•|:]+\s*/, '').replace(/\s*[\-·•|:]+$/, '').trim();
  return cleaned.length >= 2 ? cleaned : null;
}

/**
 * Scores a single word (0..1) for selective kinetic caption emphasis.
 */
export function scoreWordEmphasis(rawWord: string): number {
  const clean = rawWord.toLowerCase().replace(/[^a-z0-9']/g, '');
  if (!clean) return 0;

  let score = 0.28;
  // Numbers, ratios, game stats (1v4, 1hp, 100%, #1, 0.2s)
  if (/\d/.test(clean)) score = Math.max(score, 0.94);
  if (HIGH_IMPACT_TRIGGERS.has(clean)) score = Math.max(score, 0.9);
  if (STOPWORDS.has(clean)) score = 0.12;
  if (/[!?]$/.test(rawWord)) score = Math.min(1, score + 0.24);
  if (rawWord.length >= 4 && rawWord === rawWord.toUpperCase() && /[A-Z]/.test(rawWord)) {
    score = Math.min(1, score + 0.18);
  }
  return Number(score.toFixed(2));
}

/**
 * Splits a clean spoken or callout phrase into kinetic 1–3 word subtitle beats
 * with selective single-keyword highlight indices.
 */
export function chunkTextIntoKineticCues(params: {
  text: string;
  startRel: number;
  endRel: number;
  weights?: CaptionWeights;
  source: KineticCaptionCue['source'];
}): KineticCaptionCue[] {
  const { text, startRel, endRel, source } = params;
  const weights = params.weights ?? DEFAULT_CAPTION_WEIGHTS;
  const maxWords = Math.max(1, Math.min(4, Math.round(weights.kinetic_max_words || 3)));
  const safeDur = Math.max(0.4, endRel - startRel);

  const tokens = text.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return [];

  // Group into natural 1..maxWords chunks, breaking cleanly at sentence punctuation
  const chunks: string[][] = [];
  let current: string[] = [];

  for (const tok of tokens) {
    current.push(tok);
    const endsSentence = /[.!?;,]$/.test(tok);
    if (current.length >= maxWords || (endsSentence && current.length >= 1)) {
      chunks.push(current);
      current = [];
    }
  }
  if (current.length > 0) chunks.push(current);

  // Allocate time proportionally to spoken character/word weight so fast words feel snappy
  const chunkWeights = chunks.map((words) =>
    Math.max(1, words.reduce((sum, w) => sum + Math.max(2, w.length), 0))
  );
  const totalWeight = chunkWeights.reduce((a, b) => a + b, 0);

  const cues: KineticCaptionCue[] = [];
  let cursor = startRel;

  for (let i = 0; i < chunks.length; i++) {
    const words = chunks[i];
    const frac = chunkWeights[i] / Math.max(1, totalWeight);
    const segDur = Math.max(0.28, safeDur * frac);
    const cueStart = Number(cursor.toFixed(2));
    const cueEnd = Number(Math.min(endRel, i === chunks.length - 1 ? endRel : cursor + segDur).toFixed(2));
    cursor = cueEnd;

    // Select at most ONE highest-impact trigger word per kinetic beat
    let bestIdx = -1;
    let bestScore = weights.keyword_emphasis_threshold;
    for (let wIdx = 0; wIdx < words.length; wIdx++) {
      const s = scoreWordEmphasis(words[wIdx]);
      if (s >= bestScore) {
        bestScore = s;
        bestIdx = wIdx;
      }
    }

    cues.push({
      startRel: cueStart,
      endRel: Math.max(cueStart + 0.25, cueEnd),
      text: words.join(' '),
      words,
      emphasisWordIndex: bestIdx,
      source,
    });
  }

  return cues;
}

/**
 * Analyzes spoken dialogue text for a clip so the Cluster Director can incorporate
 * dialogue pacing & hook strength alongside visual motion, audio spikes, AFK & repetition.
 */
export function analyzeDialogueMetrics(
  rawText: string,
  durationSec: number,
  presetHighValueKeywords: string[] = []
): DialogueClipMetrics {
  const clean = sanitizeCaptionText(rawText) ?? '';
  if (!clean) {
    return { dialogueDensity: 0, dialogueHookScore: 0, cleanExcerpt: '', wordCount: 0 };
  }

  const words = clean.split(/\s+/).filter(Boolean);
  const wordCount = words.length;
  const wpm = (wordCount / Math.max(1, durationSec)) * 60;
  // Optimal short-form spoken cadence is 120–185 WPM
  const dialogueDensity = Math.max(0, Math.min(1, wpm / 165));

  const lower = clean.toLowerCase();
  let triggerHits = 0;
  for (const w of words) {
    if (scoreWordEmphasis(w) >= 0.82) triggerHits++;
  }
  for (const kw of presetHighValueKeywords) {
    if (kw && lower.includes(kw.toLowerCase())) triggerHits += 1.5;
  }
  const hasCuriosityOrExclaim = /[?!]/.test(clean) ? 0.18 : 0;
  const dialogueHookScore = Math.max(
    0,
    Math.min(1, 0.22 + (triggerHits / Math.max(3, wordCount * 0.45)) * 0.6 + hasCuriosityOrExclaim)
  );

  return {
    dialogueDensity: Number(dialogueDensity.toFixed(3)),
    dialogueHookScore: Number(dialogueHookScore.toFixed(3)),
    cleanExcerpt: clean.slice(0, 140),
    wordCount,
  };
}

/**
 * Builds clean, research-weighted kinetic captions for a clip.
 * NEVER leaks internal editor notes, dBFS stats, or tags!
 */
export function buildWeightedClipCaptions(params: {
  candidate: ClipCandidate;
  transcriptSegments: TranscriptSegment[];
  clipContent: ClipContent[];
  captionOverride?: string;
  weights?: CaptionWeights;
}): KineticCaptionCue[] {
  const { candidate, transcriptSegments, clipContent, captionOverride } = params;
  const weights = params.weights ?? DEFAULT_CAPTION_WEIGHTS;
  const clipDuration = Math.max(1, candidate.end_sec - candidate.start_sec);

  // 1. Explicit user caption override always wins
  if (captionOverride && captionOverride.trim().length > 0) {
    return chunkTextIntoKineticCues({
      text: captionOverride.trim(),
      startRel: 0.15,
      endRel: Math.max(0.8, clipDuration - 0.15),
      weights,
      source: 'override',
    });
  }

  // 2. Genuine spoken dialogue segments overlapping this clip (sanitized against internal notes!)
  const validDialogueSegs = transcriptSegments
    .filter((seg) => seg.end_sec > candidate.start_sec && seg.start_sec < candidate.end_sec)
    .map((seg) => ({
      startRel: Math.max(0, seg.start_sec - candidate.start_sec),
      endRel: Math.min(clipDuration, seg.end_sec - candidate.start_sec),
      text: sanitizeCaptionText(seg.text),
    }))
    .filter(
      (seg): seg is { startRel: number; endRel: number; text: string } =>
        Boolean(seg.text) && seg.endRel - seg.startRel >= 0.25
    )
    .sort((a, b) => a.startRel - b.startRel);

  if (validDialogueSegs.length > 0 && weights.dialogue_transcript_weight > 0) {
    const cues: KineticCaptionCue[] = [];
    for (const seg of validDialogueSegs) {
      cues.push(
        ...chunkTextIntoKineticCues({
          text: seg.text,
          startRel: seg.startRel,
          endRel: seg.endRel,
          weights,
          source: 'dialogue',
        })
      );
    }
    if (cues.length > 0) return cues;
  }

  // 3. Clean candidate spoken_excerpt (if attached by Dialogue Analyzer directly)
  const cleanExcerpt = sanitizeCaptionText(candidate.spoken_excerpt);
  if (cleanExcerpt && weights.dialogue_transcript_weight > 0) {
    const usableEnd = Math.min(clipDuration - 0.2, Math.max(1.5, cleanExcerpt.split(/\s+/).length * 0.42));
    return chunkTextIntoKineticCues({
      text: cleanExcerpt,
      startRel: 0.2,
      endRel: Math.max(0.8, usableEnd),
      weights,
      source: 'dialogue',
    });
  }

  // 4. Silent gameplay / action peak callout (ONLY if a clean AI scene caption exists — never internal notes!)
  if (weights.silent_peak_callout_weight >= 0.4) {
    const aiSceneCaption = clipContent
      .filter((c) => c.candidate_id === candidate.id && c.content_type === 'caption')
      .map((c) => sanitizeCaptionText(c.text))
      .find((t): t is string => Boolean(t));

    if (aiSceneCaption) {
      // Time the visual callout strictly around the peak payoff window (~35% into the clip, lasting 2.2-3.8s)
      const peakStart = Math.max(0.35, Math.min(clipDuration * 0.28, clipDuration - 2.4));
      const peakEnd = Math.min(clipDuration - 0.25, peakStart + Math.min(3.8, Math.max(2.0, clipDuration * 0.42)));
      return chunkTextIntoKineticCues({
        text: aiSceneCaption,
        startRel: Number(peakStart.toFixed(2)),
        endRel: Number(Math.max(peakStart + 0.9, peakEnd).toFixed(2)),
        weights,
        source: 'scene_callout',
      });
    }
  }

  // 5. No genuine dialogue and no scene-specific AI callout -> return clean empty (ZERO debug note leaks!)
  return [];
}

/**
 * Encodes a mono Float32Array PCM buffer at targetSampleRate into a compact 16-bit WAV Base64 string
 * for server-side Gemini 3.5 Transcribe analysis (zero raw video upload!).
 */
function encodeMonoPcmToWavBase64(pcm: Float32Array, sampleRate: number): string {
  const numSamples = pcm.length;
  const dataBytes = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buffer);

  const writeStr = (offset: number, str: string) => {
    for (let i = 0; i < str.length; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // Linear PCM
  view.setUint16(22, 1, true); // Mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true); // Byte rate
  view.setUint16(32, 2, true); // Block align
  view.setUint16(34, 16, true); // 16-bit
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  let offset = 44;
  for (let i = 0; i < numSamples; i++) {
    const s = Math.max(-1, Math.min(1, pcm[i]));
    view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
    offset += 2;
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

export interface CandidateAudioSlicePayload {
  candidate_id: string;
  start_sec: number;
  end_sec: number;
  duration_sec: number;
  wavBase64: string;
}

/**
 * Slices compact 16 kHz mono WAV audio (~32 KB/sec) ONLY for the top highlight candidates
 * from the browser's cached decoded AudioBuffer so Gemini 3.5 Transcribe can extract real
 * spoken dialogue without ever uploading raw video files.
 */
export async function extractCandidateDialogueWavSlices(params: {
  sourceFile: File;
  candidates: ClipCandidate[];
  maxCandidates?: number;
  maxSecPerCandidate?: number;
}): Promise<CandidateAudioSlicePayload[]> {
  const { sourceFile, candidates, maxCandidates = 6, maxSecPerCandidate = 18 } = params;
  if (typeof window === 'undefined' || candidates.length === 0) return [];

  const decodedRes = await getOrDecodeFileAudio(sourceFile);
  if (!decodedRes.buffer) return [];

  const mono = mixAudioBufferToMono(decodedRes.buffer);
  const srcRate = decodedRes.buffer.sampleRate;
  const targetRate = 16000;
  const step = srcRate / targetRate;
  const slices: CandidateAudioSlicePayload[] = [];

  for (const cand of candidates.slice(0, maxCandidates)) {
    const safeStart = Math.max(0, Math.min(cand.start_sec, decodedRes.buffer.duration - 0.5));
    const clipDur = Math.min(
      maxSecPerCandidate,
      Math.max(0.8, Math.min(cand.end_sec, decodedRes.buffer.duration) - safeStart)
    );
    const outSamples = Math.max(1600, Math.floor(clipDur * targetRate));
    const downsampled = new Float32Array(outSamples);
    const srcStartIdx = Math.floor(safeStart * srcRate);

    let energySum = 0;
    for (let i = 0; i < outSamples; i++) {
      const idx = Math.min(mono.length - 1, srcStartIdx + Math.floor(i * step));
      const v = mono[idx] ?? 0;
      downsampled[i] = v;
      energySum += v * v;
    }

    // Skip dead-silent clips so we don't waste transcription calls on empty noise
    const rms = Math.sqrt(energySum / Math.max(1, outSamples));
    if (rms < 0.004) continue;

    const wavBase64 = encodeMonoPcmToWavBase64(downsampled, targetRate);
    slices.push({
      candidate_id: cand.id,
      start_sec: Number(safeStart.toFixed(2)),
      end_sec: Number((safeStart + clipDur).toFixed(2)),
      duration_sec: Number(clipDur.toFixed(2)),
      wavBase64,
    });
  }

  return slices;
}
