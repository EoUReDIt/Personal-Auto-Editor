import type { ClipCandidate } from '../types/cutbench';

/**
 * Pure, DOM-free highlight policy & target-length guardrail module.
 * Implements PilotPenguin Highlighters lessons learned:
 * - Target-duration fitting (±5% tolerance band)
 * - Per-source footage caps (preventing raw copy of short footage)
 * - Post-snapping rollback guardrail (restoreTargetBand) so visual/audio edge snaps
 *   never cumulatively drift total duration outside target ±5%.
 */

export const TARGET_TOLERANCE_RATIO = 0.05;
export const MIN_FIT_CUT_SEC = 1.5;
export const STORY_CAP_RATIO = 0.92;
export const QUICK_CUT_CAP_RATIO = 0.38;

export interface CandidateSpan {
  id: string;
  start_sec: number;
  end_sec: number;
  score: number;
}

export interface TargetFitResult<T extends CandidateSpan> {
  items: T[];
  totalDurationSec: number;
  effectiveTargetSec: number;
  lowerBoundSec: number;
  upperBoundSec: number;
  withinBand: boolean;
  actionsApplied: string[];
}

export function computeTotalDuration(items: CandidateSpan[]): number {
  return Number(
    items.reduce((acc, item) => acc + Math.max(0, item.end_sec - item.start_sec), 0).toFixed(2)
  );
}

/**
 * Computes effective target duration clamped against available footage ratio
 * so short clips aren't stretched into 100% copies of the raw source.
 */
export function computeEffectiveTargetSec(
  requestedTargetSec: number,
  sourceDurationSec: number,
  isFastPaced: boolean
): number {
  const capRatio = isFastPaced ? QUICK_CUT_CAP_RATIO : STORY_CAP_RATIO;
  const maxAllowed = Math.max(MIN_FIT_CUT_SEC, sourceDurationSec * capRatio);
  return Number(Math.max(MIN_FIT_CUT_SEC, Math.min(requestedTargetSec, maxAllowed)).toFixed(2));
}

/**
 * Fits selected candidate cuts into [effectiveTarget * 0.95, effectiveTarget * 1.05]:
 * 1. If over upper bound: proportionally trims cuts down to MIN_FIT_CUT_SEC (1.5s),
 *    then drops lowest-scoring shortest cuts (always keeping >= 1 cut).
 * 2. If under lower bound: symmetrically expands cuts across up to 3 passes inside
 *    neighbor & source duration bounds.
 */
