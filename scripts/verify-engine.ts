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
  resolveCandidateOverlaps,
  restoreTargetBand,
} from '../src/engine/highlightPolicy.ts';
import {
  buildFfmpegCropPanExpr,
  buildFfmpegVideoFilter,
  computeContainRect,
  computeCoverCropRect,
  resolveEffectiveFramingMode,
} from '../src/engine/frameLayout.ts';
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
  applyAiOrganizationToCandidates,
  mapHorizontalCropToPan,
  mapVerticalCropToAnchor,
  parseAiJsonWithFallback,
  recommendAutoMatch,
} from '../src/engine/aiResponseParser.ts';
import { buildCandidatesFromAudioEnergy } from '../src/engine/realHighlightScanner.ts';
import { DEFAULT_PRESETS } from '../src/config/presets.ts';
import {
  DEFAULT_VIDEO_EXPORT_OPTIONS,
  getExportDimensions,
} from '../src/engine/videoExporter.ts';
import {
  clusterCandidateSignatures,
  extractCandidateSignature,
  mergeAdjacentBurstClips,
  runClusterDirector,
} from '../src/engine/clusterDirector.ts';
import {
  DEFAULT_AFK_WEIGHTS,
  analyzeCandidatesSceneIntelligence,
  computeVisualFrameFingerprint,
  detectLongTermAfkWindows,
} from '../src/engine/sceneIntelligence.ts';
import {
  DEFAULT_CAPTION_WEIGHTS,
  analyzeDialogueMetrics,
  buildWeightedClipCaptions,
  sanitizeCaptionText,
} from '../src/engine/dialogueCaptionEngine.ts';
import {
  DEFAULT_EDITOR_PERSONAS,
  DEFAULT_EDITOR_PERSONA_ID,
  buildDirectorSystemInstruction,
} from '../src/config/editorPersonas.ts';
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

// 8. Full-Frame Non-Cropping Default, Even H.264 Dimensions & AI Auto-Match Recommender
check('Default 9:16 export uses Full-Frame Blur-Fit (no crop) with even H.264 dimensions', () => {
  assert.equal(DEFAULT_VIDEO_EXPORT_OPTIONS.framingTemplateId, 'story_cinematic_blur');
  assert.equal(DEFAULT_VIDEO_EXPORT_OPTIONS.framingMode, 'blur_fit');
  for (const ratio of ['16:9', '9:16', '9:30', '4:5', '1:1'] as const) {
    const std = getExportDimensions(ratio, 'standard');
    const hi = getExportDimensions(ratio, 'high');
    assert.equal(std.width % 2, 0);
    assert.equal(std.height % 2, 0);
    assert.equal(hi.width % 2, 0);
    assert.equal(hi.height % 2, 0);
  }
});

check('recommendAutoMatch recommends preset switch based on video signals or AI response', () => {
  const recFast = recommendAutoMatch({
    sourceDurationSec: 900,
    sourceResolution: '1920x1080 @ 60fps',
    loudnessProfile: Array.from({ length: 10 }, (_, i) => ({ rmsDb: -6, isSpike: i < 5 })),
    candidates: [{ loudness_db: -6, face_presence_ratio: 0.4, reaction_strength: 0.5 }],
    presets: DEFAULT_PRESETS,
  });
  assert.equal(recFast.presetName, 'fps_clutch');
  assert.equal(recFast.framingTemplateId, 'story_cinematic_blur');

  const recAi = recommendAutoMatch({
    sourceDurationSec: 900,
    sourceResolution: '1920x1080 @ 60fps',
    loudnessProfile: [{ rmsDb: -20, isSpike: false }],
    candidates: [],
    presets: DEFAULT_PRESETS,
    aiRecommendedPreset: 'story_rpg',
    aiRecommendedReason: 'Dialogue-heavy RPG cutscene detected.',
  });
  assert.equal(recAi.presetName, 'story_rpg');
  assert.equal(recAi.source, 'ai');
});

