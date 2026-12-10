/**
 * Pure 3-Tier JSON Extraction & VLM Crop Hint Mapper (PilotPenguin Lesson Learned).
 * Guarantees malformed/wrapped LLM output never stalls the pipeline:
 *   Tier 1: Strict JSON.parse
 *   Tier 2: Regex object match ({...})
 *   Tier 3: Regex array match ([...])
 *   Fallback: Deterministic fallback items with score = 0.30
 */

export type VlmVerticalCrop = 'top' | 'center' | 'bottom';
export type VlmHorizontalCrop = 'left' | 'center' | 'right';

export interface ParsedClipContentItem {
  candidate_id: string;
  text: string;
  caption?: string;
  narrative_primary_family?: string;
  score?: number;
  includeInFinalCut?: boolean;
  orderIndex?: number;
  suggestedStartSec?: number;
  suggestedEndSec?: number;
  cropPosition?: VlmVerticalCrop;
  horizontalPosition?: VlmHorizontalCrop;
}

export interface ParsedAiResponse {
  clip_content: ParsedClipContentItem[];
  parseTier: 'strict_json' | 'regex_object' | 'regex_array' | 'deterministic_fallback';
  recommendedPreset?: string;
  recommendedReason?: string;
  recommendedSeed?: 'balanced' | 'high_energy' | 'alternate_takes' | 'hook_first';
  recommendedTransition?: 'auto' | 'crossfade' | 'flash_cut' | 'dip_to_black' | 'hard_cut';
  introTitle?: string;
  outroTitle?: string;
  directorReport?: string;
}

export interface AutoMatchRecommendation {
  presetName: string;
  presetDisplayName: string;
  framingTemplateId:
    | 'story_cinematic_blur'
    | 'clean_matte_fit'
    | 'tutorial_screen_pip'
    | 'opus_30_70_split'
    | 'reaction_42_58_split'
    | 'hud_3tier_stack'
    | 'action_center_crop';
  reason: string;
  source: 'ai' | 'video_analysis';
}

const VALID_PRESET_NAMES = new Set([
  'default',
  'fps_clutch',
  'story_rpg',
  'afk_cleanup',
  'coop_chaos',
  'podcast_tutorial',
]);

export function mapHorizontalCropToPan(pos?: string): number {
  if (pos === 'left') return -0.7; // maps to ~0.15 horizontal anchor
  if (pos === 'right') return 0.7; // maps to ~0.85 horizontal anchor
  return 0; // center (0.50)
}

export function mapVerticalCropToAnchor(pos?: string): number {
  if (pos === 'top') return 0.15;
  if (pos === 'bottom') return 0.85;
  if (pos === 'center') return 0.5;
  return 0.2; // default face-safe upper-third bias
}

const VALID_SEEDS = new Set(['balanced', 'high_energy', 'alternate_takes', 'hook_first']);
const VALID_TRANSITIONS = new Set(['auto', 'crossfade', 'flash_cut', 'dip_to_black', 'hard_cut']);

function extractRecommendation(raw: unknown): {
  recommendedPreset?: string;
  recommendedReason?: string;
  recommendedSeed?: 'balanced' | 'high_energy' | 'alternate_takes' | 'hook_first';
  recommendedTransition?: 'auto' | 'crossfade' | 'flash_cut' | 'dip_to_black' | 'hard_cut';
  introTitle?: string;
  outroTitle?: string;
  directorReport?: string;
} {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const rec = raw as Record<string, unknown>;
  const preset =
    typeof rec.recommendedPreset === 'string' && VALID_PRESET_NAMES.has(rec.recommendedPreset.trim())
      ? rec.recommendedPreset.trim()
      : undefined;
  const reason =
    typeof rec.recommendedReason === 'string' && rec.recommendedReason.trim().length > 0
      ? rec.recommendedReason.trim()
      : undefined;
  const seed =
    typeof rec.recommendedSeed === 'string' && VALID_SEEDS.has(rec.recommendedSeed.trim())
      ? (rec.recommendedSeed.trim() as 'balanced' | 'high_energy' | 'alternate_takes' | 'hook_first')
      : undefined;
  const transition =
    typeof rec.recommendedTransition === 'string' &&
    VALID_TRANSITIONS.has(rec.recommendedTransition.trim())
      ? (rec.recommendedTransition.trim() as
          | 'auto'
          | 'crossfade'
          | 'flash_cut'
          | 'dip_to_black'
          | 'hard_cut')
      : undefined;
  const introTitle =
    typeof rec.introTitle === 'string' && rec.introTitle.trim().length > 0
      ? rec.introTitle.trim().slice(0, 64)
      : undefined;
  const outroTitle =
    typeof rec.outroTitle === 'string' && rec.outroTitle.trim().length > 0
      ? rec.outroTitle.trim().slice(0, 64)
      : undefined;
  const directorReport =
    typeof rec.directorReport === 'string' && rec.directorReport.trim().length > 0
      ? rec.directorReport.trim().slice(0, 640)
      : undefined;
  return {
    recommendedPreset: preset,
    recommendedReason: reason,
    recommendedSeed: seed,
    recommendedTransition: transition,
    introTitle,
    outroTitle,
    directorReport,
  };
}

