export type AiProviderMode =
  | 'dry_run'
  | 'offline_fallback'
  | 'custom_provider'
  | 'server_gemini';

export type MediaEngineMode = 'browser_streaming' | 'localhost_amd_native';

export type VideoContainerCodec = 'mp4_h264' | 'mp4_hevc' | 'mkv_av1' | 'webm_vp9';

export interface ScoringWeights {
  hook_strength: number;
  payoff_strength: number;
  reaction_strength: number;
}

export interface SignalWeights {
  loudness_spike: number;
  speech_density: number;
  face_reaction: number;
}

export type PacingProfile =
  | 'balanced'
  | 'fast_paced'
  | 'story_rpg'
  | 'afk_cleanup'
  | 'talking_head';

export type FramingTemplateId =
  | 'opus_30_70_split'
  | 'reaction_42_58_split'
  | 'hud_3tier_stack'
  | 'action_center_crop'
  | 'story_cinematic_blur'
  | 'clean_matte_fit'
  | 'tutorial_screen_pip';

export type FacecamCorner = 'top_right' | 'top_left' | 'bottom_right' | 'bottom_left';

export interface CuttingRules {
  pacing_profile: PacingProfile;
  afk_silence_removal: boolean;
  silence_threshold_db: number;
  min_afk_gap_sec: number;
  preserve_dramatic_pauses: boolean;
  clip_min_sec: number;
  clip_max_sec: number;
  recommended_framing_template: FramingTemplateId;
}

export interface PresetConfig {
  name: string;
  display_name: string;
  description: string;
  scoring_weights: ScoringWeights;
  signal_weights: SignalWeights;
  cutting_rules: CuttingRules;
  keyword_lists: {
    high_value: string[];
    medium_value: string[];
  };
  title_templates: string[];
  ai_settings: {
    narrative_prompt_style: string;
    use_vision_keyframes: boolean;
    max_candidates_for_llm: number;
  };
}

export interface VirtualFileProfile {
  id: string;
  name: string;
  label: string;
  sizeBytes: number;
  durationSec: number;
  width: number;
  height: number;
  fps: number;
  codec: VideoContainerCodec;
  hasWebcamOverlay: boolean;
  notes: string;
}

export interface TranscriptSegment {
  id: string;
  job_id: string;
  seq: number;
  start_sec: number;
  end_sec: number;
  text: string;
  confidence: number;
}

export interface ClipCandidate {
  id: string;
  job_id: string;
  start_sec: number;
  end_sec: number;
  duration_sec: number;
  score: number;
  heuristic_score: number;
  hook_strength: number;
  payoff_strength: number;
  reaction_strength: number;
  loudness_db: number;
  face_presence_ratio: number;
  narrative_primary_family: string;
  tags: string[];
  estimated_clip_bytes: number;
  export_strategy: 'workerfs_stream_copy' | 'webcodecs_chunked' | 'localhost_amf_native';
  status: 'selected' | 'capped_by_test_mode' | 'reviewed';
  crop_position?: 'top' | 'center' | 'bottom';
  horizontal_position?: 'left' | 'center' | 'right';
}

export interface ClipContent {
  id: string;
  candidate_id: string;
  job_id: string;
  content_type: 'title' | 'caption';
  text: string;
  generator: string;
}

export interface PipelineInvariantCheck {
  id: string;
  stage: string;
  label: string;
  passed: boolean;
  severity: 'pass' | 'warn' | 'fail';
  measuredValue: string;
  threshold: string;
  detail: string;
}

export interface StageTraceEvent {
  stage: string;
  status: 'completed' | 'blocked' | 'skipped';
  durationMs: number;
  peakHeapMb: number;
  bytesReadWindowMb: number;
  summary: string;
}

export interface LoudnessBucket {
  minute: number;
  rmsDb: number;
  isSpike: boolean;
}

export interface DryRunJobRecord {
  id: string;
  created_at: string;
  source_name: string;
  source_size_bytes: number;
  source_duration_sec: number;
  source_codec: VideoContainerCodec;
  source_resolution: string;
  is_virtual_dry_run: boolean;
  test_mode_active: boolean;
  active_cap_bytes: number;
  preset_name: string;
  provider_mode: AiProviderMode;
  status: 'completed' | 'blocked_test_mode' | 'blocked_over_cap';
  narrative_status: 'dry_run_verified' | 'fallback' | 'completed' | 'blocked';
  narrative_primary_family: string;
  narrative_fallback_reason: string | null;
  tokens_in: number;
  tokens_out: number;
  network_payload_bytes: number;
  peak_heap_mb: number;
  naive_heap_mb: number;
  stream_slice_count: number;
  stream_slice_size_mb: number;
  crosses_uint32_boundary: boolean;
  invariants: PipelineInvariantCheck[];
  stage_events: StageTraceEvent[];
  loudness_profile: LoudnessBucket[];
  transcript_segments: TranscriptSegment[];
  candidates: ClipCandidate[];
  clip_content: ClipContent[];
  session_state?: {
    activeSeedId?: 'balanced' | 'high_energy' | 'alternate_takes' | 'hook_first';
    targetDurationSec?: number;
    exportOptions?: Record<string, unknown>;
    audioExcitementPeaks?: Array<{ sec: number; rmsDb: number; relativeSpikeDb: number }>;
    lastSnapSummary?: string;
    updatedAt?: string;
  };
}

export interface CutBenchSettings {
  isTestMode: boolean;
  dryRunOnly: boolean;
  providerMode: AiProviderMode;
  customBaseUrl: string;
  customModel: string;
  selectedPresetName: string;
}

export interface SystemCapabilities {
  runtimeMode: MediaEngineMode;
  defaultTestMode: boolean;
  lockFullMode: boolean;
  hasServerGeminiKey: boolean;
  testModeCapGb: number;
  fullModeCapGb: number;
  amdNativeDetected: boolean;
}
