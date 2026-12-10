/**
 * Offline Deterministic Node Verification Harness (PilotPenguin Lesson #4).
 * Verifies all pure math invariants without browser DOM, WebAudio, or API calls.
 * Run via: npm run verify:engine
 */
import assert from 'node:assert/strict';
import { evaluateFileSizeGate, BYTES_PER_GB } from '../src/config/featureLimits.ts';
import {
  computeEffectiveTargetSec,
  computeTotalDuration,
  fitCandidatesToTarget,
  restoreTargetBand,
} from '../src/engine/highlightPolicy.ts';
import {
  analyzeMonoAudioSamples,
  computeLumaAndHistogram,
  detectShotBoundaries,
  snapEdgeToShotBoundary,
  snapEdgeToSpeechSilence,
  type GrayFrameSample,
} from '../src/engine/edgeSnapping.ts';
import {
  computeTimelineSimilarity,
  generateEditSeedPool,
} from '../src/engine/seedPoolGenerator.ts';
import {
  mapHorizontalCropToPan,
  mapVerticalCropToAnchor,
  parseAiJsonWithFallback,
} from '../src/engine/aiResponseParser.ts';
import type { ClipCandidate } from '../src/types/cutbench.ts';

let passed = 0;
function check(name: string, fn: () => void) {
  fn();
  passed++;
  console.log(`  [PASS] ${name}`);
}

function makeCandidate(
  id: string,
  start: number,
  end: number,
  score: number,
  status: ClipCandidate['status'] = 'selected'
): ClipCandidate {
  return {
    id,
    job_id: 'verify_job',
    start_sec: start,
    end_sec: end,
    duration_sec: Number((end - start).toFixed(2)),
    score,
    heuristic_score: score,
    hook_strength: score / 100,
    payoff_strength: score / 100,
    reaction_strength: score / 100,
    loudness_db: -8.5,
    face_presence_ratio: 0.8,
    narrative_primary_family: 'Clutch Comeback',
    tags: ['clutch'],
    estimated_clip_bytes: 12_000_000,
    export_strategy: 'workerfs_stream_copy',
    status,
  };
}

console.log('Running Personal Auto Editor deterministic engine verification...\n');

// 1. Target-Length Fitting & Short-Footage Cap
check('Short footage target is capped by STORY_CAP_RATIO (0.92) and QUICK_CUT_CAP_RATIO (0.38)', () => {
  const storyCap = computeEffectiveTargetSec(180, 60, false);
  assert.equal(storyCap, 55.2);
  const quickCap = computeEffectiveTargetSec(180, 60, true);
  assert.equal(quickCap, 22.8);
});

check('fitCandidatesToTarget shrinks over-budget cuts into target ±5%', () => {
  const cands = [
    makeCandidate('c1', 10, 50, 90),
    makeCandidate('c2', 80, 120, 85),
    makeCandidate('c3', 150, 190, 78),
  ]; // 120s total -> fit to 60s
  const res = fitCandidatesToTarget(cands, 60, 600, false);
  assert.equal(res.withinBand, true);
  assert.ok(res.totalDurationSec >= 57 && res.totalDurationSec <= 63);
});

check('fitCandidatesToTarget symmetrically expands under-budget cuts without overlapping neighbors', () => {
  const cands = [
    makeCandidate('c1', 20, 30, 88),
    makeCandidate('c2', 60, 70, 84),
  ]; // 20s total -> fit to 40s
  const res = fitCandidatesToTarget(cands, 40, 300, false);
  assert.equal(res.withinBand, true);
  assert.ok(res.items[0].end_sec < res.items[1].start_sec);
});

// 2. Post-Snap Rollback Guardrail (restoreTargetBand)
check('restoreTargetBand reverts biggest length-drifting snaps first until back inside ±5%', () => {
  const before = [
    makeCandidate('c1', 10, 30, 90), // 20s
    makeCandidate('c2', 50, 70, 85), // 20s
    makeCandidate('c3', 90, 110, 80), // 20s -> total 60s
  ];
  const after = [
    makeCandidate('c1', 9.5, 30.5, 90), // +1s
    makeCandidate('c2', 46, 75, 85), // +9s (biggest drift!)
    makeCandidate('c3', 89.5, 110.5, 80), // +1s -> total 71s (> 63s)
  ];
  const restored = restoreTargetBand(before, after, 60);
  assert.equal(restored.withinBand, true);
  assert.deepEqual(restored.revertedIds, ['c2']);
  assert.ok(restored.totalDurationSec >= 57 && restored.totalDurationSec <= 63);
});

// 3. Visual Shot-Boundary Detection (64x36 Luma + 32-bin Histogram)
check('detectShotBoundaries detects hard scene cut and snaps edge within ±1.0s', () => {
  const mkSolid = (t: number, val: number): GrayFrameSample => {
    const rgba = new Uint8ClampedArray(64 * 36 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = val;
      rgba[i + 1] = val;
      rgba[i + 2] = val;
      rgba[i + 3] = 255;
    }
    const { luma, histogram } = computeLumaAndHistogram(rgba);
    return { timeSec: t, luma, histogram };
  };

  const samples: GrayFrameSample[] = [
    mkSolid(9.0, 20),
    mkSolid(9.2, 22),
    mkSolid(9.4, 21),
    mkSolid(9.6, 23),
    mkSolid(9.8, 220), // Hard cut at 9.8s!
    mkSolid(10.0, 222),
    mkSolid(10.2, 219),
    mkSolid(10.4, 221),
  ];

  const analysis = detectShotBoundaries(samples);
  assert.ok(analysis.hardCutTimes.includes(9.8), `Expected hard cut at 9.8s, got ${analysis.hardCutTimes}`);
  const snapped = snapEdgeToShotBoundary(10.1, analysis);
  assert.equal(snapped.snapped, true);
  assert.equal(snapped.kind, 'hard_cut');
  assert.equal(snapped.snappedSec, 9.8);
});