function normalizeItems(raw: unknown): ParsedClipContentItem[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === 'object' && Array.isArray((raw as { clip_content?: unknown[] }).clip_content)
    ? (raw as { clip_content: unknown[] }).clip_content
    : [];

  const valid: ParsedClipContentItem[] = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const candidate_id = typeof rec.candidate_id === 'string' ? rec.candidate_id.trim() : '';
    const text = typeof rec.text === 'string' ? rec.text.trim() : '';
    if (!candidate_id || !text) continue;

    const cropPos = rec.cropPosition;
    const horizPos = rec.horizontalPosition;
    const rawScore = typeof rec.aiScore === 'number' ? rec.aiScore : rec.score;
    const rawCaption = typeof rec.caption === 'string' ? rec.caption.trim() : '';
    valid.push({
      candidate_id,
      text,
      caption: rawCaption.length >= 2 ? rawCaption.slice(0, 90) : undefined,
      narrative_primary_family:
        typeof rec.narrative_primary_family === 'string'
          ? rec.narrative_primary_family.trim()
          : undefined,
      score: typeof rawScore === 'number' && Number.isFinite(rawScore) ? rawScore : undefined,
      includeInFinalCut:
        typeof rec.includeInFinalCut === 'boolean' ? rec.includeInFinalCut : undefined,
      orderIndex:
        typeof rec.orderIndex === 'number' && Number.isFinite(rec.orderIndex)
          ? Math.round(rec.orderIndex)
          : undefined,
      suggestedStartSec:
        typeof rec.suggestedStartSec === 'number' && Number.isFinite(rec.suggestedStartSec)
          ? Number(rec.suggestedStartSec.toFixed(2))
          : undefined,
      suggestedEndSec:
        typeof rec.suggestedEndSec === 'number' && Number.isFinite(rec.suggestedEndSec)
          ? Number(rec.suggestedEndSec.toFixed(2))
          : undefined,
      cropPosition:
        cropPos === 'top' || cropPos === 'center' || cropPos === 'bottom' ? cropPos : undefined,
      horizontalPosition:
        horizPos === 'left' || horizPos === 'center' || horizPos === 'right' ? horizPos : undefined,
    });
  }
  return valid;
}

export function parseAiJsonWithFallback(
  rawText: string,
  fallbackCandidates: Array<{ id: string }>,
  fallbackTemplate: string = 'Highlight Moment'
): ParsedAiResponse {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();

  // Tier 1: Direct JSON parse
  try {
    const parsed = JSON.parse(cleaned);
    const items = normalizeItems(parsed);
    if (items.length > 0) {
      return {
        clip_content: items,
        parseTier: 'strict_json',
        ...extractRecommendation(parsed),
      };
    }
  } catch {
    // fall through to Tier 2
  }

  // Tier 2: Regex object match
  const objMatch = cleaned.match(/\{[\s\S]*\}/);
  if (objMatch) {
    try {
      const parsed = JSON.parse(objMatch[0]);
      const items = normalizeItems(parsed);
      if (items.length > 0) {
        return {
          clip_content: items,
          parseTier: 'regex_object',
          ...extractRecommendation(parsed),
        };
      }
    } catch {
      // fall through to Tier 3
    }
  }

  // Tier 3: Regex array match
  const arrMatch = cleaned.match(/\[[\s\S]*\]/);
  if (arrMatch) {
    try {
      const parsed = JSON.parse(arrMatch[0]);
      const items = normalizeItems(parsed);
      if (items.length > 0) {
        return { clip_content: items, parseTier: 'regex_array' };
      }
    } catch {
      // fall through to deterministic fallback
    }
  }

  // Deterministic Fallback (score = 0.30 so pipeline never stalls)
  return {
    clip_content: fallbackCandidates.map((c, idx) => ({
      candidate_id: c.id,
      text: `${fallbackTemplate} #${idx + 1}`,
      narrative_primary_family: 'Highlight',
      score: 0.3,
      cropPosition: 'center',
      horizontalPosition: 'center',
    })),
    parseTier: 'deterministic_fallback',
  };
}

