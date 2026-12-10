import {
  BYTES_PER_MB,
  UINT32_MAX_BYTES,
  evaluateFileSizeGate,
  formatBytes,
  getFeatureLimits,
} from '../config/featureLimits';
import type {
  AiProviderMode,
  ClipCandidate,
  ClipContent,
  DryRunJobRecord,
  LoudnessBucket,
  PipelineInvariantCheck,
  PresetConfig,
  StageTraceEvent,
  TranscriptSegment,
  VirtualFileProfile,
} from '../types/cutbench';
import { browserMediaProcessor, estimateClipBytes, type MediaSourceDescriptor } from './mediaProcessor';

const NARRATIVE_FAMILIES = [
  'Clutch Comeback',
  'Frame-Perfect Flick',
  'Squad Chaos',
  'Boss Melt',
  'Unexpected Counter',
  'High-Stakes Escape',
] as const;

const DRY_RUN_TRANSCRIPT_POOL = [
  'Hold on, hold on—one HP, no way I survive this push!',
  'Wait, did you just see that flick through the smoke? Oh my god!',
  "Let's go! Absolute clutch, everyone on site is down!",
  'Seriously, why did we all run into the exact same trap?',
  'Help! Behind you, behind you—nice, that was actually insane!',
  'No way that connected, clip that right now!',
  'Watch the timer, three seconds left, stick the defuse—let’s go!',
  'Wait what?! How did the boss cancel that phase?!',
];

function deterministicHash(seed: string): number {
  let hash = 2166136261;
  for (let i = 0; i < seed.length; i++) {
    hash ^= seed.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return hash >>> 0;
}

function seededUnit(seed: string, index: number): number {
  const h = deterministicHash(`${seed}:${index}`);
  return (h % 10000) / 10000;
}

export interface DryRunInputOptions {
  profile: VirtualFileProfile | MediaSourceDescriptor;
  preset: PresetConfig;
  isTestMode: boolean;
  providerMode: AiProviderMode;
  customBaseUrl?: string;
  customModel?: string;
  hasCustomApiKey?: boolean;
}

export function validateCustomEndpointUrl(rawUrl: string): {
  valid: boolean;
  isLocalhost: boolean;
  normalized: string;
  reason: string;
} {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    return {
      valid: false,
      isLocalhost: false,
      normalized: '',
      reason: 'Custom Base URL is empty.',
    };
  }
  try {
    const parsed = new URL(trimmed);
    const isLocalhost =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '::1';
    if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLocalhost)) {
      return {
        valid: false,
        isLocalhost,
        normalized: trimmed,
        reason: 'Use https:// for remote endpoints or http:// for localhost/127.0.0.1.',
      };
    }
    return {
      valid: true,
      isLocalhost,
      normalized: parsed.toString().replace(/\/$/, ''),
      reason: isLocalhost
        ? 'Valid local OpenAI-compatible server endpoint.'
        : 'Valid HTTPS OpenAI-compatible remote endpoint.',
    };
  } catch {
    return {
      valid: false,
      isLocalhost: false,
      normalized: trimmed,
      reason: 'Malformed URL. Expected e.g. http://localhost:11434/v1 or https://api.groq.com/openai/v1.',
    };
  }
}

export function renderTemplateTitle(template: string, tag: string): string {
  return template.replace(/\{\{\s*tag\s*\}\}/g, tag);
}

/**
 * Executes the full CutBench 10 GB-safe pipeline logic in zero-file, zero-token dry-run mode.
 * Mirrors the exact byte-range streaming math, Test Mode (1 GB) vs Full Mode (10 GB) gating,
 * WORKERFS / MEMFS clip output ceilings, and preset scoring weights.
 */
