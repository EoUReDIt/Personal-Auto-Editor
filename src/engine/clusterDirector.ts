import type {
  ClipCandidate,
  ClusterSummary,
  DirectorPlanSummary,
  ExportTransitionStyle,
  NarrativeArcRole,
  PresetConfig,
} from '../types/cutbench';
import {
  MIN_FIT_CUT_SEC,
  computeTotalDuration,
  fitCandidatesToTarget,
  resolveCandidateOverlaps,
} from './highlightPolicy';
import { generateEditSeedPool, type EditSeedId } from './seedPoolGenerator';

/**
 * Automated Signature-Based Moment Clustering & Final Cut Director.
 *
 * Replaces manual 16-candidate curation with an automated multi-feature clustering pipeline:
 * 1. Extracts a 5D normalized signature vector per candidate:
 *    [energyDb, hookStrength, payoffStrength, reactionStrength, temporalPosition]
 * 2. Clusters all candidates via deterministic farthest-first / k-means clustering
 *    (k = clamp(round(sqrt(N / 2)), 2, 4)) to identify distinct highlight archetypes
 *    (Peak Action Climax, Opening Hook, Vocal Reaction Burst, Story / Setup).
 * 3. Grades every candidate by preset-weighted signature strength + cluster cohesion bonus.
 * 4. Automatically merges adjacent high-action bursts (gap <= 3.5s) into seamless sequences
 *    so multi-kill chains or combo plays don't get awkwardly chopped in half.
 * 5. Selects a diverse cross-cluster Final Cut combination, evaluates all seed-pool cuts
 *    (Hook-First, High-Energy, Balanced, Alternate Takes), assigns narrative arc roles,
 *    auto-selects transitions + intro/outro slates, and exposes 1-click cycling across
 *    ranked cluster assemblies ("Auto-Cut Again").
 */

export interface CandidateSignature {
  candidateId: string;
  energy: number; // 0..1
  hook: number; // 0..1
  payoff: number; // 0..1
  reaction: number; // 0..1
  temporal: number; // 0..1
  grade: number; // 0..100
}

export interface ClusterAssemblyOption {
  seedId: EditSeedId;
  title: string;
  grade: number;
  rationale: string;
  recommendedTransition: Exclude<ExportTransitionStyle, 'auto'>;
  selectedCandidates: ClipCandidate[];
  totalDurationSec: number;
}

export interface ClusterDirectorResult {
  candidates: ClipCandidate[];
  selectedCandidates: ClipCandidate[];
  plan: DirectorPlanSummary;
  assemblies: ClusterAssemblyOption[];
  signatures: CandidateSignature[];
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, Number.isFinite(v) ? v : 0));
}

