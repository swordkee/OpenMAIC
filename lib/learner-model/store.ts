/**
 * Durable storage for the learner model (see `./types.ts`).
 *
 * Three tables, all partitioned by the compound key `(owner_id, learner_key)`:
 *
 * - `learner_profiles` — one row per scope (the profile).
 * - `learner_concepts` — one row per (scope, concept): mastery score,
 *   confidence and the evidence JSON.
 * - `learner_events` — append-only ledger, ordered by a database-assigned
 *   `BIGSERIAL` id. Nothing in this module updates or deletes an event.
 *
 * The SQL is deliberately portable: `$n` placeholders only, no PostgreSQL
 * array types, no `jsonb` (JSON is stored as TEXT and parsed by this module),
 * so the same statements run on a PostgreSQL server and on the embedded
 * PGlite engine this deployment uses. Timestamps are epoch milliseconds in
 * `DOUBLE PRECISION`, which both engines return as a JS number.
 *
 * Every read and write statement carries `owner_id = $1 AND learner_key = $2`
 * — the scope is never a filter applied after the fact, so a bug here cannot
 * leak one owner's rows into another owner's response. The tests exercise
 * that property with an in-memory queryable whose owner predicate is what
 * actually filters rows (see `tests/learner-model/`).
 */
import { encodeJson } from '@openmaic/storage/pg-json';

import type {
  ConceptMastery,
  LearnerProfile,
  LearnerScope,
  LearningEvent,
  LearningEventInput,
  LearningEventKind,
  ListLearningEventsOptions,
  ListMasteryOptions,
  MasteryEvidence,
  RecordObservationInput,
  RecordObservationResult,
  UpsertConceptMasteryInput,
  UpsertLearnerProfileInput,
} from './types';
import {
  DEFAULT_LEARNER_STAGE,
  isLearnerStage,
  isValidLearnerKey,
  isLearningEventKind,
} from './types';

/** The subset of `pg.Pool` / PGlite / a pinned transaction this module needs. */
export interface LearnerModelQueryable {
  query<TRow extends Record<string, unknown> = Record<string, unknown>>(
    text: string,
    params?: unknown[],
  ): Promise<{ rows: TRow[] }>;
}

export type LearnerModelWithTransaction = <T>(
  body: (queryable: LearnerModelQueryable) => Promise<T>,
) => Promise<T>;

/** Defaults and ceilings for list reads. */
export const DEFAULT_MASTERY_LIMIT = 200;
export const MAX_MASTERY_LIMIT = 1000;
export const DEFAULT_EVENT_LIMIT = 100;
export const MAX_EVENT_LIMIT = 500;

/** A caller-supplied value this module refuses. Routes translate it to a 400. */
export class LearnerModelInputError extends Error {
  constructor(
    readonly field: string,
    message: string,
  ) {
    super(message);
    this.name = 'LearnerModelInputError';
  }
}

/**
 * Idempotent DDL, one statement at a time. `ensureLearnerModelSchema` runs it
 * on every first use of a pool; `IF NOT EXISTS` makes that safe.
 */