export function runDryRunPipeline(options: DryRunInputOptions): DryRunJobRecord {
  const {
    profile,
    preset,
    isTestMode,
    providerMode,
    customBaseUrl = '',
    customModel = '',
    hasCustomApiKey = false,
  } = options;

  const limits = getFeatureLimits(isTestMode);
  const gate = evaluateFileSizeGate(profile.sizeBytes, isTestMode);
  const jobId = `dry_${Date.now().toString(36)}_${(deterministicHash(profile.name) % 9999).toString(16)}`;
  const createdAt = new Date().toISOString();

  const descriptor: MediaSourceDescriptor =
    'isVirtual' in profile
      ? profile
      : {
          name: profile.name,
          sizeBytes: profile.sizeBytes,
          durationSec: profile.durationSec,
          width: profile.width,
          height: profile.height,
          fps: profile.fps,
          codec: profile.codec,
          hasWebcamOverlay: profile.hasWebcamOverlay,
          isVirtual: true,
        };

  const plan = browserMediaProcessor.buildStreamPlan(descriptor, isTestMode);
  const invariants: PipelineInvariantCheck[] = [];
  const stageEvents: StageTraceEvent[] = [];

  // Invariant 1: File Size Cap Gate (1 GB Test Mode vs 10 GB Full Mode)
  invariants.push({
    id: 'inv_size_gate',
    stage: 'Preflight Gate',
    label: `${limits.modeLabel} Size Cap (${limits.maxFileSizeLabel})`,
    passed: gate.allowed,
    severity: gate.allowed ? 'pass' : gate.canUnlockByDisablingTestMode ? 'warn' : 'fail',
    measuredValue: formatBytes(descriptor.sizeBytes),
    threshold: `<= ${limits.maxFileSizeLabel}`,
    detail: gate.message,
  });

  if (!gate.allowed) {
    stageEvents.push({
      stage: 'Preflight Size Gate',
      status: 'blocked',
      durationMs: 1,
      peakHeapMb: 12.4,
      bytesReadWindowMb: 0,
      summary: gate.message,
    });

    return {
      id: jobId,
      created_at: createdAt,
      source_name: descriptor.name,
      source_size_bytes: descriptor.sizeBytes,
      source_duration_sec: descriptor.durationSec,
      source_codec: descriptor.codec,
      source_resolution: `${descriptor.width}x${descriptor.height} @ ${descriptor.fps}fps`,
      is_virtual_dry_run: descriptor.isVirtual,
      test_mode_active: isTestMode,
      active_cap_bytes: limits.maxFileSizeBytes,
      preset_name: preset.name,
      provider_mode: providerMode,
      status: gate.canUnlockByDisablingTestMode ? 'blocked_test_mode' : 'blocked_over_cap',
      narrative_status: 'blocked',
      narrative_primary_family: 'None',
      narrative_fallback_reason: gate.canUnlockByDisablingTestMode
        ? 'test_mode_1gb_cap_exceeded'
        : 'full_mode_50gb_cap_exceeded',
      tokens_in: 0,
      tokens_out: 0,
      network_payload_bytes: 0,
      peak_heap_mb: 12.4,
      naive_heap_mb: plan.naiveHeapMb,
      stream_slice_count: 0,
      stream_slice_size_mb: limits.streamSliceBytes / BYTES_PER_MB,
      crosses_uint32_boundary: plan.crossesUint32Boundary,
      invariants,
      stage_events: stageEvents,
      loudness_profile: [],
      transcript_segments: [],
      candidates: [],
      clip_content: [],
    };
  }

  stageEvents.push({
    stage: 'Preflight Size Gate',
    status: 'completed',
    durationMs: 2,
    peakHeapMb: 14.2,
    bytesReadWindowMb: 0.06,
    summary: `Accepted ${formatBytes(descriptor.sizeBytes)} under ${limits.modeLabel} (${limits.maxFileSizeLabel} cap). Zero full-file buffer allocated.`,
  });

  // Invariant 2: 64-Bit Byte Offset Safety (> 4 GB uint32 boundary check)
  invariants.push({
    id: 'inv_64bit_offsets',
    stage: 'BlobSource Stream',
    label: '64-Bit Byte Range Offsets',
    passed: plan.uses64BitSafeOffsets,
    severity: plan.uses64BitSafeOffsets ? 'pass' : 'fail',
    measuredValue: plan.crossesUint32Boundary
      ? `${plan.lastByteOffset.toLocaleString()} B (> 4 GB uint32)`
      : `${plan.lastByteOffset.toLocaleString()} B`,
    threshold: '< 9,007,199,254,740,991 B',
    detail: plan.crossesUint32Boundary
      ? 'Source exceeds 4 GiB 32-bit boundary; verified IEEE-754 safe 64-bit File.slice(start, end) windowing.'
      : 'Offsets fit inside 64-bit safe File.slice(start, end) range without 32-bit overflow.',
  });

  // Invariant 3: Constant Flat Heap Budget (< 128 MB even at 10 GB)
  const heapSafe = plan.estimatedPeakHeapMb <= limits.maxSafePeakHeapMb;
  invariants.push({
    id: 'inv_heap_budget',
    stage: 'Memory Guard',
    label: 'Constant Streaming Peak Heap',
    passed: heapSafe,
    severity: heapSafe ? 'pass' : 'fail',
    measuredValue: `${plan.estimatedPeakHeapMb} MB (vs ${plan.naiveHeapMb.toLocaleString()} MB naive)`,
    threshold: `<= ${limits.maxSafePeakHeapMb} MB`,
    detail: `Reads ${plan.totalSlices.toLocaleString()} sequential ${limits.streamSliceBytes / BYTES_PER_MB} MB slices and discards each buffer immediately after RMS/demux.`,
  });

  stageEvents.push({
    stage: 'Stage 1A: Streaming Audio RMS Scan',
    status: 'completed',
    durationMs: Math.max(12, Math.round(plan.totalSlices * 0.08)),
    peakHeapMb: Number((plan.estimatedPeakHeapMb - 18).toFixed(1)),
    bytesReadWindowMb: limits.streamSliceBytes / BYTES_PER_MB,
    summary: `Simulated ${plan.totalSlices.toLocaleString()} lazy 4 MB BlobSource slices across ${Math.round(descriptor.durationSec / 60)}m timeline. Audio ring buffer fixed at ${plan.audioRingBufferMb} MB.`,
  });

  // Build synthetic loudness profile (32–64 display buckets across full duration)
  const totalMinutes = Math.max(6, Math.min(60, Math.round(descriptor.durationSec / 60)));
  const loudnessProfile: LoudnessBucket[] = [];
  for (let m = 0; m < totalMinutes; m++) {
    const u = seededUnit(`${descriptor.name}:rms`, m);
    const spikeTrigger = u > 0.78;
    const rmsDb = spikeTrigger ? Number((-7.5 + u * 6).toFixed(1)) : Number((-28 + u * 14).toFixed(1));
    loudnessProfile.push({
      minute: m + 1,
      rmsDb,
      isSpike: spikeTrigger,
    });
  }

  // Invariant 4: Frame Sampler & Face Presence Cadence
  invariants.push({
    id: 'inv_frame_sampler',
    stage: 'Stage 1B: Vision',
    label: 'Bounded Frame & Face Sampling',
    passed: true,
    severity: 'pass',
    measuredValue: `${plan.sampledFrameCount.toLocaleString()} frames (every ${plan.frameSampleIntervalSec}s)`,
    threshold: 'Single 640x360 reusable canvas',
    detail: descriptor.hasWebcamOverlay
      ? 'MediaPipe WebGL face reaction pass reuses one offscreen canvas; no frame queue retention.'
      : 'No webcam overlay declared; vision pass skips face detector and relies on loudness + speech signals.',
  });

  stageEvents.push({
    stage: 'Stage 1B: Face & Reaction Sampling',
    status: 'completed',
    durationMs: Math.max(15, Math.round(plan.sampledFrameCount * 0.03)),
    peakHeapMb: plan.estimatedPeakHeapMb,
    bytesReadWindowMb: 2.1,
    summary: `Sampled ${plan.sampledFrameCount.toLocaleString()} keyframes at ${plan.frameSampleIntervalSec}s cadence using single reusable canvas.`,
  });

  // Generate raw heuristic candidates scaled by duration (up to 28 raw candidates for a 3.5h 10 GB VOD)
  const rawCandidateTarget = Math.min(
    28,
    Math.max(6, Math.round(descriptor.durationSec / 420) + 5)
  );
  const presetCap = Math.min(preset.ai_settings.max_candidates_for_llm, limits.maxCandidatesToAnalyze);
  const activeCandidateLimit = Math.min(rawCandidateTarget, limits.maxCandidatesToAnalyze, Math.max(5, presetCap));

  const candidates: ClipCandidate[] = [];
  const transcriptSegments: TranscriptSegment[] = [];
  const clipContent: ClipContent[] = [];

  const allRaw: ClipCandidate[] = [];
  let maxSingleClipBytes = 0;

  const rules = preset.cutting_rules ?? {
    pacing_profile: 'balanced',
    afk_silence_removal: true,
    silence_threshold_db: -38,
    min_afk_gap_sec: 8,
    preserve_dramatic_pauses: false,
    clip_min_sec: 20,
    clip_max_sec: 55,
    recommended_framing_template: 'opus_30_70_split',
  };

  for (let i = 0; i < rawCandidateTarget; i++) {
    const ratio = (i + 0.5) / rawCandidateTarget;
    const startSec = Math.max(2, Math.floor(descriptor.durationSec * ratio));
    const minLen = Math.max(8, rules.clip_min_sec);
    const maxLen = Math.max(minLen + 4, rules.clip_max_sec);
    const clipLen = minLen + Math.floor(seededUnit(descriptor.name, i + 101) * (maxLen - minLen));
    const endSec = Math.min(descriptor.durationSec, startSec + clipLen);
    const actualLen = Math.max(8, endSec - startSec);

    const loudnessScore = 0.55 + seededUnit(descriptor.name, i + 201) * 0.45;
    const speechScore = 0.45 + seededUnit(descriptor.name, i + 301) * 0.55;
    const faceScore = descriptor.hasWebcamOverlay
      ? 0.4 + seededUnit(descriptor.name, i + 401) * 0.6
      : 0.25;

    // Penalize low-activity / AFK segments when aggressive AFK silence removal is active (unless Story RPG protects pauses)
    const simulatedPeakDb = Number((-12 + loudnessScore * 10.5).toFixed(1));
    const isLikelyAfkStretch =
      rules.afk_silence_removal &&
      !rules.preserve_dramatic_pauses &&
      simulatedPeakDb < rules.silence_threshold_db + 26 &&
      speechScore < 0.55;
    const afkPenalty = isLikelyAfkStretch ? 0.72 : 1.0;

    const hook = Number(
      Math.min(1, (0.55 + seededUnit(descriptor.name, i + 501) * 0.45) * preset.scoring_weights.hook_strength * afkPenalty).toFixed(2)
    );
    const payoff = Number(
      Math.min(1, (0.5 + seededUnit(descriptor.name, i + 601) * 0.5) * preset.scoring_weights.payoff_strength).toFixed(2)
    );
    const reaction = Number(
      Math.min(1, (faceScore * 0.5 + loudnessScore * 0.5) * preset.scoring_weights.reaction_strength).toFixed(2)
    );

    const weightedSignal =
      (loudnessScore * preset.signal_weights.loudness_spike +
        speechScore * preset.signal_weights.speech_density +
        faceScore * preset.signal_weights.face_reaction) /
      Math.max(
        0.1,
        preset.signal_weights.loudness_spike +
          preset.signal_weights.speech_density +
          preset.signal_weights.face_reaction
      );

    const heuristicScore = Number((weightedSignal * 100).toFixed(1));
    const combinedScore = Number(
      (((hook + payoff + reaction) / 3) * 55 + weightedSignal * 45).toFixed(1)
    );

    const family = NARRATIVE_FAMILIES[i % NARRATIVE_FAMILIES.length];
    const estimatedBytes = estimateClipBytes(descriptor.sizeBytes, descriptor.durationSec, actualLen);
    if (estimatedBytes > maxSingleClipBytes) {
      maxSingleClipBytes = estimatedBytes;
    }

    const exportStrategy: ClipCandidate['export_strategy'] =
      estimatedBytes <= limits.maxWasmMemfsOutputBytes
        ? 'workerfs_stream_copy'
        : 'webcodecs_chunked';

    const highKw = preset.keyword_lists.high_value[i % Math.max(1, preset.keyword_lists.high_value.length)] ?? 'clutch';
    const medKw = preset.keyword_lists.medium_value[i % Math.max(1, preset.keyword_lists.medium_value.length)] ?? 'nice';

    allRaw.push({
      id: `${jobId}_cand_${String(i + 1).padStart(2, '0')}`,
      job_id: jobId,
      start_sec: startSec,
      end_sec: endSec,
      duration_sec: actualLen,
      score: Math.min(99.5, combinedScore),
      heuristic_score: Math.min(99.0, heuristicScore),
      hook_strength: hook,
      payoff_strength: payoff,
      reaction_strength: reaction,
      loudness_db: Number((-12 + loudnessScore * 10.5).toFixed(1)),
      face_presence_ratio: Number(faceScore.toFixed(2)),
      narrative_primary_family: family,
      tags: [family.split(' ')[0].toLowerCase(), highKw, medKw],
      estimated_clip_bytes: estimatedBytes,
      export_strategy: exportStrategy,
      status: 'selected',
    });
  }

  // Sort by combined score descending, then apply Test Mode (5) vs Full Mode (25) cap
  allRaw.sort((a, b) => b.score - a.score);
  allRaw.forEach((cand, idx) => {
    const withinCap = idx < activeCandidateLimit;
    const finalCand: ClipCandidate = {
      ...cand,
      status: withinCap ? 'selected' : 'capped_by_test_mode',
    };
    candidates.push(finalCand);

    if (withinCap) {
      const text = DRY_RUN_TRANSCRIPT_POOL[idx % DRY_RUN_TRANSCRIPT_POOL.length];
      transcriptSegments.push({
        id: `${jobId}_seg_${idx + 1}`,
        job_id: jobId,
        seq: idx + 1,
        start_sec: finalCand.start_sec + 2,
        end_sec: Math.min(finalCand.end_sec, finalCand.start_sec + 14),
        text,
        confidence: Number((0.88 + seededUnit(descriptor.name, idx + 701) * 0.11).toFixed(2)),
      });

      const template =
        preset.title_templates[idx % Math.max(1, preset.title_templates.length)] ??
        'This {{ tag }} Moment is Actually Insane';
      const titleText = renderTemplateTitle(template, finalCand.narrative_primary_family);
      const generatorLabel =
        providerMode === 'custom_provider'
          ? `dry-run:custom(${customModel || 'unconfigured'})`
          : providerMode === 'server_gemini'
          ? 'dry-run:gemini-4-hydrogen'
          : `dry-run:template(${preset.name})`;

      clipContent.push({
        id: `${jobId}_title_${idx + 1}`,
        candidate_id: finalCand.id,
        job_id: jobId,
        content_type: 'title',
        text: titleText,
        generator: generatorLabel,
      });

      clipContent.push({
        id: `${jobId}_cap_${idx + 1}`,
        candidate_id: finalCand.id,
        job_id: jobId,
        content_type: 'caption',
        text: `${finalCand.narrative_primary_family} (${finalCand.duration_sec}s) · Peak ${finalCand.loudness_db} dBFS · ${finalCand.tags.join(' / ')}`,
        generator: generatorLabel,
      });
    }
  });

  // Sort transcript chronologically for natural reading
  transcriptSegments.sort((a, b) => a.start_sec - b.start_sec);

  // Invariant 5: WORKERFS Input + MEMFS Output Clip Ceiling Check
  const clipMemfsSafe = maxSingleClipBytes <= limits.maxWasmMemfsOutputBytes;
  invariants.push({
    id: 'inv_workerfs_export',
    stage: 'Export Safety',
    label: 'WORKERFS Input & Output Clip Ceiling',
    passed: true,
    severity: clipMemfsSafe ? 'pass' : 'warn',
    measuredValue: `Max clip ${formatBytes(maxSingleClipBytes)}`,
    threshold: `<= ${formatBytes(limits.maxWasmMemfsOutputBytes)} WASM MEMFS`,
    detail: clipMemfsSafe
      ? 'Up to 50 GB local source stays lazily mounted via WORKERFS; every trimmed clip fits cleanly under the 512 MB WASM MEMFS output cap.'
      : 'High-bitrate clip exceeds 512 MB WASM MEMFS ceiling; pipeline automatically routes export to WebCodecs chunked muxer or Localhost AMD h264_amf.',
  });

  // Invariant 6: Stage-2 Compact Payload Budget (never sends source video)
  const simulatedKeyframeBytes =
    limits.allowMultimodalKeyframes && preset.ai_settings.use_vision_keyframes
      ? activeCandidateLimit * 2 * 48 * 1024 // 2x 512px JPEGs @ 48 KB per candidate
      : 0;
  const simulatedJsonBytes = activeCandidateLimit * 1400;
  const estimatedStage2PayloadBytes = simulatedKeyframeBytes + simulatedJsonBytes;
  const payloadSafe = estimatedStage2PayloadBytes <= limits.maxStage2PayloadBytes;

  invariants.push({
    id: 'inv_stage2_payload',
    stage: 'Stage 2 Payload',
    label: 'Zero-Upload Compact Payload Budget',
    passed: payloadSafe,
    severity: payloadSafe ? 'pass' : 'fail',
    measuredValue: `0 B sent (est. live ${formatBytes(estimatedStage2PayloadBytes)})`,
    threshold: `<= ${formatBytes(limits.maxStage2PayloadBytes)}`,
    detail: `Dry run sends 0 bytes over network. In live mode, a ${formatBytes(descriptor.sizeBytes)} VOD reduces to ${formatBytes(estimatedStage2PayloadBytes)} for ${activeCandidateLimit} candidates.`,
  });

  // Invariant 7: Custom Provider / Zero-Token Policy Check
  let providerCheckPassed = true;
  let providerSeverity: 'pass' | 'warn' | 'fail' = 'pass';
  let providerDetail = `Dry run verified with 0 API tokens consumed. Candidate cap enforced at ${activeCandidateLimit} / ${limits.maxCandidatesToAnalyze}.`;

  if (providerMode === 'custom_provider') {
    if (!limits.allowLocalAiBridge) {
      providerCheckPassed = false;
      providerSeverity = 'warn';
      providerDetail =
        'Custom Base URL & API Key provider is gated while Test Mode (1 GB) is active; fell back cleanly to zero-token template logic.';
    } else {
      const urlCheck = validateCustomEndpointUrl(customBaseUrl);
      if (!urlCheck.valid) {
        providerCheckPassed = false;
        providerSeverity = 'warn';
        providerDetail = `Custom endpoint validation warning: ${urlCheck.reason} Dry run fell back to templates (0 tokens).`;
      } else if (!urlCheck.isLocalhost && !hasCustomApiKey) {
        providerCheckPassed = true;
        providerSeverity = 'warn';
        providerDetail = `Remote Base URL (${urlCheck.normalized}) is valid, but no Custom API Key is entered in session. Dry run completed with 0 tokens.`;
      } else {
        providerDetail = `Custom endpoint (${urlCheck.normalized}, model: ${customModel || 'default'}) validated for Full Mode. Dry run skipped live HTTP call (0 tokens).`;
      }
    }
  }

  invariants.push({
    id: 'inv_zero_tokens',
    stage: 'Stage 2 AI Gate',
    label: 'Zero-Token Dry Run & Provider Gate',
    passed: providerCheckPassed,
    severity: providerSeverity,
    measuredValue: `0 tokens · ${activeCandidateLimit} candidates`,
    threshold: `<= ${limits.maxCandidatesToAnalyze} cap (${limits.modeLabel})`,
    detail: providerDetail,
  });

  stageEvents.push({
    stage: 'Stage 2: Narrative Scoring & Title Synthesis (Dry Run)',
    status: 'completed',
    durationMs: 4,
    peakHeapMb: Number((plan.estimatedPeakHeapMb - 12).toFixed(1)),
    bytesReadWindowMb: 0,
    summary: `Scored ${activeCandidateLimit} top candidates (${candidates.length - activeCandidateLimit} pruned by ${limits.modeLabel} cap). 0 API tokens consumed.`,
  });

  const primaryFamily = candidates[0]?.narrative_primary_family ?? 'Clutch Comeback';

  return {
    id: jobId,
    created_at: createdAt,
    source_name: descriptor.name,
    source_size_bytes: descriptor.sizeBytes,
    source_duration_sec: descriptor.durationSec,
    source_codec: descriptor.codec,
    source_resolution: `${descriptor.width}x${descriptor.height} @ ${descriptor.fps}fps`,
    is_virtual_dry_run: descriptor.isVirtual,
    test_mode_active: isTestMode,
    active_cap_bytes: limits.maxFileSizeBytes,
    preset_name: preset.name,
    provider_mode: providerMode,
    status: 'completed',
    narrative_status:
      providerMode === 'offline_fallback' ? 'fallback' : 'dry_run_verified',
    narrative_primary_family: primaryFamily,
    narrative_fallback_reason:
      providerMode === 'offline_fallback'
        ? 'offline_fallback'
        : 'dry_run_zero_token_simulation',
    tokens_in: 0,
    tokens_out: 0,
    network_payload_bytes: 0,
    peak_heap_mb: plan.estimatedPeakHeapMb,
    naive_heap_mb: plan.naiveHeapMb,
    stream_slice_count: plan.totalSlices,
    stream_slice_size_mb: limits.streamSliceBytes / BYTES_PER_MB,
    crosses_uint32_boundary: plan.crossesUint32Boundary,
    invariants,
    stage_events: stageEvents,
    loudness_profile: loudnessProfile,
    transcript_segments: transcriptSegments,
    candidates,
    clip_content: clipContent,
  };
}