export function extractCandidateSignature(
  cand: ClipCandidate,
  sourceDurationSec: number,
  preset: PresetConfig
): CandidateSignature {
  const energy = clamp01((cand.loudness_db + 42) / 38);
  const hook = clamp01(cand.hook_strength);
  const payoff = clamp01(cand.payoff_strength);
  const reaction = clamp01(cand.reaction_strength);
  const temporal = clamp01(cand.start_sec / Math.max(1, sourceDurationSec));

  const sw = preset.scoring_weights;
  const sigW = preset.signal_weights;
  const weightSum = Math.max(
    0.01,
    sw.hook_strength + sw.payoff_strength + sw.reaction_strength + sigW.loudness_spike
  );

  const weightedFeature =
    (hook * sw.hook_strength +
      payoff * sw.payoff_strength +
      reaction * sw.reaction_strength +
      energy * sigW.loudness_spike) /
    weightSum;

  // Blend normalized base score (0..1) with preset-weighted multi-signal signature
  // Plus visual motion, dialogue hook/density (balanced, not sole determinator), and AFK/repetition penalties
  const baseNorm = clamp01(cand.score / 100);
  const visualMotion = typeof cand.visual_motion_score === 'number' ? clamp01(cand.visual_motion_score) : 0.55;
  const dialogueSignal =
    typeof cand.dialogue_density === 'number' || typeof cand.dialogue_hook_score === 'number'
      ? clamp01((cand.dialogue_density ?? 0) * 0.45 + (cand.dialogue_hook_score ?? 0) * 0.55)
      : null;

  const afkPenalty = typeof cand.afk_score === 'number' ? clamp01(cand.afk_score) * 42 : 0;
  const repPenalty = typeof cand.repetition_score === 'number' ? clamp01(cand.repetition_score) * 24 : 0;

  let blendedNorm = baseNorm * 0.42 + weightedFeature * 0.44 + visualMotion * 0.14;
  if (dialogueSignal !== null) {
    // Dialogue enriches the cluster grade as a weighted narrative signal (~16% influence, never overriding strong gameplay action)
    const speechBoostWeight = Math.min(0.22, Math.max(0.1, sigW.speech_density * 0.14));
    blendedNorm = blendedNorm * (1 - speechBoostWeight) + dialogueSignal * speechBoostWeight;
  }

  const rawGrade = blendedNorm * 100 - afkPenalty - repPenalty;
  const grade = Number(Math.min(99.5, Math.max(8, rawGrade)).toFixed(1));

  return {
    candidateId: cand.id,
    energy: Number(energy.toFixed(3)),
    hook: Number(hook.toFixed(3)),
    payoff: Number(payoff.toFixed(3)),
    reaction: Number(reaction.toFixed(3)),
    temporal: Number(temporal.toFixed(3)),
    grade,
  };
}

function sigDistanceSq(a: number[], b: number[]): number {
  // Feature weights: energy/hook/payoff/reaction dominate, temporal gently separates acts
  const weights = [1.3, 1.15, 1.1, 1.15, 0.45];
  let sum = 0;
  for (let i = 0; i < 5; i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    sum += d * d * weights[i];
  }
  return sum;
}

function classifyClusterLabel(centroid: number[], clusterIdx: number): string {
  const [energy, hook, payoff, reaction] = centroid;
  if (energy >= 0.72 && payoff >= 0.62) return 'Peak Action Climax';
  if (hook >= 0.72 && hook >= reaction) return 'High-Impact Hook';
  if (reaction >= 0.68) return 'Reaction & Energy Burst';
  if (payoff >= 0.62) return 'Key Play & Payoff';
  const fallbacks = ['Core Highlight Cluster', 'Momentum Sequence', 'Story & Setup Beat', 'Alternate Moments'];
  return fallbacks[clusterIdx % fallbacks.length];
}

/**
 * Deterministic k-means clustering over 5D highlight signatures.
 * No randomness — uses farthest-first initialization starting from the highest-grade candidate.
 */
