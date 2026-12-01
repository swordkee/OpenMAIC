/**
 * P0-2 review scheduler: which mistakes come back, and in what order.
 *
 * Pure functions over records only -- no clock reads, no database, no I/O. The
 * route loads the owner's open mistakes and calls {@link planReview}; tests
 * call the same functions with a fixed `now` and can therefore lock the
 * ordering down exactly.
 *
 * The interval scheme is SM-2's shape without its ease-factor state machine,
 * which is all a first pass needs: an unreviewed mistake is due at once, then
 * 1, 3, 7, 14 and 30 days after each successful review, and stays at 30 for
 * later ones. Wrong answers reset the record (`recordReview` counts the
 * attempt; a caller that wants a hard reset re-appends the mistake), which is
 * deliberate: the interval only advances on spacing, the mastery rule decides
 * when the item leaves the bank (`MISTAKE_MASTERY_REVIEWS`).
 */
import type { Mistake } from './model';

export const DAY_MS = 86_400_000;

/** Days until the next review, indexed by `reviewCount` (last entry repeats). */
export const REVIEW_INTERVAL_DAYS = [0, 1, 3, 7, 14, 30] as const;

export const REVIEW_PLAN_LIMIT_DEFAULT = 10;
export const REVIEW_PLAN_LIMIT_MAX = 50;

export function reviewIntervalDays(reviewCount: number): number {
  const index = Math.min(
    Math.max(0, Math.floor(Number.isFinite(reviewCount) ? reviewCount : 0)),
    REVIEW_INTERVAL_DAYS.length - 1,
  );
  return REVIEW_INTERVAL_DAYS[index];
}

/** When the mistake is next due, in epoch milliseconds. */
export function nextReviewAt(
  mistake: Pick<Mistake, 'reviewCount' | 'lastReviewedAt' | 'createdAt'>,
): number {
  const base = mistake.lastReviewedAt ?? mistake.createdAt;
  return base + reviewIntervalDays(mistake.reviewCount) * DAY_MS;
}

/**
 * How often each error tag occurs across the given mistakes. A mistake's tags
 * are already deduped on write, so a tag counts once per mistake.
 */
export function errorTagFrequency(mistakes: readonly Mistake[]): Map<string, number> {
  const frequency = new Map<string, number>();
  for (const mistake of mistakes) {
    for (const tag of mistake.errorTags) {
      frequency.set(tag, (frequency.get(tag) ?? 0) + 1);
    }
  }
  return frequency;
}

/** Tag counts, most frequent first, for a quiz prompt or a UI summary. */
export function summarizeErrorTags(mistakes: readonly Mistake[]): { tag: string; count: number }[] {
  return [...errorTagFrequency(mistakes).entries()]
    .map(([tag, count]) => ({ tag, count }))
    .sort((a, b) => b.count - a.count || a.tag.localeCompare(b.tag));
}

/** What the review surface hands to quiz generation: one practice question. */
export interface ReviewCandidate {
  mistakeId: string;
  ownerId: string;
  learnerKey: string;
  stageId: string;
  sceneId: string;
  conceptIds: string[];
  question: string;
  standardAnswer: string;
  errorTags: string[];
  difficulty: number | null;
  reviewCount: number;
  /** Epoch ms the item became due. */
  dueAt: number;
  /** Whole days past due (0 when due today). */
  overdueDays: number;
  /** Sum of this item's error-tag frequencies in the scanned set. */
  errorWeight: number;
  /** Higher first. See {@link planReview}. */
  priority: number;
}

export interface ReviewPlanOptions {
  /** The planner's clock. Defaults to `Date.now()` -- pass it in tests. */
  now?: number;
  /** How many candidates to return (1..50). */
  limit?: number;
  /**
   * At most this many candidates per concept id (0/undefined = no cap).
   * A candidate is skipped once ANY of its concepts reached the cap, which
   * keeps a single weak concept from filling the whole session.
   */
  maxPerConcept?: number;
}

export interface ReviewPlan {
  generatedAt: number;
  /** How many open mistakes the plan considered. */
  scanned: number;
  /** How many were due (before `limit`). */
  due: number;
  candidates: ReviewCandidate[];
}