/**
 * Computes a one-click AI Auto-Match recommendation for cutting weights + full-frame resizing
 * from either server AI recommendations or deterministic video signal analysis.
 * Always defaults to full-frame (non-cropping) resizing when adapting widescreen 16:9 to 9:16
 * so the whole picture stays visible unless the user explicitly enables manual cropping.
 */
export function recommendAutoMatch(params: {
  sourceDurationSec: number;
  sourceResolution: string;
  loudnessProfile: Array<{ rmsDb: number; isSpike: boolean }>;
  candidates: Array<{ loudness_db: number; face_presence_ratio: number; reaction_strength: number }>;
  presets: Array<{ name: string; display_name: string }>;
  aiRecommendedPreset?: string;
  aiRecommendedReason?: string;
}): AutoMatchRecommendation {
  const {
    sourceDurationSec,
    sourceResolution,
    loudnessProfile,
    candidates,
    presets,
    aiRecommendedPreset,
    aiRecommendedReason,
  } = params;

  const findLabel = (name: string) =>
    presets.find((p) => p.name === name)?.display_name ?? 'Balanced / General';

  // If live AI already analyzed this video and recommended a preset, prioritize it
  if (aiRecommendedPreset && VALID_PRESET_NAMES.has(aiRecommendedPreset)) {
    return {
      presetName: aiRecommendedPreset,
      presetDisplayName: findLabel(aiRecommendedPreset),
      framingTemplateId: 'story_cinematic_blur',
      reason:
        aiRecommendedReason ||
        `AI recommended "${findLabel(aiRecommendedPreset)}" weights + Full-Frame Blur-Fit (resizes entire video intact with zero cropping).`,
      source: 'ai',
    };
  }

  // Heuristic analysis of the video's actual duration, loudness spike density, and face activity
  const totalBuckets = Math.max(1, loudnessProfile.length);
  const spikeRatio = loudnessProfile.filter((b) => b.isSpike).length / totalBuckets;
  const avgFace =
    candidates.length > 0
      ? candidates.reduce((s, c) => s + c.face_presence_ratio, 0) / candidates.length
      : 0.5;
  const avgReaction =
    candidates.length > 0
      ? candidates.reduce((s, c) => s + c.reaction_strength, 0) / candidates.length
      : 0.5;
  const isWidescreen = /1920x1080|2560x1440|3840x2160|1280x720/i.test(sourceResolution);

  let presetName = 'default';
  let reason =
    'Balanced highlight weights + Full-Frame Blur-Fit (resizes the entire 16:9 frame into 9:16 without cutting anything off).';

  if (sourceDurationSec >= 3600 && spikeRatio < 0.16) {
    presetName = 'afk_cleanup';
    reason =
      'Long recording with quiet stretches detected — recommending AFK & Dead-Air Stripper weights + Full-Frame Blur-Fit (no crop).';
  } else if (spikeRatio >= 0.28) {
    presetName = 'fps_clutch';
    reason =
      'High-frequency action & audio spikes detected — recommending Fast-Paced FPS / Action weights + Full-Frame Blur-Fit (keeps entire HUD & gameplay intact).';
  } else if (avgFace >= 0.72 && avgReaction >= 0.75) {
    presetName = 'coop_chaos';
    reason =
      'Strong facecam & vocal reaction energy detected — recommending Co-op Chaos / Reactions weights + Full-Frame Blur-Fit (no crop).';
  } else if (sourceDurationSec >= 1800 && spikeRatio < 0.22) {
    presetName = 'story_rpg';
    reason =
      'Steady narrative pacing detected — recommending Story RPG / Cutscenes weights (protects dialogue & subtitles) + Full-Frame Blur-Fit.';
  } else if (!isWidescreen) {
    presetName = 'podcast_tutorial';
    reason =
      'Steady speech pacing detected — recommending Podcast / Tutorial weights + Full-Frame Blur-Fit.';
  }

  return {
    presetName,
    presetDisplayName: findLabel(presetName),
    framingTemplateId: 'story_cinematic_blur',
    reason,
    source: 'video_analysis',
  };
}