export function clusterCandidateSignatures(
  candidates: ClipCandidate[],
  signatures: CandidateSignature[]
): {
  assignments: Map<string, { clusterId: number; label: string; bonus: number }>;
  clusters: ClusterSummary[];
} {
  if (candidates.length === 0) {
    return { assignments: new Map(), clusters: [] };
  }

  const sigById = new Map(signatures.map((s) => [s.candidateId, s]));
  const vectors = candidates.map((c) => {
    const s = sigById.get(c.id)!;
    return {
      id: c.id,
      cand: c,
      sig: s,
      vec: [s.energy, s.hook, s.payoff, s.reaction, s.temporal],
    };
  });

  const k = Math.max(1, Math.min(4, Math.min(vectors.length, Math.round(Math.sqrt(vectors.length / 2)) || 1)));

  // Farthest-first deterministic seeding starting from highest-grade candidate
  const sortedByGrade = [...vectors].sort((a, b) => b.sig.grade - a.sig.grade);
  const centroids: number[][] = [[...sortedByGrade[0].vec]];

  while (centroids.length < k) {
    let farthestVec: number[] | null = null;
    let maxMinDist = -1;
    for (const item of vectors) {
      let minDist = Infinity;
      for (const c of centroids) {
        const d = sigDistanceSq(item.vec, c);
        if (d < minDist) minDist = d;
      }
      if (minDist > maxMinDist) {
        maxMinDist = minDist;
        farthestVec = item.vec;
      }
    }
    if (!farthestVec) break;
    centroids.push([...farthestVec]);
  }

  const clusterIndex = new Array<number>(vectors.length).fill(0);

  // 8 deterministic Lloyd iterations (converges cleanly for N <= 30)
  for (let iter = 0; iter < 8; iter++) {
    let changed = false;
    for (let i = 0; i < vectors.length; i++) {
      let bestC = 0;
      let bestDist = Infinity;
      for (let c = 0; c < centroids.length; c++) {
        const d = sigDistanceSq(vectors[i].vec, centroids[c]);
        if (d < bestDist) {
          bestDist = d;
          bestC = c;
        }
      }
      if (clusterIndex[i] !== bestC) {
        clusterIndex[i] = bestC;
        changed = true;
      }
    }
    if (!changed) break;

    // Recompute centroids
    for (let c = 0; c < centroids.length; c++) {
      const members = vectors.filter((_, idx) => clusterIndex[idx] === c);
      if (members.length === 0) continue;
      const next = [0, 0, 0, 0, 0];
      for (const m of members) {
        for (let d = 0; d < 5; d++) next[d] += m.vec[d] / members.length;
      }
      centroids[c] = next;
    }
  }

  // Compute cluster summaries ranked by average signature grade
  const rawClusters: Array<ClusterSummary & { rawIndex: number; memberIds: string[] }> = [];
  for (let c = 0; c < centroids.length; c++) {
    const members = vectors.filter((_, idx) => clusterIndex[idx] === c);
    if (members.length === 0) continue;
    const avgGrade = Number(
      (members.reduce((sum, m) => sum + m.sig.grade, 0) / members.length).toFixed(1)
    );
    const peakLoudnessDb = Number(
      Math.max(...members.map((m) => m.cand.loudness_db)).toFixed(1)
    );
    rawClusters.push({
      rawIndex: c,
      clusterId: c,
      label: classifyClusterLabel(centroids[c], c),
      memberCount: members.length,
      selectedCount: 0,
      avgGrade,
      peakLoudnessDb,
      centroidEnergy: Number(centroids[c][0].toFixed(2)),
      centroidHook: Number(centroids[c][1].toFixed(2)),
      centroidReaction: Number(centroids[c][3].toFixed(2)),
      memberIds: members.map((m) => m.id),
    });
  }

  rawClusters.sort((a, b) => b.avgGrade - a.avgGrade);

  // Deduplicate identical cluster labels with subtle numbering if needed
  const labelCounts = new Map<string, number>();
  const clusters: ClusterSummary[] = [];
  const assignments = new Map<string, { clusterId: number; label: string; bonus: number }>();

  rawClusters.forEach((rc, rankedIdx) => {
    const seen = labelCounts.get(rc.label) ?? 0;
    labelCounts.set(rc.label, seen + 1);
    const finalLabel = seen > 0 ? `${rc.label} #${seen + 1}` : rc.label;

    // Top-ranked clusters with >= 2 corroborating moments get a cohesion bonus
    const cohesionBonus = rankedIdx === 0 ? 4.0 : rankedIdx === 1 ? 2.0 : 0;
    const densityBonus = rc.memberCount >= 2 ? 1.5 : 0;

    for (const id of rc.memberIds) {
      assignments.set(id, {
        clusterId: rankedIdx,
        label: finalLabel,
        bonus: cohesionBonus + densityBonus,
      });
    }

    clusters.push({
      clusterId: rankedIdx,
      label: finalLabel,
      memberCount: rc.memberCount,
      selectedCount: 0,
      avgGrade: rc.avgGrade,
      peakLoudnessDb: rc.peakLoudnessDb,
      centroidEnergy: rc.centroidEnergy,
      centroidHook: rc.centroidHook,
      centroidReaction: rc.centroidReaction,
    });
  });

  return { assignments, clusters };
}