// 9. Resizing vs Cropping Pipeline Math (PAR 1:1, Zero Crop on Resize, Landscape Split Safety, FFmpeg Pan)
check('Full-Frame Resize (computeContainRect) keeps 100% of 16:9 intact inside 9:16 and 9:16 intact inside 16:9 with PAR ~ 1.0', () => {
  // 1920x1080 (16:9) -> 1080x1920 (9:16)
  const wToV = computeContainRect(1920, 1080, 0, 0, 1080, 1920);
  assert.equal(wToV.visibleWidthRatio, 1);
  assert.equal(wToV.visibleHeightRatio, 1);
  assert.equal(wToV.dst.w, 1080);
  assert.equal(wToV.dst.h, 608);
  assert.equal(wToV.dst.x, 0);
  assert.equal(wToV.dst.y, 656);
  assert.ok(Math.abs(wToV.pixelAspectRatio - 1) < 0.01);

  // 1080x1920 (9:16) -> 1920x1080 (16:9)
  const vToW = computeContainRect(1080, 1920, 0, 0, 1920, 1080);
  assert.equal(vToW.visibleWidthRatio, 1);
  assert.equal(vToW.visibleHeightRatio, 1);
  assert.equal(vToW.dst.w, 608);
  assert.equal(vToW.dst.h, 1080);
  assert.equal(vToW.dst.y, 0);
  assert.ok(Math.abs(vToW.pixelAspectRatio - 1) < 0.01);
});

check('Optional Cover Crop (computeCoverCropRect) preserves PAR 1:1 and honors horizontal pan [-1, 0, +1]', () => {
  const left = computeCoverCropRect(0, 0, 1920, 1080, 0, 0, 1080, 1920, -1);
  const center = computeCoverCropRect(0, 0, 1920, 1080, 0, 0, 1080, 1920, 0);
  const right = computeCoverCropRect(0, 0, 1920, 1080, 0, 0, 1080, 1920, 1);
  assert.ok(Math.abs(center.pixelAspectRatio - 1) < 0.01);
  assert.equal(left.src.x, 0);
  assert.ok(center.src.x > left.src.x && right.src.x > center.src.x);
  assert.ok(Math.abs(right.src.x + right.src.w - 1920) < 0.5);
});

check('Landscape/Square targets with portrait split templates safely resolve to blur_fit (no accidental crop) and FFmpeg honors pan', () => {
  assert.equal(resolveEffectiveFramingMode('split_cam', 1920, 1080), 'blur_fit');
  assert.equal(resolveEffectiveFramingMode('hud_3tier', 1080, 1080), 'blur_fit');
  assert.equal(resolveEffectiveFramingMode('tutorial_pip', 1920, 1080), 'blur_fit');
  assert.equal(resolveEffectiveFramingMode('split_cam', 1080, 1920), 'split_cam');

  const panRight = buildFfmpegCropPanExpr(1080, 1920, 1);
  assert.ok(panRight.includes('(iw-1080)*1'));
  const panLeft = buildFfmpegCropPanExpr(1080, 1920, -1);
  assert.ok(panLeft.includes('(iw-1080)*0'));

  const vfLandscapeSplit = buildFfmpegVideoFilter({
    width: 1920,
    height: 1080,
    framingMode: 'split_cam',
    framingTemplateId: 'opus_30_70_split',
    facecamCorner: 'top_right',
    horizontalPan: 0.5,
    topRatio: 0.3,
    hudBottomRatio: 0,
  });
  assert.ok(vfLandscapeSplit.includes('force_original_aspect_ratio=decrease'));
});

check('resolveCandidateOverlaps cleanly separates overlapping cuts while enforcing MIN_FIT_CUT_SEC', () => {
  const overlapping = [
    makeCandidate('c1', 10, 35, 90),
    makeCandidate('c2', 30, 55, 85),
    makeCandidate('c3', 54, 80, 80),
  ];
  const clean = resolveCandidateOverlaps(overlapping, 300);
  assert.equal(clean.length, 3);
  assert.ok(clean[0].end_sec < clean[1].start_sec);
  assert.ok(clean[1].end_sec < clean[2].start_sec);
  for (const item of clean) {
    assert.ok(item.end_sec - item.start_sec >= 1.5);
  }
});