export function fitCandidatesToTarget<T extends ClipCandidate>(
  candidates: T[],
  requestedTargetSec: number,
  sourceDurationSec: number,
  isFastPaced: boolean
): TargetFitResult<T> {
  const actionsApplied: string[] = [];
  if (candidates.length === 0) {
    return {
      items: [],
      totalDurationSec: 0,
      effectiveTargetSec: 0,
      lowerBoundSec: 0,
      upperBoundSec: 0,
      withinBand: true,
      actionsApplied,
    };
  }

  const effectiveTargetSec = computeEffectiveTargetSec(
    requestedTargetSec,
    sourceDurationSec,
    isFastPaced
  );
  const lowerBoundSec = Number((effectiveTargetSec * (1 - TARGET_TOLERANCE_RATIO)).toFixed(2));
  const upperBoundSec = Number((effectiveTargetSec * (1 + TARGET_TOLERANCE_RATIO)).toFixed(2));

  // Work in chronological order so neighbor bounds are trivial to enforce
  let working: T[] = [...candidates]
    .sort((a, b) => a.start_sec - b.start_sec)
    .map((c) => ({ ...c }));

  // Step 1: Shrink if above upper bound
  let total = computeTotalDuration(working);
  if (total > upperBoundSec) {
    const scale = effectiveTargetSec / total;
    working = working.map((c) => {
      const curLen = Math.max(MIN_FIT_CUT_SEC, c.end_sec - c.start_sec);
      const nextLen = Math.max(MIN_FIT_CUT_SEC, Number((curLen * scale).toFixed(2)));
      const trimDelta = curLen - nextLen;
      // Preserve hook onset by trimming 35% from start, 65% from tail
      const newStart = Number((c.start_sec + trimDelta * 0.35).toFixed(2));
      const newEnd = Number(Math.min(sourceDurationSec, newStart + nextLen).toFixed(2));
      return {
        ...c,
        start_sec: newStart,
        end_sec: newEnd,
        duration_sec: Number(Math.max(MIN_FIT_CUT_SEC, newEnd - newStart).toFixed(2)),
      };
    });
    actionsApplied.push(`proportional_shrink(${scale.toFixed(2)}x)`);
    total = computeTotalDuration(working);

    // If still above upper bound (hit 1.5s floor), drop weakest/shortest cuts while keeping >= 1
    while (total > upperBoundSec && working.length > 1) {
      let dropIdx = 0;
      let weakestMetric = Infinity;
      for (let i = 0; i < working.length; i++) {
        const dur = Math.max(0.1, working[i].end_sec - working[i].start_sec);
        const metric = working[i].score * 10 + dur;
        if (metric < weakestMetric) {
          weakestMetric = metric;
          dropIdx = i;
        }
      }
      working.splice(dropIdx, 1);
      actionsApplied.push('dropped_weak_cut');
      total = computeTotalDuration(working);
    }
  }

  // Step 2: Symmetrically expand if below lower bound (up to 3 passes inside neighbor/source bounds)
  for (let pass = 0; pass < 3; pass++) {
    total = computeTotalDuration(working);
    if (total >= lowerBoundSec) break;

    const deficit = effectiveTargetSec - total;
    const perCutAdd = deficit / working.length;
    let expandedAny = false;

    for (let i = 0; i < working.length; i++) {
      const prevEnd = i > 0 ? working[i - 1].end_sec + 0.15 : 0;
      const nextStart = i < working.length - 1 ? working[i + 1].start_sec - 0.15 : sourceDurationSec;
      const cur = working[i];
      const availLeft = Math.max(0, cur.start_sec - prevEnd);
      const availRight = Math.max(0, nextStart - cur.end_sec);
      if (availLeft + availRight < 0.1) continue;

      const halfWant = perCutAdd / 2;
      const takeLeft = Math.min(availLeft, halfWant);
      const takeRight = Math.min(availRight, halfWant + Math.max(0, halfWant - takeLeft));
      const extraLeft = Math.min(availLeft - takeLeft, Math.max(0, perCutAdd - takeLeft - takeRight));

      const finalLeft = takeLeft + extraLeft;
      if (finalLeft + takeRight > 0.05) {
        const newStart = Number((cur.start_sec - finalLeft).toFixed(2));
        const newEnd = Number((cur.end_sec + takeRight).toFixed(2));
        working[i] = {
          ...cur,
          start_sec: newStart,
          end_sec: newEnd,
          duration_sec: Number(Math.max(MIN_FIT_CUT_SEC, newEnd - newStart).toFixed(2)),
        };
        expandedAny = true;
      }
    }

    if (expandedAny) {
      actionsApplied.push(`symmetric_expand_pass_${pass + 1}`);
    } else {
      break;
    }
  }

  total = computeTotalDuration(working);
  return {
    items: working,
    totalDurationSec: total,
    effectiveTargetSec,
    lowerBoundSec,
    upperBoundSec,
    withinBand: total >= lowerBoundSec && total <= upperBoundSec,
    actionsApplied,
  };
}

/**
 * Post-processing rollback guardrail (Lesson Learned #1):
 * After visual shot-snapping or speech-safe audio snapping adjusts cut edges,
 * cumulative duration can drift outside target ±5%.
 * Reverts the biggest length-changing snaps first until total duration returns inside the band.
 */
export function restoreTargetBand<T extends ClipCandidate>(
  beforeSnap: T[],
  afterSnap: T[],
  effectiveTargetSec: number,
  toleranceRatio: number = TARGET_TOLERANCE_RATIO
): {
  items: T[];
  revertedIds: string[];
  totalDurationSec: number;
  withinBand: boolean;
} {
  const lower = effectiveTargetSec * (1 - toleranceRatio);
  const upper = effectiveTargetSec * (1 + toleranceRatio);
  const beforeMap = new Map(beforeSnap.map((c) => [c.id, c]));
  const working = afterSnap.map((c) => ({ ...c }));
  const revertedIds: string[] = [];

  let total = computeTotalDuration(working);
  if (effectiveTargetSec <= 0 || (total >= lower && total <= upper)) {
    return {
      items: working,
      revertedIds,
      totalDurationSec: total,
      withinBand: true,
    };
  }

  // Rank snapped candidates by the magnitude of their length delta in the offending direction
  const needShrink = total > upper;
  const deltas = working
    .map((cur, idx) => {
      const orig = beforeMap.get(cur.id);
      if (!orig) return { idx, deltaLen: 0, harmfulDelta: 0 };
      const curLen = cur.end_sec - cur.start_sec;
      const origLen = orig.end_sec - orig.start_sec;
      const deltaLen = curLen - origLen;
      const harmfulDelta = needShrink ? deltaLen : -deltaLen;
      return { idx, deltaLen, harmfulDelta };
    })
    .filter((entry) => entry.harmfulDelta > 0.01)
    .sort((a, b) => b.harmfulDelta - a.harmfulDelta);

  for (const entry of deltas) {
    if (total >= lower && total <= upper) break;
    const orig = beforeMap.get(working[entry.idx].id);
    if (!orig) continue;
    working[entry.idx] = { ...orig };
    revertedIds.push(orig.id);
    total = computeTotalDuration(working);
  }

  return {
    items: working,
    revertedIds,
    totalDurationSec: total,
    withinBand: total >= lower && total <= upper,
  };
}