/**
 * Automatically merges adjacent high-action bursts (gap <= maxGapSec) into seamless continuous sequences,
 * capped by maxMergedDurationSec so combos / multi-kills stay intact without bloating the reel.
 */
export function mergeAdjacentBurstClips(
  clips: ClipCandidate[],
  sourceDurationSec: number,
  maxGapSec: number = 3.5,
  maxMergedDurationSec: number = 28
): { clips: ClipCandidate[]; mergedCount: number } {
  if (clips.length <= 1) return { clips, mergedCount: 0 };

  const chrono = [...clips].sort((a, b) => a.start_sec - b.start_sec);
  const merged: ClipCandidate[] = [{ ...chrono[0] }];
  let mergedCount = 0;

  for (let i = 1; i < chrono.length; i++) {
    const prev = merged[merged.length - 1];
    const cur = chrono[i];
    const gap = cur.start_sec - prev.end_sec;
    const combinedLen = cur.end_sec - prev.start_sec;
    const sameClusterOrHot =
      prev.cluster_id === cur.cluster_id || (prev.score >= 82 && cur.score >= 82);

    if (gap <= maxGapSec && combinedLen <= maxMergedDurationSec && sameClusterOrHot) {
      const nextEnd = Math.min(sourceDurationSec, Math.max(prev.end_sec, cur.end_sec));
      const nextDur = Number(Math.max(MIN_FIT_CUT_SEC, nextEnd - prev.start_sec).toFixed(2));
      merged[merged.length - 1] = {
        ...prev,
        end_sec: Number(nextEnd.toFixed(2)),
        duration_sec: nextDur,
        score: Number(Math.max(prev.score, cur.score).toFixed(1)),
        signature_grade: Number(
          Math.max(prev.signature_grade ?? prev.score, cur.signature_grade ?? cur.score).toFixed(1)
        ),
        loudness_db: Number(Math.max(prev.loudness_db, cur.loudness_db).toFixed(1)),
        tags: Array.from(new Set([...prev.tags, 'burst-merged'])),
      };
      mergedCount++;
    } else {
      merged.push({ ...cur });
    }
  }

  return { clips: merged, mergedCount };
}

function assignNarrativeRolesAndTransitions(
  orderedClips: ClipCandidate[],
  defaultTransition: Exclude<ExportTransitionStyle, 'auto'>,
  isFastPaced: boolean
): ClipCandidate[] {
  if (orderedClips.length === 0) return [];
  const highestEnergyIdx = orderedClips.reduce(
    (bestIdx, c, idx, arr) =>
      (c.signature_grade ?? c.score) > (arr[bestIdx].signature_grade ?? arr[bestIdx].score)
        ? idx
        : bestIdx,
    0
  );

  return orderedClips.map((clip, idx) => {
    let role: NarrativeArcRole = 'rising_action';
    if (idx === 0) {
      role = 'hook_intro';
    } else if (idx === orderedClips.length - 1) {
      role = 'outro_payoff';
    } else if (idx === highestEnergyIdx) {
      role = 'climax';
    }

    let transitionIn: Exclude<ExportTransitionStyle, 'auto'> = defaultTransition;
    if (idx === 0) {
      transitionIn = 'crossfade';
    } else if (role === 'climax') {
      transitionIn = isFastPaced ? 'flash_cut' : 'dip_to_black';
    } else if (role === 'outro_payoff') {
      transitionIn = 'crossfade';
    }

    return {
      ...clip,
      status: 'selected' as const,
      arc_role: role,
      transition_in: transitionIn,
    };
  });
}

