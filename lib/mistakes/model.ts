/**
 * P0-2 mistake bank: the stable record shape every branch codes against.
 *
 * A mistake is one wrong (or partially wrong) answer, captured after grading.
 * It belongs to one owner AND one learner partition: `ownerId` is the identity
 * the request resolved to (the only authorization boundary), `learnerKey` is
 * the runtime partition key inside that owner (server-derived keys equal the
 * owner id, see `app/api/persistence/[...path]/route.ts`).
 *
 * Do not add fields to {@link Mistake} without updating
 * `docs/mistakes-contract.md` and the SQL projection in
 * `lib/mistakes/repository.ts` together: other branches (study loop, learner
 * model, report) consume this shape.
 */

/** Where a mistake came from. Unknown values on read degrade to `'manual'`. */
export const MISTAKE_SOURCES = ['quiz-grade', 'manual', 'import', 'review'] as const;
export type MistakeSource = (typeof MISTAKE_SOURCES)[number];

/**
 * How many successful reviews archive a mistake by default ("答对 N 次归档").
 * Kept in the model so the scheduler, the review route and the contract agree.
 */
export const MISTAKE_MASTERY_REVIEWS = 3;

/** Input caps. Oversized input is truncated, never rejected mid-write. */
export const MISTAKE_LIMITS = {
  question: 8000,
  answer: 8000,
  conceptIds: 32,
  conceptIdLength: 128,
  errorTags: 12,
  errorTagLength: 64,
  learnerKey: 200,
  stageId: 200,
  sceneId: 200,
  difficultyMin: 1,
  difficultyMax: 5,
} as const;

export interface Mistake {
  /** Opaque id, stable for the lifetime of the row. */
  id: string;
  /** The request owner that owns this row. Every query filters on it. */
  ownerId: string;
  /** Learner partition inside the owner (equals `ownerId` for server-derived keys). */
  learnerKey: string;
  /** Course stage the question came from. */
  stageId: string;
  /** Scene inside the stage. */
  sceneId: string;
  /** Concept ids the question exercises; empty until P0-3 adds quiz metadata. */
  conceptIds: string[];
  /** The question text. */
  question: string;
  /** The reference answer when the caller knows it (empty string otherwise). */
  standardAnswer: string;
  /** What the learner answered. */
  studentAnswer: string;
  /** Error-cause tags; drives review priority by frequency. */
  errorTags: string[];
  /** 1 (easiest) .. 5 (hardest), or null when unknown. */
  difficulty: number | null;
  /** Provenance. */
  source: MistakeSource;
  /** Epoch milliseconds. */
  createdAt: number;
  /** How many times this mistake was scheduled AND answered. */
  reviewCount: number;
  /** Epoch milliseconds of the last review, or null when never reviewed. */
  lastReviewedAt: number | null;
  /** Archived mistakes are kept for history and never scheduled again. */
  archived: boolean;
}

/** The fields a caller supplies when appending a mistake. */
export interface NewMistake {
  ownerId: string;
  learnerKey: string;
  stageId?: string;
  sceneId?: string;
  conceptIds?: readonly string[];
  question: string;
  standardAnswer?: string;
  studentAnswer: string;
  errorTags?: readonly string[];
  difficulty?: number | null;
  source?: MistakeSource;
}

/** Trim, collapse whitespace, drop blanks, dedupe (case-sensitive), obey caps. */
export function normalizeStringList(
  values: readonly string[] | undefined,
  maxItems: number,
  maxLength: number,
): string[] {
  if (!values?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const value of values) {
    if (typeof value !== 'string') continue;
    const normalized = value.replace(/\s+/gu, ' ').trim();
    if (!normalized || normalized.length > maxLength) continue;
    if (seen.has(normalized)) continue;
    seen.add(normalized);
    out.push(normalized);
    if (out.length >= maxItems) break;
  }
  return out;
}

export function normalizeConceptIds(values: readonly string[] | undefined): string[] {
  return normalizeStringList(values, MISTAKE_LIMITS.conceptIds, MISTAKE_LIMITS.conceptIdLength);
}

export function normalizeErrorTags(values: readonly string[] | undefined): string[] {
  return normalizeStringList(values, MISTAKE_LIMITS.errorTags, MISTAKE_LIMITS.errorTagLength);
}

/** Cut to the first `max` characters (code points), never mid-surrogate. */
export function truncateText(value: string, max: number): string {
  const text = value.trim();
  if (text.length <= max) return text;
  return Array.from(text).slice(0, max).join('');
}

/** Difficulty as an integer inside 1..5, or null for anything else. */
export function normalizeDifficulty(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null;
  const rounded = Math.round(value);
  if (rounded < MISTAKE_LIMITS.difficultyMin || rounded > MISTAKE_LIMITS.difficultyMax) {
    return null;
  }
  return rounded;
}

export function normalizeMistakeSource(value: unknown): MistakeSource {
  return typeof value === 'string' && (MISTAKE_SOURCES as readonly string[]).includes(value)
    ? (value as MistakeSource)
    : 'manual';
}

/** A fresh row id. Not derived from content: the same answer may be a mistake twice. */
export function mintMistakeId(): string {
  const uuid =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  return `mis_${uuid}`;
}

/** True for a shape `appendMistake` would accept a non-empty question for. */
export function isAppendableMistake(
  input: Pick<NewMistake, 'question' | 'studentAnswer'>,
): boolean {
  return input.question.trim().length > 0 && input.studentAnswer.trim().length > 0;
}
