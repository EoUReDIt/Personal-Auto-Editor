import type { ClipCandidate } from '../types/cutbench';
import { MIN_FIT_CUT_SEC } from './highlightPolicy';

/**
 * Pure 4-Seed Variation Pool Generator & Deduplicator (zero extra AI calls).
 * Implements PilotPenguin Highlighters' exact seed rules:
 * - Seed 1 (Balanced): Primary chronological edit
 * - Seed 2 (High-Energy): Ranks by 0.75 * score + 0.25 * excitement, tightens cuts to 0.78x (35% start / 65% tail trim)
 * - Seed 3 (Alternate Takes): Prioritizes alternate/unused candidate windows & secondary moments
 * - Seed 4 (Hook-First): Promotes top climax cut to index 0, tightens rest to 0.90x
 * - Deduplication: similarity = 0.72 * intervalJaccard + 0.28 * orderRatio; rejects near-clones > 0.88
 */

export type EditSeedId = 'balanced' | 'high_energy' | 'alternate_takes' | 'hook_first';

export interface EditSeedVariation {
  id: EditSeedId;
  label: string;
  description: string;
  candidates: ClipCandidate[];
  totalDurationSec: number;
  similarityToBalanced: number;
}

function tightenCut(
  cand: ClipCandidate,
  factor: number,
  sourceDurationSec: number
): ClipCandidate {
  const curLen = Math.max(MIN_FIT_CUT_SEC, cand.end_sec - cand.start_sec);
  const nextLen = Math.max(MIN_FIT_CUT_SEC, Number((curLen * factor).toFixed(2)));
  const trimDelta = Math.max(0, curLen - nextLen);
  const newStart = Number((cand.start_sec + trimDelta * 0.35).toFixed(2));
  const newEnd = Number(Math.min(sourceDurationSec, newStart + nextLen).toFixed(2));
  return {
    ...cand,
    start_sec: newStart,
    end_sec: newEnd,
    duration_sec: Number(Math.max(MIN_FIT_CUT_SEC, newEnd - newStart).toFixed(2)),
  };
}

/**
 * Computes interval Jaccard overlap + order agreement between two timelines.
 * Similarity > 0.88 indicates a near-clone variation that should be deduplicated.
 */
export function computeTimelineSimilarity(
  a: ClipCandidate[],
  b: ClipCandidate[]
): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;

  // Interval Jaccard overlap across total covered seconds
  let intersection = 0;
  for (const ca of a) {
    for (const cb of b) {
      const ovStart = Math.max(ca.start_sec, cb.start_sec);
      const ovEnd = Math.min(ca.end_sec, cb.end_sec);
      if (ovEnd > ovStart) {
        intersection += ovEnd - ovStart;
      }
    }
  }

  const totalA = a.reduce((sum, c) => sum + Math.max(0, c.end_sec - c.start_sec), 0);
  const totalB = b.reduce((sum, c) => sum + Math.max(0, c.end_sec - c.start_sec), 0);
  const union = Math.max(0.01, totalA + totalB - intersection);
  const intervalJaccard = Math.min(1, intersection / union);

  // Order agreement ratio (same slot within ±0.35s bounds)
  const slots = Math.max(a.length, b.length);
  let matchedOrder = 0;
  for (let i = 0; i < Math.min(a.length, b.length); i++) {
    if (
      a[i].id === b[i].id &&
      Math.abs(a[i].start_sec - b[i].start_sec) <= 0.35 &&
      Math.abs(a[i].end_sec - b[i].end_sec) <= 0.35
    ) {
      matchedOrder++;
    }
  }
  const orderRatio = matchedOrder / slots;

  return Number((0.72 * intervalJaccard + 0.28 * orderRatio).toFixed(3));
}