function scoreAssemblyOption(
  clips: ClipCandidate[],
  targetDurationSec: number,
  seedId: EditSeedId,
  isFastPaced: boolean
): number {
  if (clips.length === 0) return 0;
  const avgGrade =
    clips.reduce((sum, c) => sum + (c.signature_grade ?? c.score), 0) / clips.length;

  // Cluster diversity reward (prefer multi-cluster coverage over picking clones from 1 cluster)
  const uniqueClusters = new Set(clips.map((c) => c.cluster_id ?? 0)).size;
  const diversityBonus = Math.min(8, uniqueClusters * 2.5);

  // Opening hook punchiness (strong opener drives retention!)
  const openerHook = (clips[0].hook_strength ?? 0.5) * 8;

  // Target duration alignment penalty
  const totalDur = computeTotalDuration(clips);
  const durDeltaRatio = Math.abs(totalDur - targetDurationSec) / Math.max(10, targetDurationSec);
  const pacingPenalty = Math.min(12, durDeltaRatio * 14);

  // Preset-style seed affinity
  let styleBonus = 0;
  if (isFastPaced && (seedId === 'high_energy' || seedId === 'hook_first')) styleBonus = 3.5;
  if (!isFastPaced && (seedId === 'hook_first' || seedId === 'balanced')) styleBonus = 2.5;

  return Number(
    Math.min(99, Math.max(25, avgGrade * 0.82 + diversityBonus + openerHook + styleBonus - pacingPenalty)).toFixed(1)
  );
}

/**
 * Main Automated Cluster Director entry point.
 * Grades & clusters ALL candidates, merges adjacent bursts, ranks all seed assemblies,
 * and picks the winning Final Cut automatically (with 1-click `pickOffset` cycling).
 */