export const LEARNER_MODEL_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS learner_profiles (
     owner_id TEXT NOT NULL,
     learner_key TEXT NOT NULL,
     stage TEXT,
     subject TEXT,
     goals TEXT,
     preferences TEXT,
     created_at DOUBLE PRECISION NOT NULL,
     updated_at DOUBLE PRECISION NOT NULL,
     PRIMARY KEY (owner_id, learner_key)
   )`,
  `CREATE TABLE IF NOT EXISTS learner_concepts (
     owner_id TEXT NOT NULL,
     learner_key TEXT NOT NULL,
     concept_id TEXT NOT NULL,
     score DOUBLE PRECISION NOT NULL,
     confidence DOUBLE PRECISION NOT NULL,
     evidence TEXT NOT NULL,
     updated_at DOUBLE PRECISION NOT NULL,
     PRIMARY KEY (owner_id, learner_key, concept_id)
   )`,
  `CREATE TABLE IF NOT EXISTS learner_events (
     id BIGSERIAL PRIMARY KEY,
     owner_id TEXT NOT NULL,
     learner_key TEXT NOT NULL,
     kind TEXT NOT NULL,
     payload TEXT NOT NULL,
     stage_id TEXT,
     scene_id TEXT,
     at DOUBLE PRECISION NOT NULL
   )`,
  `CREATE INDEX IF NOT EXISTS learner_events_scope_idx
     ON learner_events (owner_id, learner_key, id)`,
  `CREATE INDEX IF NOT EXISTS learner_concepts_score_idx
     ON learner_concepts (owner_id, learner_key, score)`,
];

/** Create the learner-model tables if they do not exist. Idempotent. */
export async function ensureLearnerModelSchema(queryable: LearnerModelQueryable): Promise<void> {
  for (const statement of LEARNER_MODEL_SCHEMA_STATEMENTS) {
    await queryable.query(statement);
  }
}

interface ProfileRow extends Record<string, unknown> {
  owner_id: string;
  learner_key: string;
  stage: string | null;
  subject: string | null;
  goals: string | null;
  preferences: string | null;
  created_at: number | string;
  updated_at: number | string;
}

interface ConceptRow extends Record<string, unknown> {
  owner_id: string;
  learner_key: string;
  concept_id: string;
  score: number | string;
  confidence: number | string;
  evidence: string | null;
  updated_at: number | string;
}

interface EventRow extends Record<string, unknown> {
  id: number | string | bigint;
  owner_id: string;
  learner_key: string;
  kind: string;
  payload: string | null;
  stage_id: string | null;
  scene_id: string | null;
  at: number | string;
}

const PROFILE_COLUMNS =
  'owner_id, learner_key, stage, subject, goals, preferences, created_at, updated_at';
const CONCEPT_COLUMNS =
  'owner_id, learner_key, concept_id, score, confidence, evidence, updated_at';
const EVENT_COLUMNS = 'id, owner_id, learner_key, kind, payload, stage_id, scene_id, at';

function toNumber(value: number | string | bigint, field: string): number {
  const parsed = typeof value === 'number' ? value : Number(value);
  if (!Number.isFinite(parsed)) {
    throw new LearnerModelInputError(field, `${field} is not a finite number`);
  }
  return parsed;
}

function parseJsonArray(value: string | null, field: string): unknown[] {
  if (value === null || value === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      throw new LearnerModelInputError(field, `${field} is not a JSON array`);
    }
    return parsed;
  } catch (error) {
    if (error instanceof LearnerModelInputError) throw error;
    throw new LearnerModelInputError(field, `${field} is not valid JSON`);
  }
}

function parseJsonObject(value: string | null, field: string): Record<string, unknown> {
  if (value === null || value === '') return {};
  try {
    const parsed: unknown = JSON.parse(value);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new LearnerModelInputError(field, `${field} is not a JSON object`);
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    if (error instanceof LearnerModelInputError) throw error;
    throw new LearnerModelInputError(field, `${field} is not valid JSON`);
  }
}

function profileFromRow(row: ProfileRow): LearnerProfile {
  return {
    ownerId: row.owner_id,
    learnerKey: row.learner_key,
    stage: isLearnerStage(row.stage)
      ? row.stage
      : row.stage === null
        ? null
        : DEFAULT_LEARNER_STAGE,
    subject: row.subject,
    goals: parseJsonArray(row.goals, 'goals').filter(
      (goal): goal is string => typeof goal === 'string',
    ),
    preferences: parseJsonObject(row.preferences, 'preferences'),
    createdAt: toNumber(row.created_at, 'created_at'),
    updatedAt: toNumber(row.updated_at, 'updated_at'),
  };
}

function masteryFromRow(row: ConceptRow): ConceptMastery {
  return {
    ownerId: row.owner_id,
    learnerKey: row.learner_key,
    conceptId: row.concept_id,
    score: toNumber(row.score, 'score'),
    confidence: toNumber(row.confidence, 'confidence'),
    evidence: parseJsonArray(row.evidence, 'evidence') as MasteryEvidence[],
    updatedAt: toNumber(row.updated_at, 'updated_at'),
  };
}

function eventFromRow(row: EventRow): LearningEvent {
  return {
    id: toNumber(row.id, 'id'),
    ownerId: row.owner_id,
    learnerKey: row.learner_key,
    kind: row.kind as LearningEventKind,
    payload: parseJsonObject(row.payload, 'payload'),
    stageId: row.stage_id,
    sceneId: row.scene_id,
    at: toNumber(row.at, 'at'),
  };
}

/** Refuse a scope that is not a non-empty owner plus a valid learner key. */
export function assertLearnerScope(scope: LearnerScope): void {
  if (typeof scope.ownerId !== 'string' || scope.ownerId.trim() === '') {
    throw new LearnerModelInputError('ownerId', 'ownerId is required');
  }
  if (!isValidLearnerKey(scope.learnerKey)) {
    throw new LearnerModelInputError('learnerKey', 'learnerKey is not a valid partition key');
  }
}

function assertUnitInterval(value: number, field: string): void {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new LearnerModelInputError(field, `${field} must be a number between 0 and 1`);
  }
}

function optionalText(value: unknown, field: string, max = 200): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string')
    throw new LearnerModelInputError(field, `${field} must be a string`);
  const trimmed = value.trim();
  if (trimmed.length > max) {
    throw new LearnerModelInputError(field, `${field} exceeds ${max} characters`);
  }
  return trimmed === '' ? null : trimmed;
}

function normalizeEvidence(evidence: MasteryEvidence[] | undefined): string | undefined {
  if (evidence === undefined) return undefined;
  if (!Array.isArray(evidence)) {
    throw new LearnerModelInputError('evidence', 'evidence must be an array');
  }
  if (evidence.length > 100) {
    throw new LearnerModelInputError('evidence', 'evidence exceeds 100 entries');
  }
  return encodeJson(evidence, 'learner evidence');
}

function normalizeInput(input: UpsertLearnerProfileInput): {
  stage: string | null;
  subject: string | null;
  goals: string | undefined;
  preferences: string | undefined;
} {
  let stage: string | null = null;
  if (input.stage !== undefined && input.stage !== null) {
    if (!isLearnerStage(input.stage)) {
      throw new LearnerModelInputError('stage', 'stage is not a known learner stage');
    }
    stage = input.stage;
  }
  const subject = optionalText(input.subject, 'subject');
  let goals: string[] | undefined;
  if (input.goals !== undefined && input.goals !== null) {
    if (!Array.isArray(input.goals)) {
      throw new LearnerModelInputError('goals', 'goals must be an array of strings');
    }
    if (input.goals.length > 32) {
      throw new LearnerModelInputError('goals', 'goals exceeds 32 entries');
    }
    goals = input.goals.map((goal, index) => {
      if (typeof goal !== 'string') {
        throw new LearnerModelInputError(`goals[${index}]`, 'goals must be strings');
      }
      const trimmed = goal.trim();
      if (trimmed.length > 200) {
        throw new LearnerModelInputError(`goals[${index}]`, 'a goal exceeds 200 characters');
      }
      return trimmed;
    });
  }
  let preferences: Record<string, unknown> | undefined;
  if (input.preferences !== undefined && input.preferences !== null) {
    if (typeof input.preferences !== 'object' || Array.isArray(input.preferences)) {
      throw new LearnerModelInputError('preferences', 'preferences must be an object');
    }
    preferences = input.preferences;
  }
  return {
    stage,
    subject,
    goals: goals === undefined ? undefined : encodeJson(goals, 'learner goals'),
    preferences:
      preferences === undefined ? undefined : encodeJson(preferences, 'learner preferences'),
  };
}

function clampLimit(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined) return fallback;
  if (!Number.isInteger(value) || value < 1) {
    throw new LearnerModelInputError('limit', 'limit must be a positive integer');
  }
  return Math.min(value, max);
}

export async function getLearnerProfile(
  queryable: LearnerModelQueryable,
  scope: LearnerScope,
): Promise<LearnerProfile | null> {
  assertLearnerScope(scope);
  const result = await queryable.query<ProfileRow>(
    `SELECT ${PROFILE_COLUMNS}
       FROM learner_profiles
      WHERE owner_id = $1 AND learner_key = $2`,
    [scope.ownerId, scope.learnerKey],
  );
  const row = result.rows[0];
  return row ? profileFromRow(row) : null;
}

/**
 * Insert or merge the profile for a scope. Fields the input leaves out (or
 * passes as null) keep the stored value; `goals` and `preferences` replace it
 * when present.
 */
export async function upsertLearnerProfile(
  queryable: LearnerModelQueryable,
  scope: LearnerScope,
  input: UpsertLearnerProfileInput,
): Promise<LearnerProfile> {
  assertLearnerScope(scope);
  const normalized = normalizeInput(input);
  const now = Date.now();
  const result = await queryable.query<ProfileRow>(
    `INSERT INTO learner_profiles (${PROFILE_COLUMNS})
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
     ON CONFLICT (owner_id, learner_key) DO UPDATE SET
       stage = COALESCE(EXCLUDED.stage, learner_profiles.stage),
       subject = COALESCE(EXCLUDED.subject, learner_profiles.subject),
       goals = COALESCE(EXCLUDED.goals, learner_profiles.goals),
       preferences = COALESCE(EXCLUDED.preferences, learner_profiles.preferences),
       updated_at = EXCLUDED.updated_at
     RETURNING ${PROFILE_COLUMNS}`,
    [
      scope.ownerId,
      scope.learnerKey,
      normalized.stage,
      normalized.subject,
      normalized.goals ?? null,
      normalized.preferences ?? null,
      now,
      now,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('learner profile upsert returned no row');
  return profileFromRow(row);
}

export async function getConceptMastery(
  queryable: LearnerModelQueryable,
  scope: LearnerScope,
  conceptId: string,
): Promise<ConceptMastery | null> {
  assertLearnerScope(scope);
  if (typeof conceptId !== 'string' || conceptId.trim() === '') {
    throw new LearnerModelInputError('conceptId', 'conceptId is required');
  }
  const result = await queryable.query<ConceptRow>(
    `SELECT ${CONCEPT_COLUMNS}
       FROM learner_concepts
      WHERE owner_id = $1 AND learner_key = $2 AND concept_id = $3`,
    [scope.ownerId, scope.learnerKey, conceptId],
  );
  const row = result.rows[0];
  return row ? masteryFromRow(row) : null;
}

/** Mastery rows for a scope, weakest first (score ascending). */
export async function listConceptMastery(
  queryable: LearnerModelQueryable,
  scope: LearnerScope,
  options: ListMasteryOptions = {},
): Promise<ConceptMastery[]> {
  assertLearnerScope(scope);
  const limit = clampLimit(options.limit, DEFAULT_MASTERY_LIMIT, MAX_MASTERY_LIMIT);
  const params: unknown[] = [scope.ownerId, scope.learnerKey];
  let conceptFilter = '';
  if (options.conceptIds && options.conceptIds.length > 0) {
    const placeholders = options.conceptIds.map((conceptId) => {
      if (typeof conceptId !== 'string' || conceptId.trim() === '') {
        throw new LearnerModelInputError('conceptIds', 'conceptIds must be non-empty strings');
      }
      params.push(conceptId);
      return `$${params.length}`;
    });
    conceptFilter = ` AND concept_id IN (${placeholders.join(', ')})`;
  }
  params.push(limit);
  const result = await queryable.query<ConceptRow>(
    `SELECT ${CONCEPT_COLUMNS}
       FROM learner_concepts
      WHERE owner_id = $1 AND learner_key = $2${conceptFilter}
      ORDER BY score ASC, concept_id ASC
      LIMIT $${params.length}`,
    params,
  );
  return result.rows.map(masteryFromRow);
}

/**
 * Insert or update one concept's mastery. `confidence` and `evidence` keep
 * their stored values when omitted; first insert defaults confidence to 0.5
 * and evidence to an empty list.
 */
export async function upsertConceptMastery(
  queryable: LearnerModelQueryable,
  scope: LearnerScope,
  input: UpsertConceptMasteryInput,
): Promise<ConceptMastery> {
  assertLearnerScope(scope);
  if (typeof input.conceptId !== 'string' || input.conceptId.trim() === '') {
    throw new LearnerModelInputError('conceptId', 'conceptId is required');
  }
  if (input.conceptId.length > 200) {
    throw new LearnerModelInputError('conceptId', 'conceptId exceeds 200 characters');
  }
  assertUnitInterval(input.score, 'score');
  const confidence = input.confidence ?? null;
  if (confidence !== null) assertUnitInterval(confidence, 'confidence');
  const evidence = normalizeEvidence(input.evidence);
  const now = Date.now();
  const result = await queryable.query<ConceptRow>(
    `INSERT INTO learner_concepts (${CONCEPT_COLUMNS})
     VALUES ($1, $2, $3, $4, COALESCE($5, 0.5), COALESCE($6, '[]'), $7)
     ON CONFLICT (owner_id, learner_key, concept_id) DO UPDATE SET
       score = EXCLUDED.score,
       confidence = COALESCE($5, learner_concepts.confidence),
       evidence = COALESCE($6, learner_concepts.evidence),
       updated_at = EXCLUDED.updated_at
     RETURNING ${CONCEPT_COLUMNS}`,
    [
      scope.ownerId,
      scope.learnerKey,
      input.conceptId,
      input.score,
      confidence,
      evidence ?? null,
      now,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('learner mastery upsert returned no row');
  return masteryFromRow(row);
}

/** Append one event to the ledger. Returns the stored event with its id. */
export async function appendLearningEvent(
  queryable: LearnerModelQueryable,
  scope: LearnerScope,
  input: LearningEventInput,
): Promise<LearningEvent> {
  assertLearnerScope(scope);
  if (!isLearningEventKind(input.kind)) {
    throw new LearnerModelInputError('kind', 'kind is not a known learning event kind');
  }
  const at = input.at ?? Date.now();
  if (typeof at !== 'number' || !Number.isFinite(at) || at <= 0) {
    throw new LearnerModelInputError('at', 'at must be a positive epoch-millisecond number');
  }
  const payload = input.payload ?? {};
  if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new LearnerModelInputError('payload', 'payload must be an object');
  }
  const stageId = optionalText(input.stageId, 'stageId');
  const sceneId = optionalText(input.sceneId, 'sceneId');
  const result = await queryable.query<EventRow>(
    `INSERT INTO learner_events (owner_id, learner_key, kind, payload, stage_id, scene_id, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING ${EVENT_COLUMNS}`,
    [
      scope.ownerId,
      scope.learnerKey,
      input.kind,
      encodeJson(payload, 'learning event payload'),
      stageId,
      sceneId,
      at,
    ],
  );
  const row = result.rows[0];
  if (!row) throw new Error('learning event insert returned no row');
  return eventFromRow(row);
}

/** Events in insertion order (oldest first), optionally paged by id. */
export async function listLearningEvents(
  queryable: LearnerModelQueryable,
  scope: LearnerScope,
  options: ListLearningEventsOptions = {},
): Promise<LearningEvent[]> {
  assertLearnerScope(scope);
  const limit = clampLimit(options.limit, DEFAULT_EVENT_LIMIT, MAX_EVENT_LIMIT);
  const params: unknown[] = [scope.ownerId, scope.learnerKey];
  const filters: string[] = ['owner_id = $1', 'learner_key = $2'];
  if (options.afterId !== undefined) {
    if (!Number.isFinite(options.afterId)) {
      throw new LearnerModelInputError('afterId', 'afterId must be a number');
    }
    params.push(options.afterId);
    filters.push(`id > $${params.length}`);
  }
  if (options.kinds && options.kinds.length > 0) {
    const placeholders = options.kinds.map((kind) => {
      params.push(kind);
      return `$${params.length}`;
    });
    filters.push(`kind IN (${placeholders.join(', ')})`);
  }
  params.push(limit);
  const result = await queryable.query<EventRow>(
    `SELECT ${EVENT_COLUMNS}
       FROM learner_events
      WHERE ${filters.join(' AND ')}
      ORDER BY id ASC
      LIMIT $${params.length}`,
    params,
  );
  return result.rows.map(eventFromRow);
}

/**
 * A provider-bound facade. Methods ensure the schema on first use (memoised
 * per queryable object) and accept a scope per call.
 */
export interface LearnerModelStore {
  ensureSchema(): Promise<void>;
  getProfile(scope: LearnerScope): Promise<LearnerProfile | null>;
  upsertProfile(scope: LearnerScope, input: UpsertLearnerProfileInput): Promise<LearnerProfile>;
  getMastery(scope: LearnerScope, conceptId: string): Promise<ConceptMastery | null>;
  listMastery(scope: LearnerScope, options?: ListMasteryOptions): Promise<ConceptMastery[]>;
  upsertMastery(scope: LearnerScope, input: UpsertConceptMasteryInput): Promise<ConceptMastery>;
  appendEvent(scope: LearnerScope, input: LearningEventInput): Promise<LearningEvent>;
  listEvents(scope: LearnerScope, options?: ListLearningEventsOptions): Promise<LearningEvent[]>;
  /**
   * Mastery upsert plus the event that caused it, in one transaction when the
   * provider supplies one. This is the write the quiz / chat / PBL hooks use.
   */
  recordObservation(
    scope: LearnerScope,
    input: RecordObservationInput,
  ): Promise<RecordObservationResult>;
}

const schemaReadyByQueryable = new WeakMap<object, Promise<void>>();

function ensureSchemaOnce(queryable: LearnerModelQueryable): Promise<void> {
  const key = queryable as unknown as object;
  const existing = schemaReadyByQueryable.get(key);
  if (existing) return existing;
  const pending = ensureLearnerModelSchema(queryable).catch((error) => {
    schemaReadyByQueryable.delete(key);
    throw error;
  });
  schemaReadyByQueryable.set(key, pending);
  return pending;
}

export function createLearnerModelStore(options: {
  queryable: LearnerModelQueryable;
  withTransaction?: LearnerModelWithTransaction;
}): LearnerModelStore {
  const { queryable, withTransaction } = options;
  const ready = () => ensureSchemaOnce(queryable);

  return {
    ensureSchema: ready,
    async getProfile(scope) {
      await ready();
      return getLearnerProfile(queryable, scope);
    },
    async upsertProfile(scope, input) {
      await ready();
      return upsertLearnerProfile(queryable, scope, input);
    },
    async getMastery(scope, conceptId) {
      await ready();
      return getConceptMastery(queryable, scope, conceptId);
    },
    async listMastery(scope, listOptions) {
      await ready();
      return listConceptMastery(queryable, scope, listOptions);
    },
    async upsertMastery(scope, input) {
      await ready();
      return upsertConceptMastery(queryable, scope, input);
    },
    async appendEvent(scope, input) {
      await ready();
      return appendLearningEvent(queryable, scope, input);
    },
    async listEvents(scope, listOptions) {
      await ready();
      return listLearningEvents(queryable, scope, listOptions);
    },
    async recordObservation(scope, input) {
      await ready();
      const body = async (on: LearnerModelQueryable): Promise<RecordObservationResult> => {
        const mastery = await upsertConceptMastery(on, scope, input.mastery);
        if (!input.event) return { mastery };
        const event = await appendLearningEvent(on, scope, input.event);
        return { mastery, event };
      };
      return withTransaction ? withTransaction(body) : body(queryable);
    },
  };
}