/**
 * Applies AI ranking, final-cut selection, narrative ordering, and optional recut timestamps
 * directly onto the job's ClipCandidate list so the Final Cut Export Studio receives the
 * exact AI-organized highlight sequence.
 */
export function applyAiOrganizationToCandidates<
  T extends {
    id: string;
    start_sec: number;
    end_sec: number;
    duration_sec: number;
    score: number;
    narrative_primary_family: string;
    status: 'selected' | 'capped_by_test_mode' | 'reviewed';
    crop_position?: VlmVerticalCrop;
    horizontal_position?: VlmHorizontalCrop;
  }
>(
  candidates: T[],
  aiItems: ParsedClipContentItem[],
  sourceDurationSec: number
): T[] {
  if (candidates.length === 0 || aiItems.length === 0) return candidates;
  const itemMap = new Map(aiItems.map((item) => [item.candidate_id, item]));
  const safeMax = Math.max(2, sourceDurationSec);

  const enriched = candidates.map((cand, originalIdx) => {
    const ai = itemMap.get(cand.id);
    if (!ai) {
      return { cand, order: 1000 + originalIdx, included: cand.status === 'selected' };
    }

    // Apply optional AI recut timestamps only when valid & >= 1.5s within source bounds
    let nextStart = cand.start_sec;
    let nextEnd = cand.end_sec;
    if (
      typeof ai.suggestedStartSec === 'number' &&
      typeof ai.suggestedEndSec === 'number' &&
      ai.suggestedStartSec >= 0 &&
      ai.suggestedEndSec <= safeMax + 0.5 &&
      ai.suggestedEndSec - ai.suggestedStartSec >= 1.5
    ) {
      nextStart = Number(Math.max(0, ai.suggestedStartSec).toFixed(2));
      nextEnd = Number(Math.min(safeMax, ai.suggestedEndSec).toFixed(2));
    }

    const nextScore =
      typeof ai.score === 'number' && ai.score > 1
        ? Number(Math.min(99.5, Math.max(10, ai.score)).toFixed(1))
        : cand.score;

    const included =
      typeof ai.includeInFinalCut === 'boolean'
        ? ai.includeInFinalCut
        : cand.status === 'selected';

    return {
      cand: {
        ...cand,
        start_sec: nextStart,
        end_sec: nextEnd,
        duration_sec: Number(Math.max(1.5, nextEnd - nextStart).toFixed(2)),
        score: nextScore,
        narrative_primary_family: ai.narrative_primary_family || cand.narrative_primary_family,
        crop_position: ai.cropPosition ?? cand.crop_position,
        horizontal_position: ai.horizontalPosition ?? cand.horizontal_position,
        status: (included ? 'selected' : 'capped_by_test_mode') as T['status'],
      },
      order: typeof ai.orderIndex === 'number' ? ai.orderIndex : originalIdx,
      included,
    };
  });

  // Ensure at least 1 highlight candidate remains selected for the Final Cut
  if (!enriched.some((e) => e.included) && enriched.length > 0) {
    let bestIdx = 0;
    for (let i = 1; i < enriched.length; i++) {
      if (enriched[i].cand.score > enriched[bestIdx].cand.score) bestIdx = i;
    }
    enriched[bestIdx].included = true;
    enriched[bestIdx].cand = { ...enriched[bestIdx].cand, status: 'selected' as T['status'] };
  }

  // Place selected Final Cut clips first in AI narrative orderIndex, then remaining candidates
  enriched.sort((a, b) => {
    if (a.included !== b.included) return a.included ? -1 : 1;
    if (a.order !== b.order) return a.order - b.order;
    return b.cand.score - a.cand.score;
  });

  return enriched.map((e) => e.cand);
}