/**
 * Select the due mistakes and order them.
 *
 * Ordering, in one line: `errorWeight * 100 + min(overdueDays, 30) * 3 +
 * (difficulty ?? 3)`, descending, then earlier `dueAt`, then id. Error-tag
 * frequency dominates, the review interval breaks ties, and difficulty is a
 * third-order nudge. Every term is integer arithmetic with no clock reads
 * beyond `now`, so a test can pin the exact order.
 */
export function planReview(
  mistakes: readonly Mistake[],
  options: ReviewPlanOptions = {},
): ReviewPlan {
  const now = options.now ?? Date.now();
  const limit = Math.min(
    Math.max(1, Math.floor(options.limit ?? REVIEW_PLAN_LIMIT_DEFAULT)),
    REVIEW_PLAN_LIMIT_MAX,
  );
  const perConcept = Math.max(0, Math.floor(options.maxPerConcept ?? 0));
  const open = mistakes.filter((mistake) => !mistake.archived);
  const frequency = errorTagFrequency(open);

  const scored: ReviewCandidate[] = [];
  for (const mistake of open) {
    const dueAt = nextReviewAt(mistake);
    if (dueAt > now) continue;
    const overdueDays = Math.floor((now - dueAt) / DAY_MS);
    const errorWeight = mistake.errorTags.reduce((sum, tag) => sum + (frequency.get(tag) ?? 0), 0);
    const difficulty = mistake.difficulty ?? 3;
    scored.push({
      mistakeId: mistake.id,
      ownerId: mistake.ownerId,
      learnerKey: mistake.learnerKey,
      stageId: mistake.stageId,
      sceneId: mistake.sceneId,
      conceptIds: [...mistake.conceptIds],
      question: mistake.question,
      standardAnswer: mistake.standardAnswer,
      errorTags: [...mistake.errorTags],
      difficulty: mistake.difficulty,
      reviewCount: mistake.reviewCount,
      dueAt,
      overdueDays,
      errorWeight,
      priority: errorWeight * 100 + Math.min(overdueDays, 30) * 3 + difficulty,
    });
  }

  scored.sort(
    (a, b) =>
      b.priority - a.priority || a.dueAt - b.dueAt || a.mistakeId.localeCompare(b.mistakeId),
  );

  const perConceptCount = new Map<string, number>();
  const candidates: ReviewCandidate[] = [];
  for (const candidate of scored) {
    if (candidates.length >= limit) break;
    if (perConcept > 0) {
      const blocked = candidate.conceptIds.some(
        (conceptId) => (perConceptCount.get(conceptId) ?? 0) >= perConcept,
      );
      if (blocked) continue;
      for (const conceptId of candidate.conceptIds) {
        perConceptCount.set(conceptId, (perConceptCount.get(conceptId) ?? 0) + 1);
      }
    }
    candidates.push(candidate);
  }

  return { generatedAt: now, scanned: open.length, due: scored.length, candidates };
}

/**
 * The object quiz generation consumes. Stable keys, no internal ids a solver
 * could use to look the answer up from the wrong scope: `mistakeId` is there
 * so the answer can be attributed back on `POST /api/mistakes/review`.
 */
export interface ReviewTask {
  kind: 'mistake-review';
  mistakeId: string;
  learnerKey: string;
  stageId: string;
  sceneId: string;
  conceptIds: string[];
  question: string;
  standardAnswer: string;
  errorTags: string[];
  difficulty: number | null;
  reviewCount: number;
  priority: number;
}

export function toReviewTask(candidate: ReviewCandidate): ReviewTask {
  return {
    kind: 'mistake-review',
    mistakeId: candidate.mistakeId,
    learnerKey: candidate.learnerKey,
    stageId: candidate.stageId,
    sceneId: candidate.sceneId,
    conceptIds: [...candidate.conceptIds],
    question: candidate.question,
    standardAnswer: candidate.standardAnswer,
    errorTags: [...candidate.errorTags],
    difficulty: candidate.difficulty,
    reviewCount: candidate.reviewCount,
    priority: candidate.priority,
  };
}