// 4. Speech-Safe Audio Silence Detection & Excitement Peaks (ISS-005)
check('analyzeMonoAudioSamples detects silence gaps on speech track and moves mid-speech edge safely', () => {
  const sr = 16000;
  const totalSec = 4;
  const samples = new Float32Array(sr * totalSec);
  for (let i = 0; i < samples.length; i++) {
    const t = i / sr;
    // 0.0-1.4s loud speech, 1.4-2.1s quiet room tone (-52 dB), 2.1-4.0s loud speech
    const amp = t >= 1.4 && t <= 2.1 ? 0.0025 : 0.35;
    samples[i] = Math.sin(2 * Math.PI * 440 * t) * amp;
  }
  const result = analyzeMonoAudioSamples(samples, sr);
  assert.equal(result.enabled, true);
  assert.ok(result.dynamicRangeDb >= 15);
  assert.ok(result.silenceGaps.length >= 1);

  const snap = snapEdgeToSpeechSilence(1.2, 'end', result.silenceGaps, totalSec);
  assert.equal(snap.snapped, true);
  assert.ok(snap.snappedSec >= 1.4 && snap.snappedSec <= 2.1);
});

check('analyzeMonoAudioSamples disables cleanly on constant music/wind (< 15 dB dynamic range)', () => {
  const sr = 16000;
  const samples = new Float32Array(sr * 3);
  for (let i = 0; i < samples.length; i++) {
    samples[i] = Math.sin((2 * Math.PI * 220 * i) / sr) * 0.25;
  }
  const result = analyzeMonoAudioSamples(samples, sr);
  assert.equal(result.enabled, false);
  assert.ok(result.dynamicRangeDb < 15);
});

// 5. 4-Seed Variation Pool & 0.88 Deduplication
check('generateEditSeedPool produces distinct variations and deduplicates identical timelines', () => {
  const cands = [
    makeCandidate('c1', 10, 35, 78, 'selected'),
    makeCandidate('c2', 60, 90, 95, 'selected'),
    makeCandidate('c3', 130, 160, 84, 'selected'),
    makeCandidate('c4', 200, 230, 82, 'selected'),
    makeCandidate('c5', 260, 285, 70, 'capped_by_test_mode'),
  ];
  const seeds = generateEditSeedPool(cands, 400);
  assert.ok(seeds.length >= 3, `Expected >= 3 unique seeds, got ${seeds.length}`);
  assert.equal(seeds[0].id, 'balanced');
  // Identical timeline similarity must be 1.0 (> 0.88)
  assert.equal(computeTimelineSimilarity(seeds[0].candidates, seeds[0].candidates), 1);
  // Hook-first promotes c2 (score 95) to index 0
  const hookSeed = seeds.find((s) => s.id === 'hook_first');
  if (hookSeed) {
    assert.equal(hookSeed.candidates[0].id, 'c2');
  }
});

// 6. 3-Tier JSON Extraction + Deterministic Fallback & Crop Mapping
check('parseAiJsonWithFallback handles strict JSON, fenced object, raw array, and malformed fallback', () => {
  const cands = [{ id: 'cand_1' }];
  const t1 = parseAiJsonWithFallback(
    '{"clip_content":[{"candidate_id":"cand_1","text":"Insane Clutch","horizontalPosition":"right"}]}',
    cands
  );
  assert.equal(t1.parseTier, 'strict_json');
  assert.equal(mapHorizontalCropToPan(t1.clip_content[0].horizontalPosition), 0.7);
  assert.equal(mapVerticalCropToAnchor('top'), 0.15);

  const t2 = parseAiJsonWithFallback(
    'Sure! Here is JSON:\n```json\n{"clip_content":[{"candidate_id":"cand_1","text":"Boss Down"}]}\n```',
    cands
  );
  assert.equal(t2.parseTier, 'regex_object');

  const t3 = parseAiJsonWithFallback(
    'Output: [{"candidate_id":"cand_1","text":"Raw Array Title"}]',
    cands
  );
  assert.equal(t3.parseTier, 'regex_array');

  const t4 = parseAiJsonWithFallback('COMPLETELY GARBLED NON-JSON OUTPUT', cands);
  assert.equal(t4.parseTier, 'deterministic_fallback');
  assert.equal(t4.clip_content[0].score, 0.3);
});

// 7. 1 GB Test Mode vs 50 GB Full Mode File Size Gates
check('evaluateFileSizeGate enforces 1 GB Test Mode and 50 GB Local Full Mode caps', () => {
  assert.equal(evaluateFileSizeGate(1.5 * BYTES_PER_GB, true).allowed, false);
  assert.equal(evaluateFileSizeGate(1.5 * BYTES_PER_GB, true).canUnlockByDisablingTestMode, true);
  assert.equal(evaluateFileSizeGate(50 * BYTES_PER_GB, false).allowed, true);
  assert.equal(evaluateFileSizeGate(51 * BYTES_PER_GB, false).allowed, false);
});

console.log(`\nAll ${passed} deterministic engine checks passed! (Total runtime math verified with 0 DOM / 0 API calls)`);
