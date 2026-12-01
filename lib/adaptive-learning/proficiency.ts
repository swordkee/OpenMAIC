/**
 * Cross-scene adaptive learning — proficiency primitives.
 *
 * This is a standalone, dependency-free extraction of the arithmetic in the
 * PBL v2 adaptive engine
 * (`packages/@openmaic/generation/src/pbl/operations/kernel/proficiency.ts`).
 * It deliberately does NOT import from `lib/pbl/**`: PBL keeps its own
 * session-scoped engine, while this module is the shared, portable core that
 * quiz / chat / PBL can all call without coupling to a PBL branch.
 *
 * Everything here is pure and deterministic. Timestamps are supplied by the
 * caller through `MasterySignal.ts` — no `new Date()` inside this file.
 */

/** Teaching tier. Same three buckets as PBL v2. */
export type Tier = 'beginner' | 'intermediate' | 'advanced';

/** Evidence kinds, kept in lockstep with PBL v2's `ProficiencySignalKind`. */
export type MasterySignalKind =
  | 'outline_keyword'
  | 'prior_scene_difficulty'
  | 'user_bio'
  | 'user_level_explicit'
  | 'quiz_accuracy'
  | 'submission_score'
  | 'task_speed'
  | 'help_request'
  | 'concept_confusion'
  | 'self_correction'
  | 'force_advance'
  | 'closing_check_quality';

/** One piece of evidence folded into the EWMA score.
 *  `direction` ∈ [-1, +1], `weight` ∈ [0, 1]. */
export interface MasterySignal {
  kind: MasterySignalKind;
  direction: number;
  weight: number;
  note?: string;
  /** ISO timestamp supplied by the caller. */
  ts: string;
}

/** Portable mastery state. `score` ∈ [-1, +1]; `confidence` ∈ [0, 1]. */
export interface MasteryState {
  tier: Tier;
  score: number;
  confidence: number;
  signals: MasterySignal[];
  /** ISO timestamp of the last update; `''` for a freshly created state. */
  lastUpdatedAt: string;
}

/** Minimal shape needed by the gating helpers — also accepted by the selector. */
export type MasteryView = Pick<MasteryState, 'tier' | 'score' | 'confidence'>;

// ---------------------------------------------------------------------------
// Tunable constants — grouped so behaviour is auditable in one place.
// ---------------------------------------------------------------------------

/** EWMA decay. Each signal moves the score by `ALPHA * direction * weight`. */
export const EWMA_ALPHA = 0.2;
/** Confidence accrual per unit of signal weight. */
export const CONFIDENCE_GAIN = 0.5;
/** Bound on retained signal history. */
export const MAX_SIGNAL_HISTORY = 50;
/** Confidence floor: no tier promotion below this. */
export const MIN_CONFIDENCE_FOR_PROMOTION = 0.4;
/** Teaching tier when there is no evidence at all. */
export const DEFAULT_TIER: Tier = 'intermediate';

/** Hysteresis: cross the OUTER bound to ENTER a tier, the INNER bound to LEAVE. */
export const TIER_BOUNDS = {
  enterAdvanced: 0.5,
  leaveAdvanced: 0.2,
  enterBeginner: -0.33,
  leaveBeginner: -0.2,
} as const;

export function clamp(x: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, x));
}

/** Map a continuous score to a tier bucket, respecting hysteresis.
 *  An unset tier anchors on `DEFAULT_TIER`. */
export function chooseTier(score: number, currentTier?: Tier | ''): Tier {
  const cur: Tier = currentTier === '' || !currentTier ? DEFAULT_TIER : currentTier;
  if (cur === 'beginner') {
    return score > TIER_BOUNDS.leaveBeginner ? 'intermediate' : 'beginner';
  }
  if (cur === 'advanced') {
    return score < TIER_BOUNDS.leaveAdvanced ? 'intermediate' : 'advanced';
  }
  if (score > TIER_BOUNDS.enterAdvanced) return 'advanced';
  if (score < TIER_BOUNDS.enterBeginner) return 'beginner';
  return 'intermediate';
}

/** Fresh state. Pure — `lastUpdatedAt` is `''` rather than the current time. */
export function createMastery(tier: Tier = DEFAULT_TIER, confidence = 0.1): MasteryState {
  const score = tier === 'advanced' ? 1 : tier === 'beginner' ? -1 : 0;
  return { tier, score, confidence, signals: [], lastUpdatedAt: '' };
}

/** Fold one signal into the EWMA. Does NOT change the tier — callers must go
 *  through `shouldPromote` + `commitPromotion`. Pure. */
export function updateMastery(current: MasteryState, signal: MasterySignal): MasteryState {
  const contribution = signal.direction * signal.weight;
  const newScore = clamp(
    EWMA_ALPHA * contribution + (1 - EWMA_ALPHA) * current.score,
    -1,
    1,
  );
  const newConfidence = clamp(current.confidence + signal.weight * CONFIDENCE_GAIN, 0, 1);
  return {
    ...current,
    score: newScore,
    confidence: newConfidence,
    signals: [...current.signals, signal].slice(-MAX_SIGNAL_HISTORY),
    lastUpdatedAt: signal.ts,
  };
}

/** Static-batch counterpart to `updateMastery`: weighted mean with shrinkage
 *  toward zero when evidence is thin, so one loud signal cannot cross a tier
 *  boundary alone. `SHRINK_K` mirrors the PBL v2 calibration. Pure. */
export function aggregateMastery(signals: MasterySignal[]): MasteryState {
  if (!signals || signals.length === 0) return createMastery();
  const SHRINK_K = 0.7;
  let weightedSum = 0;
  let weightTotal = 0;
  for (const s of signals) {
    weightedSum += s.direction * s.weight;
    weightTotal += s.weight;
  }
  const rawDirection = weightTotal === 0 ? 0 : weightedSum / weightTotal;
  const shrink = weightTotal / (weightTotal + SHRINK_K);
  const score = clamp(rawDirection * shrink, -1, 1);
  return {
    tier: chooseTier(score, DEFAULT_TIER),
    score,
    confidence: clamp(shrink, 0, 1),
    signals: signals.slice(-MAX_SIGNAL_HISTORY),
    lastUpdatedAt: signals[signals.length - 1]?.ts ?? '',
  };
}

export interface PromotionDecision {
  promote: boolean;
  to?: Tier;
  reason: string;
}

/** Decide whether the current score warrants a tier change right now.
 *  The confidence gate is the hard rule: a thin-evidence high score must not
 *  promote the learner. Session-scoped gates (turn cooldown, dynamic-signal
 *  minimum) stay in PBL v2 and are intentionally not part of this package. */
export function shouldPromote(state: MasteryView): PromotionDecision {
  const desired = chooseTier(state.score, state.tier);
  if (desired === state.tier) return { promote: false, reason: 'same tier' };
  if (state.confidence < MIN_CONFIDENCE_FOR_PROMOTION) {
    return { promote: false, reason: 'low confidence' };
  }
  return { promote: true, to: desired, reason: 'crossed bucket boundary' };
}

/** Commit a promotion decision. Pure. */
export function commitPromotion(state: MasteryState, target: Tier): MasteryState {
  return { ...state, tier: target };
}

/** True when the learner is struggling and needs easier / remedial items. */
export function needsRemediation(state: MasteryView): boolean {
  if (state.tier === 'beginner') return true;
  return (
    state.score < TIER_BOUNDS.enterBeginner && state.confidence >= MIN_CONFIDENCE_FOR_PROMOTION
  );
}