// 10. Real Audio Highlight Scanner & AI Final Cut Organization Pipeline
check('buildCandidatesFromAudioEnergy extracts non-overlapping real highlight candidates from RMS spikes and skips AFK silence', () => {
  // 120s clip: quiet AFK at 0-30s (-52 dB), spike at 45s (-5 dB), quiet at 60-85s (-50 dB), spike at 100s (-4 dB)
  const secRmsDb = Array.from({ length: 120 }, (_, sec) => {
    if (sec >= 42 && sec <= 48) return -5;
    if (sec >= 97 && sec <= 103) return -4;
    if (sec < 30 || (sec >= 60 && sec <= 85)) return -52;
    return -26;
  });
  const res = buildCandidatesFromAudioEnergy({
    jobId: 'real_audio_test',
    sourceDurationSec: 120,
    sourceSizeBytes: 80 * 1024 * 1024,
    secRmsDb,
    excitementPeaks: [
      { sec: 45, rmsDb: -5, relativeSpikeDb: 18 },
      { sec: 100, rmsDb: -4, relativeSpikeDb: 19 },
    ],
    preset: DEFAULT_PRESETS[0],
    isTestMode: true,
  });

  assert.ok(res.candidates.length >= 2, `Expected >= 2 real candidates, got ${res.candidates.length}`);
  assert.ok(res.loudnessProfile.some((b) => b.isSpike), 'Expected loudness spikes in real profile');
  // Verify no overlapping candidates
  for (let i = 1; i < res.candidates.length; i++) {
    assert.ok(res.candidates[i].start_sec >= res.candidates[i - 1].end_sec);
  }
  // Verify the loud spikes around 45s and 100s are captured
  assert.ok(res.candidates.some((c) => c.start_sec <= 45 && c.end_sec >= 45));
  assert.ok(res.candidates.some((c) => c.start_sec <= 100 && c.end_sec >= 100));
});

check('applyAiOrganizationToCandidates applies AI orderIndex, selection, recuts, and preserves >= 1 cut', () => {
  const initial = [
    makeCandidate('c1', 10, 30, 70, 'selected'),
    makeCandidate('c2', 50, 75, 82, 'capped_by_test_mode'),
    makeCandidate('c3', 100, 125, 65, 'selected'),
  ];

  const organized = applyAiOrganizationToCandidates(
    initial,
    [
      {
        candidate_id: 'c2',
        text: 'Massive Hook Opener',
        score: 96,
        includeInFinalCut: true,
        orderIndex: 0,
        suggestedStartSec: 52,
        suggestedEndSec: 70,
      },
      {
        candidate_id: 'c1',
        text: 'Midgame Followup',
        score: 88,
        includeInFinalCut: true,
        orderIndex: 1,
        // Out-of-bounds recut should be safely ignored
        suggestedStartSec: -10,
        suggestedEndSec: 999,
      },
      {
        candidate_id: 'c3',
        text: 'Slow Filler',
        score: 40,
        includeInFinalCut: false,
        orderIndex: 2,
      },
    ],
    200
  );

  assert.equal(organized[0].id, 'c2');
  assert.equal(organized[0].status, 'selected');
  assert.equal(organized[0].start_sec, 52);
  assert.equal(organized[0].end_sec, 70);
  assert.equal(organized[0].score, 96);

  assert.equal(organized[1].id, 'c1');
  assert.equal(organized[1].status, 'selected');
  assert.equal(organized[1].start_sec, 10);
  assert.equal(organized[1].end_sec, 30);

  assert.equal(organized[2].id, 'c3');
  assert.equal(organized[2].status, 'capped_by_test_mode');

  // If AI excludes every single candidate, the highest-scoring clip is still kept selected
  const allExcluded = applyAiOrganizationToCandidates(
    initial,
    initial.map((c) => ({ candidate_id: c.id, text: 'Skip', includeInFinalCut: false, score: 55 })),
    200
  );
  assert.equal(allExcluded.filter((c) => c.status === 'selected').length, 1);
});

// 11. Signature-Based Moment Clustering & Automated Final Cut Director
check('mergeAdjacentBurstClips merges close action bursts (gap <= 3.5s) and leaves distant clips separate', () => {
  const bursts = [
    makeCandidate('b1', 10, 18, 86, 'selected'),
    makeCandidate('b2', 20, 27, 92, 'selected'), // 2.0s gap -> should merge!
    makeCandidate('b3', 60, 72, 81, 'selected'), // 33s gap -> keep separate
  ];
  const merged = mergeAdjacentBurstClips(bursts, 180, 3.5, 28);
  assert.equal(merged.mergedCount, 1);
  assert.equal(merged.clips.length, 2);
  assert.equal(merged.clips[0].start_sec, 10);
  assert.equal(merged.clips[0].end_sec, 27);
  assert.equal(merged.clips[1].id, 'b3');
});

