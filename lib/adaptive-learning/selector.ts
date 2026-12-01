/**
 * Cross-scene adaptive learning — deterministic item selector.
 *
 * Ranks a supplied set of candidates (quiz items / concept cards) using only
 * the caller's mastery summary, mistake records and prerequisite graph. It
 * reads no store and calls no model, so the same input always produces the
 * same output — safe to unit-test and to replay across scenes.
 *
 * All scores use the same [-1, +1] scale as `proficiency.ts`.
 */

import {
  MIN_CONFIDENCE_FOR_PROMOTION,
  TIER_BOUNDS,
  clamp,
  needsRemediation,
  type MasteryView,
  type Tier,
} from './proficiency';

/** Per-concept mastery. `score` uses the same [-1, +1] scale as `MasteryState`. */
export interface ConceptMastery {
  conceptId: string;
  score: number;
  confidence: number;
}

export interface MistakeRecord {
  conceptIds: string[];
  count: number;
}

export interface Prerequisite {
  conceptId: string;
  requires: string[];
}

/** A quiz / concept candidate. `difficulty` ∈ [-1, +1]. */
export interface CandidateItem {
  id: string;
  kind: string;
  difficulty: number;
  conceptIds: string[];
}

export interface SelectionInput {
  mastery: MasteryView;
  candidates: CandidateItem[];
  conceptMastery?: ConceptMastery[];
  mistakes?: MistakeRecord[];
  prerequisites?: Prerequisite[];
}

export interface CandidateScoreBreakdown {
  fit: number;
  need: number;
  mistakeBoost: number;
  prerequisitePenalty: number;
  total: number;
}

export interface RankedCandidate {
  item: CandidateItem;
  score: number;
  reasons: string[];
  breakdown: CandidateScoreBreakdown;
}

export interface SelectionResult {
  nextItem: RankedCandidate | null;
  ranked: RankedCandidate[];
  targetDifficulty: number;
  remediation: boolean;
}

const W_FIT = 0.5;
const W_NEED = 0.25;
const W_MISTAKE = 0.25;
const PREREQ_PENALTY_PER_UNMET = 0.5;
const MISTAKE_SATURATION = 3;
const TARGET_STRETCH = 0.1;
const PREREQ_MASTERY_THRESHOLD = TIER_BOUNDS.leaveBeginner;

const TIER_CENTER: Record<Tier, number> = {
  beginner: -0.6,
  intermediate: 0,
  advanced: 0.6,
};

function finite(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

/** Where on the difficulty axis the next item should sit. Remediation pulls
 *  the target toward the beginner band; a confident, non-struggling learner
 *  gets a small upward stretch (zone of proximal development). Pure. */
export function targetDifficulty(mastery: MasteryView): number {
  const remediation = needsRemediation(mastery);
  const base = remediation ? TIER_CENTER.beginner : TIER_CENTER[mastery.tier];
  const stretch =
    !remediation && mastery.confidence >= MIN_CONFIDENCE_FOR_PROMOTION ? TARGET_STRETCH : 0;
  return clamp(base + finite(mastery.score, 0) * 0.25 + stretch, -1, 1);
}

function countMistakes(rows: readonly MistakeRecord[] | undefined): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows ?? []) {
    for (const id of row.conceptIds ?? []) {
      counts.set(id, (counts.get(id) ?? 0) + finite(row.count, 0));
    }
  }
  return counts;
}

/** Score one candidate. Pure and deterministic. */
export function scoreCandidate(
  item: CandidateItem,
  target: number,
  conceptScore: Map<string, number>,
  mistakeCounts: Map<string, number>,
  requiresMap: Map<string, string[]>,
): RankedCandidate {
  const difficulty = finite(item.difficulty, 0);
  const fit = clamp(1 - Math.abs(difficulty - target), 0, 1);

  const conceptIds = Array.isArray(item.conceptIds) ? item.conceptIds : [];
  const needs = conceptIds.map((id) => {
    const score = conceptScore.get(id);
    // Unknown concept: treat as moderate need rather than assuming mastery.
    return score === undefined ? 0.5 : 1 - clamp((score + 1) / 2, 0, 1);
  });
  const need = needs.length === 0 ? 0 : needs.reduce((a, b) => a + b, 0) / needs.length;

  let rawMistakes = 0;
  for (const id of conceptIds) rawMistakes += mistakeCounts.get(id) ?? 0;
  const mistakeBoost = clamp(rawMistakes / MISTAKE_SATURATION, 0, 1);

  let unmet = 0;
  for (const id of conceptIds) {
    for (const req of requiresMap.get(id) ?? []) {
      const reqScore = conceptScore.get(req);
      if (reqScore !== undefined && reqScore < PREREQ_MASTERY_THRESHOLD) unmet += 1;
    }
  }
  const prerequisitePenalty = clamp(unmet * PREREQ_PENALTY_PER_UNMET, 0, 1);

  const total = clamp(
    W_FIT * fit + W_NEED * need + W_MISTAKE * mistakeBoost - prerequisitePenalty,
    -1,
    1,
  );

  const reasons: string[] = [];
  if (fit >= 0.8) reasons.push('difficulty matches the target band');
  if (need >= 0.6) reasons.push('targets a concept with low mastery');
  if (rawMistakes > 0) reasons.push(`targets ${rawMistakes} recorded mistake(s)`);
  if (prerequisitePenalty > 0) reasons.push('has an unmet prerequisite concept');
  if (reasons.length === 0) reasons.push('no strong signal; baseline rank');

  return {
    item,
    score: total,
    reasons,
    breakdown: { fit, need, mistakeBoost, prerequisitePenalty, total },
  };
}

/** Rank candidates and return the best next item. Pure; ties break by id then
 *  by input order, so the result never depends on sort stability. */
export function selectNext(input: SelectionInput): SelectionResult {
  const mastery = input.mastery;
  const target = targetDifficulty(mastery);
  const conceptScore = new Map<string, number>(
    (input.conceptMastery ?? []).map((c) => [c.conceptId, finite(c.score, 0)]),
  );
  const mistakeCounts = countMistakes(input.mistakes);
  const requiresMap = new Map<string, string[]>(
    (input.prerequisites ?? []).map((p) => [p.conceptId, p.requires ?? []]),
  );

  const ranked = (input.candidates ?? [])
    .map((item, index) => ({ index, ranked: scoreCandidate(item, target, conceptScore, mistakeCounts, requiresMap) }))
    .sort((a, b) => {
      if (b.ranked.score !== a.ranked.score) return b.ranked.score - a.ranked.score;
      const byId = String(a.ranked.item.id).localeCompare(String(b.ranked.item.id));
      return byId !== 0 ? byId : a.index - b.index;
    })
    .map((entry) => entry.ranked);

  return {
    nextItem: ranked[0] ?? null,
    ranked,
    targetDifficulty: target,
    remediation: needsRemediation(mastery),
  };
}
