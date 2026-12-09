import type { PresetConfig, VirtualFileProfile } from '../types/cutbench';
import { BYTES_PER_GB, BYTES_PER_MB } from './featureLimits';

export const DEFAULT_PRESETS: PresetConfig[] = [
  {
    name: 'default',
    display_name: 'Default / Generic',
    description: 'Neutral preset suitable for any gameplay style with balanced audio and reaction weights.',
    scoring_weights: {
      hook_strength: 1.0,
      payoff_strength: 1.0,
      reaction_strength: 1.0,
    },
    signal_weights: {
      loudness_spike: 1.0,
      speech_density: 1.0,
      face_reaction: 0.85,
    },
    keyword_lists: {
      high_value: ['no way', 'what', 'oh my god', "let's go", 'insane', 'clutch'],
      medium_value: ['seriously', 'why', 'nice', 'help', 'run'],
    },
    title_templates: [
      'This {{ tag }} Moment is Actually Insane',
      'Nobody Expected This {{ tag }} Clip',
      'How Did That {{ tag }} Actually Work?',
    ],
    ai_settings: {
      narrative_prompt_style:
        'High-energy gaming highlights for Shorts and TikTok. Keep titles punchy and under 55 characters.',
      use_vision_keyframes: false,
      max_candidates_for_llm: 15,
    },
  },
  {
    name: 'fps_clutch',
    display_name: 'FPS Clutch / Ranked',
    description: 'Prioritizes late-round payoffs, sharp vocal spikes, and 1vX clutch callouts.',
    scoring_weights: {
      hook_strength: 0.9,
      payoff_strength: 1.35,
      reaction_strength: 1.15,
    },
    signal_weights: {
      loudness_spike: 1.25,
      speech_density: 0.9,
      face_reaction: 1.0,
    },
    keyword_lists: {
      high_value: ['clutch', 'ace', 'one hp', 'flick', "let's go", 'no way'],
      medium_value: ['diffused', 'peek', 'last one', 'nice', 'clean'],
    },
    title_templates: [
      'The 1v4 {{ tag }} That Broke Voice Chat',
      'Zero Hesitation on This {{ tag }} Finish',
      'Cleanest {{ tag }} Round of the Session',
    ],
    ai_settings: {
      narrative_prompt_style:
        'Competitive FPS montage cadence. Highlight clutch tension, HP margins, and final shot payoff.',
      use_vision_keyframes: true,
      max_candidates_for_llm: 20,
    },
  },
  {
    name: 'coop_chaos',
    display_name: 'Co-op Chaos / Funny Moments',
    description: 'Biases toward overlapping squad speech density, comedic timing, and webcam reactions.',
    scoring_weights: {
      hook_strength: 1.15,
      payoff_strength: 0.95,
      reaction_strength: 1.35,
    },
    signal_weights: {
      loudness_spike: 1.1,
      speech_density: 1.3,
      face_reaction: 1.2,
    },
    keyword_lists: {
      high_value: ['what', 'run', 'betrayal', 'oh my god', 'no way', 'wait'],
      medium_value: ['help', 'why', 'seriously', 'behind you', 'oops'],
    },
    title_templates: [
      'Instant Regret During This {{ tag }} Run',
      'Our Squad Completely Lost It Over This {{ tag }}',
      'Three Seconds Before Total {{ tag }} Disaster',
    ],
    ai_settings: {
      narrative_prompt_style:
        'Playful co-op highlights emphasizing comedic timing, squad banter, and sudden reversals.',
      use_vision_keyframes: true,
      max_candidates_for_llm: 25,
    },
  },
];

export const VIRTUAL_TEST_PROFILES: VirtualFileProfile[] = [
  {
    id: 'vod_720mb',
    name: 'valorant_ranked_720mb.mp4',
    label: '720 MB · Test Mode Pass',
    sizeBytes: 720 * BYTES_PER_MB,
    durationSec: 18 * 60,
    width: 1920,
    height: 1080,
    fps: 60,
    codec: 'mp4_h264',
    hasWebcamOverlay: true,
    notes: 'Baseline single-match capture. Passes both 1 GB Test Mode and 10 GB Full Mode.',
  },
  {
    id: 'vod_1gb_boundary',
    name: 'cs2_mirage_exact_1gb.mp4',
    label: '1.00 GB · Exact Test Cap',
    sizeBytes: 1 * BYTES_PER_GB,
    durationSec: 26 * 60,
    width: 1920,
    height: 1080,
    fps: 60,
    codec: 'mp4_h264',
    hasWebcamOverlay: true,
    notes: 'Exact 1,073,741,824-byte Test Mode ceiling validation.',
  },
  {
    id: 'vod_3_4gb_unlock',
    name: 'apex_scrims_3_4gb.mp4',
    label: '3.40 GB · Test Mode Unlock Trigger',
    sizeBytes: Math.round(3.4 * BYTES_PER_GB),
    durationSec: 82 * 60,
    width: 2560,
    height: 1440,
    fps: 60,
    codec: 'mp4_h264',
    hasWebcamOverlay: true,
    notes: 'Exceeds 1 GB Test Mode cap to verify the one-click unlock prompt into 10 GB Full Mode.',
  },
  {
    id: 'vod_6gb_legacy',
    name: 'elden_ring_boss_rush_6gb.mp4',
    label: '6.00 GB · Crosses 4 GB uint32',
    sizeBytes: 6 * BYTES_PER_GB,
    durationSec: 145 * 60,
    width: 2560,
    height: 1440,
    fps: 60,
    codec: 'mp4_hevc',
    hasWebcamOverlay: true,
    notes: 'Previous Full Mode ceiling. Crosses 4 GB 32-bit byte offset boundary safely.',
  },
  {
    id: 'vod_10gb_max',
    name: 'stream_vod_4k60_10gb.mkv',
    label: '10.00 GB · Updated Full Cap',
    sizeBytes: 10 * BYTES_PER_GB,
    durationSec: 215 * 60,
    width: 3840,
    height: 2160,
    fps: 60,
    codec: 'mkv_av1',
    hasWebcamOverlay: true,
    notes: 'Exact 10,737,418,240-byte Full Mode cap. Stress-tests 64-bit offsets, WORKERFS output bounds, and flat heap budget.',
  },
  {
    id: 'vod_10_8gb_over',
    name: 'raw_lossless_capture_10_8gb.mp4',
    label: '10.80 GB · Over-Cap Rejection',
    sizeBytes: Math.round(10.8 * BYTES_PER_GB),
    durationSec: 240 * 60,
    width: 3840,
    height: 2160,
    fps: 60,
    codec: 'mp4_h264',
    hasWebcamOverlay: false,
    notes: 'Exceeds 10 GB Full Mode browser cap to confirm clean pre-flight rejection before any slice read.',
  },
];