check('runClusterDirector clusters 16 candidates, auto-picks best diverse cut, assigns arcs/transitions, and cycles picks', () => {
  const sixteen: ClipCandidate[] = Array.from({ length: 16 }, (_, idx) => {
    const start = idx * 30 + 5;
    const end = start + 14;
    const archetype = idx % 4;
    const cand = makeCandidate(`cand_${idx + 1}`, start, end, 62 + ((idx * 7) % 34), 'selected');
    if (archetype === 0) {
      // Peak Action Climax
      cand.loudness_db = -4.5;
      cand.hook_strength = 0.88;
      cand.payoff_strength = 0.94;
      cand.reaction_strength = 0.85;
    } else if (archetype === 1) {
      // High-Impact Hook
      cand.loudness_db = -9.5;
      cand.hook_strength = 0.96;
      cand.payoff_strength = 0.55;
      cand.reaction_strength = 0.62;
    } else if (archetype === 2) {
      // Vocal Reaction Burst
      cand.loudness_db = -6.0;
      cand.hook_strength = 0.65;
      cand.payoff_strength = 0.52;
      cand.reaction_strength = 0.95;
    } else {
      // Setup / Story
      cand.loudness_db = -19.0;
      cand.hook_strength = 0.48;
      cand.payoff_strength = 0.72;
      cand.reaction_strength = 0.42;
    }
    return cand;
  });

  const sigs = sixteen.map((c) => extractCandidateSignature(c, 520, DEFAULT_PRESETS[0]));
  const clustered = clusterCandidateSignatures(sixteen, sigs);
  assert.ok(clustered.clusters.length >= 2, `Expected >= 2 clusters, got ${clustered.clusters.length}`);

  const pick0 = runClusterDirector({
    candidates: sixteen,
    sourceDurationSec: 520,
    preset: DEFAULT_PRESETS[0],
    sourceName: 'valorant_ranked_match.mp4',
    pickOffset: 0,
  });

  assert.ok(pick0.selectedCandidates.length >= 2 && pick0.selectedCandidates.length < 16);
  assert.ok(pick0.plan.clusters.length >= 2);
  assert.ok(pick0.plan.overallGrade > 50);
  assert.ok(pick0.plan.introTitle.length > 0);
  assert.ok(pick0.plan.outroTitle.length > 0);
  assert.ok(pick0.selectedCandidates.every((c) => Boolean(c.arc_role) && Boolean(c.transition_in)));

  const pick1 = runClusterDirector({
    candidates: sixteen,
    sourceDurationSec: 520,
    preset: DEFAULT_PRESETS[0],
    sourceName: 'valorant_ranked_match.mp4',
    pickOffset: 1,
  });
  assert.ok(pick1.plan.totalPicks >= 2);
  assert.notEqual(pick0.plan.winningSeedId, pick1.plan.winningSeedId);
});

check('parseAiJsonWithFallback parses director seed, transition, introTitle, and outroTitle fields', () => {
  const res = parseAiJsonWithFallback(
    JSON.stringify({
      recommendedPreset: 'fps_clutch',
      recommendedSeed: 'high_energy',
      recommendedTransition: 'flash_cut',
      introTitle: 'INSANE 1V5 ACE',
      outroTitle: 'SUBSCRIBE FOR MORE',
      clip_content: [
        { candidate_id: 'cand_1', text: 'Opening Flick', score: 94, includeInFinalCut: true, orderIndex: 0 },
      ],
    }),
    [{ id: 'cand_1' }]
  );
  assert.equal(res.recommendedSeed, 'high_energy');
  assert.equal(res.recommendedTransition, 'flash_cut');
  assert.equal(res.introTitle, 'INSANE 1V5 ACE');
  assert.equal(res.outroTitle, 'SUBSCRIBE FOR MORE');
});

// 12. Ambient-Aware Long-Term AFK Detection, Repetitive Scene Deduplication & Kinetic Captions
check('detectLongTermAfkWindows catches static AFK stretch even with active ambient audio (-24 dBFS) and tiny jitter', () => {
  const mkPatternFrame = (t: number, base: number, jitter: number) => {
    const rgba = new Uint8ClampedArray(64 * 36 * 4);
    for (let y = 0; y < 36; y++) {
      for (let x = 0; x < 64; x++) {
        const idx = (y * 64 + x) * 4;
        const val = Math.max(0, Math.min(255, base + ((x * 3 + y * 5) % 40) + jitter));
        rgba[idx] = val;
        rgba[idx + 1] = val;
        rgba[idx + 2] = val;
        rgba[idx + 3] = 255;
      }
    }
    return computeVisualFrameFingerprint(rgba, 64, 36, t);
  };

  // 0..35s: character standing AFK in active world (slight ambient sway jitter 0..3)
  // 40..60s: completely different bright combat scene
  const frames = [
    mkPatternFrame(0, 60, 0),
    mkPatternFrame(5, 60, 2),
    mkPatternFrame(10, 60, 1),
    mkPatternFrame(15, 60, 3),
    mkPatternFrame(20, 60, 0),
    mkPatternFrame(25, 60, 2),
    mkPatternFrame(30, 60, 1),
    mkPatternFrame(40, 195, 0),
    mkPatternFrame(45, 35, 0),
  ];
  // Ambient music/wind steady at -24 dBFS during AFK, dynamic spikes at 40..50s
  const secRmsDb = Array.from({ length: 60 }, (_, s) =>
    s < 35 ? -24 + (s % 2) * 0.4 : s % 2 === 0 ? -5 : -20
  );

  const windows = detectLongTermAfkWindows({
    timelineFrames: frames,
    secRmsDb,
    weights: DEFAULT_AFK_WEIGHTS,
  });
  assert.ok(windows.length >= 1, `Expected >= 1 ambient AFK window, got ${windows.length}`);
  assert.ok(windows[0].duration_sec >= 12);
});

