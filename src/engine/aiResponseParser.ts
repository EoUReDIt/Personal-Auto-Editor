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
  narrative_primary_family?: string;
  score?: number;
  cropPosition?: VlmVerticalCrop;
  horizontalPosition?: VlmHorizontalCrop;
}

export interface ParsedAiResponse {
  clip_content: ParsedClipContentItem[];
  parseTier: 'strict_json' | 'regex_object' | 'regex_array' | 'deterministic_fallback';
}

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
    valid.push({
      candidate_id,
      text,
      narrative_primary_family:
        typeof rec.narrative_primary_family === 'string'
          ? rec.narrative_primary_family.trim()
          : undefined,
      score: typeof rec.score === 'number' && Number.isFinite(rec.score) ? rec.score : undefined,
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
      return { clip_content: items, parseTier: 'strict_json' };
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
        return { clip_content: items, parseTier: 'regex_object' };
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
