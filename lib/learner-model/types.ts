/**
 * The persistent learner model: profile, concept mastery and an append-only
 * learning-event ledger.
 *
 * This module is deliberately dependency-free (no storage, no runtime, no
 * React). Other branches (mistake bank, adaptive practice, the study loop)
 * import these types and agree on the field names here; the SQL that stores
 * them lives in `./store.ts` and the read-side projection lives in
 * `./inject.ts`.
 *
 * Everything is partitioned by the compound key `(ownerId, learnerKey)`:
 * `ownerId` is the request owner the server resolves (`withRequestOwner`),
 * `learnerKey` is the client's runtime partition key
 * (`lib/runtime/learner-key.ts`, e.g. `anon:<uuid>`). Neither is ever taken
 * from a request body as an identity claim.
 */

/** Education stage of the learner. `unknown` until the learner states one. */
export const LEARNER_STAGES = [
  'preschool',
  'primary',
  'junior',
  'senior',
  'vocational',
  'undergraduate',
  'adult',
  'unknown',
] as const;

export type LearnerStage = (typeof LEARNER_STAGES)[number];

export const DEFAULT_LEARNER_STAGE: LearnerStage = 'unknown';

/** Human-readable labels. UI layers may translate instead of using these. */
export const LEARNER_STAGE_LABELS: Record<LearnerStage, string> = {
  preschool: 'preschool',
  primary: 'primary school',
  junior: 'junior high school',
  senior: 'senior high school',
  vocational: 'vocational school',
  undergraduate: 'undergraduate',
  adult: 'adult learner',
  unknown: 'unknown',
};

/**
 * The kinds of append-only learning event. Stored as stable snake_case
 * strings; adding a kind is additive (readers must ignore kinds they do not
 * know rather than fail).
 */
export const LEARNING_EVENT_KINDS = [
  'scene_open',
  'quiz_attempt',
  'chat_turn',
  'pbl_observation',
  'mastery_observation',
  'profile_update',
  'note',
  'custom',
] as const;

export type LearningEventKind = (typeof LEARNING_EVENT_KINDS)[number];

export function isLearningEventKind(value: unknown): value is LearningEventKind {
  return typeof value === 'string' && (LEARNING_EVENT_KINDS as readonly string[]).includes(value);
}

export function isLearnerStage(value: unknown): value is LearnerStage {
  return typeof value === 'string' && (LEARNER_STAGES as readonly string[]).includes(value);
}

/** Where a mastery observation came from. */
export const MASTERY_EVIDENCE_KINDS = [
  'quiz',
  'chat',
  'pbl',
  'self_report',
  'teacher',
  'custom',
] as const;

export type MasteryEvidenceKind = (typeof MASTERY_EVIDENCE_KINDS)[number];

/**
 * One piece of evidence behind a mastery score. Kept small and serializable:
 * the score itself is the model's belief, evidence is why.
 */
export interface MasteryEvidence {
  kind: MasteryEvidenceKind;
  /** Free-form source id (a quiz attempt, a scene, a PBL observation). */
  sourceId?: string;
  stageId?: string;
  sceneId?: string;
  /**
   * How much this observation moved the score, 0..1. Optional: callers that
   * only record facts leave it out.
   */
  weight?: number;
  /** A short note the caller may show in a review UI. */
  note?: string;
  /** Epoch millis of the observation. */
  at?: number;
  /** Anything else the producing branch needs; ignored by this module. */
  meta?: Record<string, unknown>;
}

/** The scope every learner-model row lives under. */
export interface LearnerScope {
  ownerId: string;
  learnerKey: string;
}

/**
 * The durable learner profile. `stage` / `subject` are null until the learner
 * states them; `goals` and `preferences` are always present (empty by
 * default) so readers need no null checks.
 */
export interface LearnerProfile {
  ownerId: string;
  learnerKey: string;
  stage: LearnerStage | null;
  /** The subject the learner is currently focused on, e.g. `math`. */
  subject: string | null;
  /** Free-form goals, e.g. `["finish unit 3", "exam prep"]`. */
  goals: string[];
  /** Free-form preferences, e.g. `{ likesDiagrams: true }`. */
  preferences: Record<string, unknown>;
  /** Epoch millis. */
  createdAt: number;
  /** Epoch millis. */
  updatedAt: number;
}

/**
 * A profile upsert. Omitted or null fields keep their stored value (and stay
 * unset on first insert); fields are never cleared by this API. `goals` and
 * `preferences` replace the stored value when present.
 */
export interface UpsertLearnerProfileInput {
  stage?: LearnerStage | null;
  subject?: string | null;
  goals?: string[] | null;
  preferences?: Record<string, unknown> | null;
}

/**
 * The learner's belief about one concept. `score` and `confidence` are both
 * 0..1: score is "how well do they know it", confidence is "how sure are we".
 * A low-confidence, low-score concept is a good diagnosis target; a
 * high-confidence low-score concept is a remediation target.
 */
export interface ConceptMastery {
  ownerId: string;
  learnerKey: string;
  conceptId: string;
  score: number;
  confidence: number;
  evidence: MasteryEvidence[];
  /** Epoch millis of the last write. */
  updatedAt: number;
}

export interface UpsertConceptMasteryInput {
  conceptId: string;
  score: number;
  /** Defaults to the stored value on update, and to 0.5 on first insert. */
  confidence?: number;
  /** Replaces the stored evidence list when present. */
  evidence?: MasteryEvidence[];
}

/** One append-only learning event, as stored (the store assigns `id`). */
export interface LearningEvent {
  /** Monotonic insertion order, unique per database. */
  id: number;
  ownerId: string;
  learnerKey: string;
  kind: LearningEventKind;
  payload: Record<string, unknown>;
  stageId: string | null;
  sceneId: string | null;
  /** Epoch millis the event describes (not necessarily the insert time). */
  at: number;
}

export interface LearningEventInput {
  kind: LearningEventKind;
  payload?: Record<string, unknown>;
  stageId?: string | null;
  sceneId?: string | null;
  /** Defaults to `Date.now()` at append time. */
  at?: number;
}

/** A scope plus the concept ids a reader cares about. */
export interface ListMasteryOptions {
  /** Restrict to these concepts; omitted means every concept in the scope. */
  conceptIds?: readonly string[];
  /** Max rows returned (weakest first). Defaults to 200, capped at 1000. */
  limit?: number;
}

export interface ListLearningEventsOptions {
  /** Only events with `id > afterId` (keyset pagination). */
  afterId?: number;
  /** Only these kinds. Omitted means every kind. */
  kinds?: readonly LearningEventKind[];
  /** Max rows returned, oldest first. Defaults to 100, capped at 500. */
  limit?: number;
}

/** A combined write: one mastery observation plus the event that caused it. */
export interface RecordObservationInput {
  mastery: UpsertConceptMasteryInput;
  /** Appended in the same transaction as the mastery write when supported. */
  event?: LearningEventInput;
}

export interface RecordObservationResult {
  mastery: ConceptMastery;
  event?: LearningEvent;
}

/**
 * Learner keys are client-generated partition keys (`anon:<uuid>`), so they
 * must be a single printable token. Whitespace and control characters are
 * refused rather than normalized: silently changing a key would split one
 * learner's history in two.
 */
export const LEARNER_KEY_PATTERN = /^[^\s\u0000-\u001f\u007f]{1,200}$/u;

export function isValidLearnerKey(value: unknown): value is string {
  return typeof value === 'string' && LEARNER_KEY_PATTERN.test(value);
}