check('analyzeCandidatesSceneIntelligence groups visually repetitive scenes and Cluster Director excludes AFK & duplicates', () => {
  const mkSolidFp = (t: number, r: number, g: number, b: number) => {
    const rgba = new Uint8ClampedArray(64 * 36 * 4);
    for (let i = 0; i < rgba.length; i += 4) {
      rgba[i] = r;
      rgba[i + 1] = g;
      rgba[i + 2] = b;
      rgba[i + 3] = 255;
    }
    return computeVisualFrameFingerprint(rgba, 64, 36, t);
  };

  const c1 = makeCandidate('c_unique_1', 10, 24, 90, 'selected');
  const c2 = makeCandidate('c_dup_a', 40, 54, 88, 'selected');
  const c3 = makeCandidate('c_dup_b', 80, 94, 84, 'selected'); // Visually identical hallway to c2!
  const c4 = makeCandidate('c_afk', 120, 140, 82, 'selected');
  c4.afk_score = 0.88;

  const candFrames = new Map([
    [c1.id, [mkSolidFp(12, 30, 30, 30), mkSolidFp(22, 220, 220, 220)]],
    [c2.id, [mkSolidFp(42, 130, 130, 130), mkSolidFp(52, 132, 132, 132)]],
    [c3.id, [mkSolidFp(82, 131, 131, 131), mkSolidFp(92, 133, 133, 133)]],
  ]);

  const intel = analyzeCandidatesSceneIntelligence({
    candidates: [c1, c2, c3, c4],
    candidateFrames: candFrames,
    timelineFrames: [],
    secRmsDb: [],
    weights: DEFAULT_AFK_WEIGHTS,
  });
  assert.equal(intel.repetitionGroups.length, 1);
  assert.equal(intel.repetitionGroups[0].keptCandidateId, 'c_dup_a');

  const annotated = [c1, c2, c3, c4].map((c) => {
    const m = intel.candidateMetrics.get(c.id)!;
    return {
      ...c,
      afk_score: c.afk_score ?? m.afkScore,
      repetition_score: m.repetitionScore,
      scene_group_id: m.sceneGroupId,
      visual_motion_score: m.visualMotionScore,
    };
  });

  const directed = runClusterDirector({
    candidates: annotated,
    sourceName: 'gameplay.mp4',
    sourceDurationSec: 200,
    preset: DEFAULT_PRESETS[0],
  });
  const pickedIds = directed.selectedCandidates.map((c) => c.id);
  assert.ok(!pickedIds.includes('c_afk'), 'High-AFK candidate must be excluded from auto-cut');
  assert.ok(
    !(pickedIds.includes('c_dup_a') && pickedIds.includes('c_dup_b')),
    'Visually repetitive duplicate scene must be deduplicated'
  );
});