export function generateEditSeedPool(
  allCandidates: ClipCandidate[],
  sourceDurationSec: number
): EditSeedVariation[] {
  const selected = allCandidates.filter((c) => c.status === 'selected');
  const unused = allCandidates.filter((c) => c.status !== 'selected');
  if (selected.length === 0) return [];

  const sumDur = (list: ClipCandidate[]) =>
    Number(list.reduce((acc, c) => acc + Math.max(0, c.end_sec - c.start_sec), 0).toFixed(1));

  // Seed 1: Balanced (primary chronological order)
  const balancedCuts = [...selected]
    .sort((a, b) => a.start_sec - b.start_sec)
    .map((c) => ({ ...c }));

  const seeds: EditSeedVariation[] = [
    {
      id: 'balanced',
      label: 'Seed 1 · Balanced',
      description: 'Primary chronological flow preserving full setup and payoff.',
      candidates: balancedCuts,
      totalDurationSec: sumDur(balancedCuts),
      similarityToBalanced: 1,
    },
  ];

  // Seed 2: High-Energy (0.75 * score + 0.25 * excitement, 0.78x tightened 35%/65% trim)
  const energyCuts = [...selected]
    .map((c) => {
      const excitement = Math.min(100, Math.max(0, (c.loudness_db + 30) * 3.2 + c.reaction_strength * 35));
      const energyRank = 0.75 * c.score + 0.25 * excitement;
      return { cand: tightenCut(c, 0.78, sourceDurationSec), energyRank };
    })
    .sort((a, b) => b.energyRank - a.energyRank)
    .map((x) => x.cand);

  // Seed 3: Alternate Takes (swaps in unused candidates or shifts secondary windows)
  let alternateCuts: ClipCandidate[];
  if (unused.length > 0) {
    const keepTop = selected.slice(0, Math.max(1, Math.ceil(selected.length * 0.45)));
    const promotedUnused = unused
      .slice(0, Math.max(1, selected.length - keepTop.length))
      .map((c) => ({ ...c, status: 'selected' as const }));
    alternateCuts = [...keepTop, ...promotedUnused]
      .sort((a, b) => a.start_sec - b.start_sec)
      .map((c) => ({ ...c }));
  } else {
    // Shift cut windows slightly earlier/later to expose alternate framing/reactions
    alternateCuts = [...selected]
      .sort((a, b) => a.start_sec - b.start_sec)
      .map((c, idx) => {
        const shift = idx % 2 === 0 ? -3.5 : 3.5;
        const len = Math.max(MIN_FIT_CUT_SEC, c.end_sec - c.start_sec);
        const newStart = Math.max(0, Math.min(sourceDurationSec - len, c.start_sec + shift));
        const newEnd = Math.min(sourceDurationSec, newStart + len);
        return {
          ...c,
          start_sec: Number(newStart.toFixed(2)),
          end_sec: Number(newEnd.toFixed(2)),
          duration_sec: Number((newEnd - newStart).toFixed(2)),
        };
      });
  }

  // Seed 4: Hook-First (promotes single highest-climax cut to index 0, tightens rest to 0.90x)
  const sortedByClimax = [...selected].sort(
    (a, b) =>
      b.hook_strength * 50 + b.score * 0.5 - (a.hook_strength * 50 + a.score * 0.5)
  );
  const topHook = { ...sortedByClimax[0] };
  const restChrono = sortedByClimax
    .slice(1)
    .sort((a, b) => a.start_sec - b.start_sec)
    .map((c) => tightenCut(c, 0.9, sourceDurationSec));
  const hookFirstCuts = [topHook, ...restChrono];

  const proposals: Array<{
    id: EditSeedId;
    label: string;
    description: string;
    candidates: ClipCandidate[];
  }> = [
    {
      id: 'high_energy',
      label: 'Seed 2 · High-Energy',
      description: 'Ranked by score + audio excitement, tightened 0.78× (35% start / 65% tail trim).',
      candidates: energyCuts,
    },
    {
      id: 'alternate_takes',
      label: 'Seed 3 · Alternate Takes',
      description:
        unused.length > 0
          ? 'Promotes alternate runner-up highlights from unused candidates.'
          : 'Shifts cut boundaries to highlight alternate reactions & setups.',
      candidates: alternateCuts,
    },
    {
      id: 'hook_first',
      label: 'Seed 4 · Hook-First',
      description: 'Leads immediately with the strongest climax hook, tightening the rest 0.90×.',
      candidates: hookFirstCuts,
    },
  ];

  // Deduplicate near-clones (> 0.88 similarity against any already-accepted seed)
  for (const prop of proposals) {
    const isNearClone = seeds.some(
      (existing) => computeTimelineSimilarity(existing.candidates, prop.candidates) > 0.88
    );
    if (!isNearClone) {
      seeds.push({
        id: prop.id,
        label: prop.label,
        description: prop.description,
        candidates: prop.candidates,
        totalDurationSec: sumDur(prop.candidates),
        similarityToBalanced: computeTimelineSimilarity(balancedCuts, prop.candidates),
      });
    }
  }

  return seeds;
}