export function runClusterDirector(params: {
  candidates: ClipCandidate[];
  sourceName: string;
  sourceDurationSec: number;
  preset: PresetConfig;
  targetDurationSec?: number;
  pickOffset?: number;
  aiIntroTitle?: string;
  aiOutroTitle?: string;
  aiRecommendedSeed?: EditSeedId;
  aiRecommendedTransition?: ExportTransitionStyle;
  selectionMode?: 'auto_cluster' | 'ai_cluster';
  afkWindowsCount?: number;
  afkSecondsFiltered?: number;
  personaId?: string;
  personaName?: string;
  directorReport?: string;
}): ClusterDirectorResult {
  const {
    candidates,
    sourceName,
    sourceDurationSec,
    preset,
    pickOffset = 0,
    aiIntroTitle,
    aiOutroTitle,
    aiRecommendedSeed,
    aiRecommendedTransition,
    selectionMode = 'auto_cluster',
    afkWindowsCount = 0,
    afkSecondsFiltered = 0,
    personaId,
    personaName,
    directorReport,
  } = params;

  const isFastPaced = preset.cutting_rules.pacing_profile === 'fast_paced';
  const defaultTarget =
    params.targetDurationSec ??
    Math.min(Math.max(25, Math.round(sourceDurationSec * 0.35)), isFastPaced ? 55 : 75);

  if (candidates.length === 0) {
    return {
      candidates: [],
      selectedCandidates: [],
      assemblies: [],
      signatures: [],
      plan: {
        pickIndex: 0,
        totalPicks: 0,
        winningSeedId: 'hook_first',
        winningTitle: 'No Highlights Found',
        overallGrade: 0,
        rationale: 'Load a video file to run automated signature clustering.',
        mergedBurstCount: 0,
        selectedCount: 0,
        totalCandidatesEvaluated: 0,
        targetDurationSec: defaultTarget,
        actualDurationSec: 0,
        recommendedTransition: 'crossfade',
        introTitle: sourceName.replace(/\.[^.]+$/, ''),
        introSubtitle: 'Auto-Cut Highlight Reel',
        outroTitle: 'Thanks for Watching',
        outroSubtitle: preset.display_name,
        clusters: [],
        selectionMode,
        personaId,
        personaName,
        directorReport,
      },
    };
  }

  // Step 1: Extract 5D signatures & run deterministic k-means clustering across ALL candidates
  const signatures = candidates.map((c) =>
    extractCandidateSignature(c, sourceDurationSec, preset)
  );
  const { assignments, clusters } = clusterCandidateSignatures(candidates, signatures);
  const sigById = new Map(signatures.map((s) => [s.candidateId, s]));

  // Attach cluster ID, label, and boosted signature_grade onto every candidate
  const annotated: ClipCandidate[] = candidates.map((c) => {
    const sig = sigById.get(c.id)!;
    const cl = assignments.get(c.id);
    const finalGrade = Number(Math.min(99.5, sig.grade + (cl?.bonus ?? 0)).toFixed(1));
    return {
      ...c,
      cluster_id: cl?.clusterId ?? 0,
      cluster_label: cl?.label ?? 'Core Highlight',
      signature_grade: finalGrade,
      score: Number(((c.score * 0.45 + finalGrade * 0.55)).toFixed(1)),
    };
  });

  // Step 2: Cross-Cluster Diversity Selection (pick best moments across clusters without flooding 16 clips)
  const idealClipCount = Math.max(
    1,
    Math.min(annotated.length, isFastPaced ? 6 : 5, Math.max(3, Math.round(defaultTarget / 14)))
  );

  // Round-robin pick the top-graded member from each cluster, then fill remaining slots by highest grade
  const byCluster = new Map<number, ClipCandidate[]>();
  for (const c of annotated) {
    const cid = c.cluster_id ?? 0;
    const list = byCluster.get(cid) ?? [];
    list.push(c);
    byCluster.set(cid, list);
  }
  byCluster.forEach((list) =>
    list.sort((a, b) => (b.signature_grade ?? b.score) - (a.signature_grade ?? a.score))
  );

  const pickedIds = new Set<string>();
  const usedSceneGroups = new Set<number>();
  const clusterKeys = Array.from(byCluster.keys()).sort((a, b) => a - b);

  // Check whether non-AFK candidates exist so high-AFK idle stretches are strictly excluded
  const hasActiveNonAfk = annotated.some((c) => (c.afk_score ?? 0) < 0.7);
  const isCandidateEligible = (c: ClipCandidate, enforceUniqueScene: boolean): boolean => {
    if (hasActiveNonAfk && (c.afk_score ?? 0) >= 0.7) return false;
    if (
      enforceUniqueScene &&
      typeof c.scene_group_id === 'number' &&
      c.scene_group_id > 0 &&
      usedSceneGroups.has(c.scene_group_id)
    ) {
      return false;
    }
    return true;
  };
  const acceptCandidate = (c: ClipCandidate) => {
    pickedIds.add(c.id);
    if (typeof c.scene_group_id === 'number' && c.scene_group_id > 0) {
      usedSceneGroups.add(c.scene_group_id);
    }
  };

  // Take 1 top non-AFK, visually unique clip from each signature cluster first for narrative diversity
  for (const cid of clusterKeys) {
    if (pickedIds.size >= idealClipCount) break;
    const list = byCluster.get(cid) ?? [];
    const topUnique = list.find((c) => isCandidateEligible(c, true));
    if (topUnique) acceptCandidate(topUnique);
  }

  // Fill remaining slots with globally highest signature-graded non-AFK, visually unique candidates
  const rankedGlobal = [...annotated].sort(
    (a, b) => (b.signature_grade ?? b.score) - (a.signature_grade ?? a.score)
  );
  for (const cand of rankedGlobal) {
    if (pickedIds.size >= idealClipCount) break;
    if (pickedIds.has(cand.id)) continue;
    if (isCandidateEligible(cand, true)) {
      acceptCandidate(cand);
    }
  }

  // Safety fallback if strict scene-group deduplication left 0 clips
  if (pickedIds.size === 0 && rankedGlobal.length > 0) {
    acceptCandidate(rankedGlobal[0]);
  }

  // Step 3: Merge adjacent action bursts among picked moments + ensure zero overlaps
  const rawPicked = annotated.filter((c) => pickedIds.has(c.id));
  const burstResult = mergeAdjacentBurstClips(rawPicked, sourceDurationSec, 3.5, 28);
  const cleanPicked = resolveCandidateOverlaps(burstResult.clips, sourceDurationSec);
  const fittedBase = fitCandidatesToTarget(
    cleanPicked,
    defaultTarget,
    sourceDurationSec,
    isFastPaced
  );

  // Reconstruct full pool with fitted base selected so seedPoolGenerator can synthesize all 4 cuts
  const fittedBaseIds = new Set(fittedBase.items.map((c) => c.id));
  const poolForSeeds: ClipCandidate[] = [
    ...fittedBase.items.map((c) => ({ ...c, status: 'selected' as const })),
    ...annotated
      .filter((c) => !fittedBaseIds.has(c.id))
      .map((c) => ({ ...c, status: 'capped_by_test_mode' as const })),
  ];

  // Step 4: Generate & Grade all Seed-Pool Cluster Assemblies
  const seeds = generateEditSeedPool(poolForSeeds, sourceDurationSec);
  const defaultTransitionForPreset: Exclude<ExportTransitionStyle, 'auto'> =
    aiRecommendedTransition && aiRecommendedTransition !== 'auto'
      ? aiRecommendedTransition
      : isFastPaced
      ? 'flash_cut'
      : preset.cutting_rules.pacing_profile === 'story_rpg'
      ? 'dip_to_black'
      : 'crossfade';

  const assemblies: ClusterAssemblyOption[] = seeds.map((seed) => {
    const cleanSeedCuts = resolveCandidateOverlaps(seed.candidates, sourceDurationSec);
    // Preserve seed narrative ordering (e.g. Hook-First puts climax at index 0!)
    const cleanById = new Map(cleanSeedCuts.map((c) => [c.id, c]));
    const orderedSeedCuts = seed.candidates
      .map((c) => cleanById.get(c.id))
      .filter((c): c is ClipCandidate => Boolean(c));

    const transitionStyle: Exclude<ExportTransitionStyle, 'auto'> =
      seed.id === 'high_energy'
        ? 'flash_cut'
        : seed.id === 'hook_first'
        ? isFastPaced
          ? 'flash_cut'
          : 'crossfade'
        : defaultTransitionForPreset;

    const annotatedOrdered = assignNarrativeRolesAndTransitions(
      orderedSeedCuts,
      transitionStyle,
      isFastPaced
    );
    let grade = scoreAssemblyOption(annotatedOrdered, defaultTarget, seed.id, isFastPaced);
    if (aiRecommendedSeed && seed.id === aiRecommendedSeed) {
      grade = Number(Math.min(99.5, grade + 3.5).toFixed(1));
    }

    const titleMap: Record<EditSeedId, string> = {
      hook_first: 'Hook-First Climax Cut',
      high_energy: 'High-Energy Action Montage',
      balanced: 'Balanced Story Arc Cut',
      alternate_takes: 'Alternate Highlights Cut',
    };

    const rationaleMap: Record<EditSeedId, string> = {
      hook_first: `Opens immediately with your top-graded moment (${annotatedOrdered[0]?.cluster_label ?? 'Peak Action'}), then builds across ${clusters.length} signature cluster${clusters.length === 1 ? '' : 's'}.`,
      high_energy: `Compresses the highest-energy spikes across ${clusters.length} cluster${clusters.length === 1 ? '' : 's'} into fast-paced cuts with punchy flash transitions.`,
      balanced: `Preserves chronological momentum across ${clusters.length} signature cluster${clusters.length === 1 ? '' : 's'} with smooth crossfades.`,
      alternate_takes: `Explores runner-up cluster moments and alternate framing angles for a fresh variation.`,
    };

    return {
      seedId: seed.id,
      title: titleMap[seed.id],
      grade,
      rationale: rationaleMap[seed.id],
      recommendedTransition: transitionStyle,
      selectedCandidates: annotatedOrdered,
      totalDurationSec: computeTotalDuration(annotatedOrdered),
    };
  });

  // Sort assemblies best-first so pickOffset=0 is ALWAYS the #1 highest-graded automated pick
  assemblies.sort((a, b) => b.grade - a.grade);

  const safePickIndex =
    assemblies.length > 0 ? ((pickOffset % assemblies.length) + assemblies.length) % assemblies.length : 0;
  const winner = assemblies[safePickIndex] ?? {
    seedId: 'balanced' as EditSeedId,
    title: 'Auto Highlight Cut',
    grade: 80,
    rationale: 'Selected highest-graded highlight sequence.',
    recommendedTransition: 'crossfade' as const,
    selectedCandidates: assignNarrativeRolesAndTransitions(fittedBase.items, 'crossfade', isFastPaced),
    totalDurationSec: fittedBase.totalDurationSec,
  };

  const winningIds = new Set(winner.selectedCandidates.map((c) => c.id));
  const remainingCandidates = annotated
    .filter((c) => !winningIds.has(c.id))
    .map((c) => ({ ...c, status: 'capped_by_test_mode' as const }));

  const finalCandidates: ClipCandidate[] = [...winner.selectedCandidates, ...remainingCandidates];

  // Update selectedCount per cluster summary
  const updatedClusters = clusters.map((cl) => ({
    ...cl,
    selectedCount: winner.selectedCandidates.filter((c) => c.cluster_id === cl.clusterId).length,
  }));

  const cleanSourceTitle = sourceName
    .replace(/\.[^.]+$/, '')
    .replace(/[_-]+/g, ' ')
    .trim()
    .slice(0, 42);
  const topClipFamily = winner.selectedCandidates[0]?.narrative_primary_family ?? 'Best Moments';

  const repetitiveFilteredCount = remainingCandidates.filter(
    (c) => (c.repetition_score ?? 0) >= 0.45 || c.tags.includes('repetitive-scene')
  ).length;
  const afkCandidatesDurationSec = remainingCandidates
    .filter((c) => (c.afk_score ?? 0) >= 0.65 || c.tags.includes('afk-idle'))
    .reduce((sum, c) => sum + c.duration_sec, 0);
  const dialogueAnalyzedCount = annotated.filter(
    (c) => typeof c.spoken_excerpt === 'string' && c.spoken_excerpt.trim().length > 0
  ).length;

  const plan: DirectorPlanSummary = {
    pickIndex: safePickIndex,
    totalPicks: Math.max(1, assemblies.length),
    winningSeedId: winner.seedId,
    winningTitle: winner.title,
    overallGrade: winner.grade,
    rationale: winner.rationale,
    mergedBurstCount: burstResult.mergedCount,
    selectedCount: winner.selectedCandidates.length,
    totalCandidatesEvaluated: candidates.length,
    targetDurationSec: defaultTarget,
    actualDurationSec: winner.totalDurationSec,
    recommendedTransition: winner.recommendedTransition,
    introTitle: aiIntroTitle?.trim() || `${topClipFamily.toUpperCase()}`,
    introSubtitle: `${cleanSourceTitle || 'Highlight Reel'} · ${winner.selectedCandidates.length} Cuts`,
    outroTitle: aiOutroTitle?.trim() || 'FINAL CUT COMPLETE',
    outroSubtitle: `${preset.display_name} · ${winner.totalDurationSec}s Highlight Reel`,
    clusters: updatedClusters,
    selectionMode,
    afkWindowsDetected: afkWindowsCount,
    afkSecondsFiltered: Number(Math.max(afkSecondsFiltered, afkCandidatesDurationSec).toFixed(1)),
    repetitiveScenesFiltered: repetitiveFilteredCount,
    dialogueAnalyzedCount,
    personaId,
    personaName,
    directorReport,
  };

  return {
    candidates: finalCandidates,
    selectedCandidates: winner.selectedCandidates,
    plan,
    assemblies,
    signatures,
  };
}