check('dialogueCaptionEngine blocks internal debug notes and builds 1-3 word kinetic captions with selective keyword highlight', () => {
  // Hard note-leak sanitizer must reject internal audio-scan notes
  assert.equal(sanitizeCaptionText('High-Energy Peak (-5.2 dBFS audio peak)'), null);
  assert.equal(sanitizeCaptionText('Clutch Action Spike · Peak -4.1 dBFS'), null);
  assert.equal(sanitizeCaptionText('No way we actually won that 1v4!'), 'No way we actually won that 1v4!');

  const cand = makeCandidate('c_talk', 10, 22, 91, 'selected');
  const dirtyTranscript = [
    {
      id: 't_bad',
      job_id: 'j1',
      seq: 1,
      start_sec: 10,
      end_sec: 22,
      text: 'High-Energy Peak (-4.8 dBFS audio peak)',
      confidence: 0.9,
    },
  ];
  // Must produce ZERO captions instead of leaking the debug note!
  const cleanedEmpty = buildWeightedClipCaptions({
    candidate: cand,
    transcriptSegments: dirtyTranscript,
    clipContent: [],
    weights: DEFAULT_CAPTION_WEIGHTS,
  });
  assert.equal(cleanedEmpty.length, 0);

  // Genuine dialogue must chunk into 1-3 word kinetic beats with selective trigger word emphasis
  const realTranscript = [
    {
      id: 't_real',
      job_id: 'j1',
      seq: 1,
      start_sec: 11,
      end_sec: 17,
      text: 'Wait no way we pulled off that 1v4 clutch!',
      confidence: 0.96,
    },
  ];
  const cues = buildWeightedClipCaptions({
    candidate: cand,
    transcriptSegments: realTranscript,
    clipContent: [],
    weights: DEFAULT_CAPTION_WEIGHTS,
  });
  assert.ok(cues.length >= 3, `Expected >= 3 kinetic 1-3 word cues, got ${cues.length}`);
  assert.ok(cues.every((c) => c.words.length >= 1 && c.words.length <= 3));
  assert.ok(cues.some((c) => c.emphasisWordIndex >= 0));

  const dm = analyzeDialogueMetrics(realTranscript[0].text, 6, ['clutch', 'no way']);
  assert.ok(dm.dialogueDensity > 0.3 && dm.dialogueHookScore > 0.5);
});

// 13. Configurable AI Editor Personalities & Pre-Analysis Prompt Composition
check('buildDirectorSystemInstruction defaults to Expert Streaming Platform Video Editor and composes custom prompts safely', () => {
  assert.equal(DEFAULT_EDITOR_PERSONAS[0].id, DEFAULT_EDITOR_PERSONA_ID);
  assert.ok(DEFAULT_EDITOR_PERSONAS[0].name.includes('Streaming Platform'));

  const fallbackInstruction = buildDirectorSystemInstruction({ personaPrompt: 'too short' });
  assert.ok(fallbackInstruction.includes('Expert Streaming Platform Video Editor'));
  assert.ok(fallbackInstruction.includes('TECHNICAL DATA & OUTPUT CONTRACT'));
  assert.ok(fallbackInstruction.includes('directorReport'));

  const customInstruction = buildDirectorSystemInstruction({
    personaName: 'Horror Stream Editor',
    personaPrompt:
      'Focus on eerie tension build-ups followed by sudden scream payoffs, skip quiet inventory management, and report back the scariest jump-scare.',
  });
  assert.ok(customInstruction.includes('ACTIVE EDITOR PERSONA (Horror Stream Editor)'));
  assert.ok(customInstruction.includes('sudden scream payoffs'));
  assert.ok(customInstruction.includes('TECHNICAL DATA & OUTPUT CONTRACT'));
});

check('parseAiJsonWithFallback extracts directorReport and runClusterDirector propagates persona metadata', () => {
  const parsed = parseAiJsonWithFallback(
    JSON.stringify({
      directorReport:
        'Opened with the 1v4 clutch hook from Cluster 0, stripped two repeated lobby takes, and ended on the boss takedown payoff.',
      recommendedPreset: 'fps_clutch',
      clip_content: [
        { candidate_id: 'c1', text: '1v4 Clutch Opener', score: 95, includeInFinalCut: true, orderIndex: 0 },
      ],
    }),
    [{ id: 'c1' }]
  );
  assert.ok(parsed.directorReport?.includes('1v4 clutch hook'));

  const directed = runClusterDirector({
    candidates: [makeCandidate('c1', 10, 24, 92, 'selected')],
    sourceName: 'stream_vod.mp4',
    sourceDurationSec: 120,
    preset: DEFAULT_PRESETS[0],
    personaId: 'streaming_platform_expert',
    personaName: 'Expert Streaming Platform Video Editor',
    directorReport: parsed.directorReport,
  });
  assert.equal(directed.plan.personaId, 'streaming_platform_expert');
  assert.equal(directed.plan.personaName, 'Expert Streaming Platform Video Editor');
  assert.equal(directed.plan.directorReport, parsed.directorReport);
});

console.log(`\nAll ${passed} deterministic engine checks passed! (Total runtime math verified with 0 DOM / 0 API calls)`);



