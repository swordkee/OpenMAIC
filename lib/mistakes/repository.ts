/**
 * P0-2 mistake bank: persistence.
 *
 * One table, `mistake_entries`, owned (literally) by `owner_id`. Every
 * statement below carries `owner_id = $1` in its own WHERE clause -- not in a
 * caller-supplied fragment, not in a post-filter -- so a forgotten filter shows
 * up as a failed isolation test rather than as another owner's rows. The
 * `learnerKey` is a partition INSIDE an owner and is never a substitute for it.
 *
 * SQL is plain PostgreSQL with `$n` placeholders only: production runs a real
 * PostgreSQL, this machine runs embedded PGlite, and both accept everything
 * here. `conceptIds` / `errorTags` are JSON *text* columns (`'[]'` default),
 * never array columns, so the same DDL works on either engine. Id lists travel
 * as a JSON text parameter and are expanded with
 * `jsonb_array_elements_text`, which avoids driver-specific array encoding.
 */
import { getServerPersistenceProvider } from '@/lib/persistence/server-provider';

import {
  MISTAKE_LIMITS,
  MISTAKE_MASTERY_REVIEWS,
  mintMistakeId,
  normalizeConceptIds,
  normalizeDifficulty,
  normalizeErrorTags,
  normalizeMistakeSource,
  truncateText,
  type Mistake,
  type NewMistake,
} from './model';

/** The slice of `pool` this repository uses (PGlite's adapter satisfies it too). */
export interface MistakeQueryable {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

/** A row a caller may pass in place of text (pg decodes it for us). */
type Row = Record<string, unknown>;

const TABLE = 'mistake_entries';

/**
 * The read projection. Timestamps are projected as epoch milliseconds
 * (double precision, so both drivers hand back a `number`) rather than as
 * driver-decoded `Date`s, keeping one parse path for pg and PGlite.
 */
const PROJECTION = `
  id, owner_id, learner_key, stage_id, scene_id, concept_ids, question,
  standard_answer, student_answer, error_tags, difficulty, source,
  CAST(EXTRACT(EPOCH FROM created_at) * 1000 AS DOUBLE PRECISION) AS created_at_ms,
  review_count,
  CASE WHEN last_reviewed_at IS NULL THEN NULL
       ELSE CAST(EXTRACT(EPOCH FROM last_reviewed_at) * 1000 AS DOUBLE PRECISION) END
    AS last_reviewed_at_ms,
  archived`;

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS ${TABLE} (
     id TEXT PRIMARY KEY,
     owner_id TEXT NOT NULL,
     learner_key TEXT NOT NULL,
     stage_id TEXT NOT NULL DEFAULT '',
     scene_id TEXT NOT NULL DEFAULT '',
     concept_ids TEXT NOT NULL DEFAULT '[]',
     question TEXT NOT NULL,
     standard_answer TEXT NOT NULL DEFAULT '',
     student_answer TEXT NOT NULL,
     error_tags TEXT NOT NULL DEFAULT '[]',
     difficulty SMALLINT,
     source TEXT NOT NULL DEFAULT 'manual',
     created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
     review_count INTEGER NOT NULL DEFAULT 0,
     last_reviewed_at TIMESTAMPTZ,
     archived BOOLEAN NOT NULL DEFAULT FALSE
   )`,
  `CREATE INDEX IF NOT EXISTS ${TABLE}_owner_learner_created
     ON ${TABLE} (owner_id, learner_key, created_at DESC)`,
  `CREATE INDEX IF NOT EXISTS ${TABLE}_owner_learner_open
     ON ${TABLE} (owner_id, learner_key) WHERE archived = FALSE`,
];

/**
 * Idempotent schema creation. Safe to call on every cold start; safe to run
 * twice in a row (a test asserts that). Concurrent `CREATE ... IF NOT EXISTS`
 * can still race on the catalog's unique indexes, so the duplicate-object
 * outcomes are treated as "someone else won" rather than as failures.
 */
export async function ensureMistakeSchema(db: MistakeQueryable): Promise<void> {
  for (const statement of SCHEMA_STATEMENTS) {
    try {
      await db.query(statement);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === '42P07' || code === '42710' || code === '23505') continue;
      throw error;
    }
  }
}

const schemaReady = new WeakMap<object, Promise<void>>();

/** Memoized {@link ensureMistakeSchema} for one long-lived pool. */
export function ensureMistakeSchemaOnce(db: MistakeQueryable, key?: object): Promise<void> {
  const memoKey = key ?? (db as unknown as object);
  let ready = schemaReady.get(memoKey);
  if (!ready) {
    ready = ensureMistakeSchema(db).catch((error) => {
      schemaReady.delete(memoKey);
      throw error;
    });
    schemaReady.set(memoKey, ready);
  }
  return ready;
}

/**
 * The process's mistake database, or `undefined` when server persistence is
 * off. `DATABASE_URL` names the one provider every owner-scoped store shares;
 * the mistake schema is ensured on first use and memoized with the pool.
 */
export async function getMistakeDatabase(): Promise<MistakeQueryable | undefined> {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) return undefined;
  const { pool } = await getServerPersistenceProvider(connectionString);
  const db = pool as unknown as MistakeQueryable;
  await ensureMistakeSchemaOnce(db, pool as unknown as object);
  return db;
}

function toEpochMs(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.round(value) : null;
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.round(parsed) : null;
  }
  if (value instanceof Date) return value.getTime();
  return null;
}

function parseStringArray(value: unknown): string[] {
  if (typeof value !== 'string' || value === '') return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string')
      : [];
  } catch {
    return [];
  }
}

/** Row -> record. Unknown `source` values degrade to `'manual'`; nothing throws. */
export function parseMistakeRow(row: Row): Mistake {
  return {
    id: String(row.id),
    ownerId: String(row.owner_id),
    learnerKey: String(row.learner_key),
    stageId: typeof row.stage_id === 'string' ? row.stage_id : '',
    sceneId: typeof row.scene_id === 'string' ? row.scene_id : '',
    conceptIds: parseStringArray(row.concept_ids),
    question: typeof row.question === 'string' ? row.question : '',
    standardAnswer: typeof row.standard_answer === 'string' ? row.standard_answer : '',
    studentAnswer: typeof row.student_answer === 'string' ? row.student_answer : '',
    errorTags: parseStringArray(row.error_tags),
    difficulty:
      typeof row.difficulty === 'number'
        ? row.difficulty
        : row.difficulty === null || row.difficulty === undefined
          ? null
          : Number(row.difficulty),
    source: normalizeMistakeSource(row.source),
    createdAt: toEpochMs(row.created_at_ms) ?? 0,
    reviewCount:
      typeof row.review_count === 'number' ? row.review_count : Number(row.review_count ?? 0),
    lastReviewedAt: toEpochMs(row.last_reviewed_at_ms),
    archived: row.archived === true || row.archived === 't' || row.archived === 'true',
  };
}

/**
 * Append one mistake. The id is minted here; `createdAt` is the caller's clock
 * (tests pass a fixed one) and is never trusted from the wire by the routes.
 */
export async function appendMistake(
  db: MistakeQueryable,
  input: NewMistake & { id?: string },
  now: number = Date.now(),
): Promise<Mistake> {
  const id = input.id ?? mintMistakeId();
  const result = await db.query(
    `INSERT INTO ${TABLE}
       (id, owner_id, learner_key, stage_id, scene_id, concept_ids, question,
        standard_answer, student_answer, error_tags, difficulty, source, created_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::timestamptz)
     RETURNING ${PROJECTION}`,
    [
      id,
      input.ownerId,
      truncateText(input.learnerKey, MISTAKE_LIMITS.learnerKey),
      truncateText(input.stageId ?? '', MISTAKE_LIMITS.stageId),
      truncateText(input.sceneId ?? '', MISTAKE_LIMITS.sceneId),
      JSON.stringify(normalizeConceptIds(input.conceptIds)),
      truncateText(input.question, MISTAKE_LIMITS.question),
      truncateText(input.standardAnswer ?? '', MISTAKE_LIMITS.answer),
      truncateText(input.studentAnswer, MISTAKE_LIMITS.answer),
      JSON.stringify(normalizeErrorTags(input.errorTags)),
      normalizeDifficulty(input.difficulty),
      normalizeMistakeSource(input.source),
      new Date(now).toISOString(),
    ],
  );
  return parseMistakeRow(result.rows[0]);
}

export interface ListMistakesFilter {
  /** Required: there is no unscoped read. */
  ownerId: string;
  /** Optional learner partition filter; omit to read every learner of the owner. */
  learnerKey?: string;
  /** Optional single-concept filter (JSON containment, works on pg and PGlite). */
  conceptId?: string;
  includeArchived?: boolean;
  limit?: number;
  offset?: number;
}

export const MISTAKE_LIST_LIMIT_DEFAULT = 50;
export const MISTAKE_LIST_LIMIT_MAX = 200;

/** Newest first. Every read is scoped to `ownerId`. */
export async function listMistakes(
  db: MistakeQueryable,
  filter: ListMistakesFilter,
): Promise<Mistake[]> {
  const conditions = ['owner_id = $1'];
  const params: unknown[] = [filter.ownerId];
  const add = (sql: (index: number) => string, value: unknown) => {
    params.push(value);
    conditions.push(sql(params.length));
  };
  if (filter.learnerKey !== undefined) add((i) => `learner_key = $${i}`, filter.learnerKey);
  if (filter.conceptId !== undefined) {
    add((i) => `concept_ids::jsonb @> $${i}::jsonb`, JSON.stringify([filter.conceptId]));
  }
  if (!filter.includeArchived) conditions.push('archived = FALSE');

  const limit = Math.min(
    Math.max(1, Math.floor(filter.limit ?? MISTAKE_LIST_LIMIT_DEFAULT)),
    MISTAKE_LIST_LIMIT_MAX,
  );
  const offset = Math.max(0, Math.floor(filter.offset ?? 0));
  params.push(limit, offset);

  const result = await db.query(
    `SELECT ${PROJECTION} FROM ${TABLE}
      WHERE ${conditions.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT $${params.length - 1} OFFSET $${params.length}`,
    params,
  );
  return result.rows.map(parseMistakeRow);
}

export interface ConceptMistakeGroup {
  conceptId: string;
  count: number;
  mistakeIds: string[];
  errorTags: string[];
  mistakes: Mistake[];
}

/**
 * Group an owner's open mistakes by concept, most frequent concept first.
 *
 * Grouping happens in JS over one owner-scoped read (capped), not in SQL: the
 * column is JSON text and both engines would need casting plus a lateral join
 * for the same result, while the grouping itself is pure and unit-testable.
 * Mistakes without concept ids are returned under `''` so a caller can surface
 * "unclassified" practice instead of losing them.
 */
export async function mistakesByConcept(
  db: MistakeQueryable,
  filter: Pick<ListMistakesFilter, 'ownerId' | 'learnerKey' | 'includeArchived'> & {
    limit?: number;
  },
): Promise<ConceptMistakeGroup[]> {
  const rows = await listMistakes(db, {
    ownerId: filter.ownerId,
    ...(filter.learnerKey === undefined ? {} : { learnerKey: filter.learnerKey }),
    includeArchived: filter.includeArchived ?? false,
    limit: filter.limit ?? MISTAKE_LIST_LIMIT_MAX,
  });

  const groups = new Map<string, ConceptMistakeGroup>();
  for (const mistake of rows) {
    const concepts = mistake.conceptIds.length > 0 ? mistake.conceptIds : [''];
    for (const conceptId of concepts) {
      const group = groups.get(conceptId) ?? {
        conceptId,
        count: 0,
        mistakeIds: [],
        errorTags: [],
        mistakes: [],
      };
      group.count += 1;
      group.mistakeIds.push(mistake.id);
      group.mistakes.push(mistake);
      for (const tag of mistake.errorTags) {
        if (!group.errorTags.includes(tag)) group.errorTags.push(tag);
      }
      groups.set(conceptId, group);
    }
  }

  return [...groups.values()].sort((a, b) => {
    if (a.count !== b.count) return b.count - a.count;
    // Unclassified practice sorts last: a real concept always leads.
    if (a.conceptId === '' || b.conceptId === '') return a.conceptId === '' ? 1 : -1;
    return a.conceptId.localeCompare(b.conceptId);
  });
}

export interface RecordReviewOptions {
  /** `false` counts the attempt but never archives. */
  correct: boolean;
  /** When set, only rows of this learner partition of the owner are touched. */
  learnerKey?: string;
  /** Successful reviews that archive. Defaults to `MISTAKE_MASTERY_REVIEWS`. */
  masteryReviewCount?: number;
  reviewedAt?: number;
}

/**
 * Count one review for each id the caller owns, archiving the ones that reach
 * the mastery threshold. One statement, so a failure cannot half-apply. Ids
 * that belong to another owner or learner partition (or do not exist) are
 * silently skipped: the response never reveals whether an id exists elsewhere.
 */
export async function recordReview(
  db: MistakeQueryable,
  ownerId: string,
  ids: readonly string[],
  options: RecordReviewOptions,
): Promise<Mistake[]> {
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))];
  if (unique.length === 0) return [];
  const mastery = Math.max(1, Math.floor(options.masteryReviewCount ?? MISTAKE_MASTERY_REVIEWS));
  const reviewedAt = options.reviewedAt ?? Date.now();

  const result = await db.query(
    `UPDATE ${TABLE}
        SET review_count = review_count + 1,
            last_reviewed_at = $3::timestamptz,
            archived = (archived OR ($4::boolean AND review_count + 1 >= $5::integer))
      WHERE owner_id = $1
        AND id IN (SELECT jsonb_array_elements_text($2::jsonb))
        AND ($6::text IS NULL OR learner_key = $6::text)
      RETURNING ${PROJECTION}`,
    [
      ownerId,
      JSON.stringify(unique),
      new Date(reviewedAt).toISOString(),
      options.correct,
      mastery,
      options.learnerKey ?? null,
    ],
  );
  return result.rows.map(parseMistakeRow);
}

/** Archive one mistake of the owner. `false` means "not this owner's / missing". */
export async function archiveMistake(
  db: MistakeQueryable,
  ownerId: string,
  id: string,
): Promise<boolean> {
  const result = await db.query(
    `UPDATE ${TABLE} SET archived = TRUE
      WHERE owner_id = $1 AND id = $2 AND archived = FALSE
      RETURNING id`,
    [ownerId, id],
  );
  return result.rows.length > 0;
}

/** Archive many; returns how many rows this call changed. */
export async function archiveMistakes(
  db: MistakeQueryable,
  ownerId: string,
  ids: readonly string[],
): Promise<number> {
  const unique = [...new Set(ids.filter((id) => typeof id === 'string' && id !== ''))];
  if (unique.length === 0) return 0;
  const result = await db.query(
    `UPDATE ${TABLE} SET archived = TRUE
      WHERE owner_id = $1 AND archived = FALSE
        AND id IN (SELECT jsonb_array_elements_text($2::jsonb))
      RETURNING id`,
    [ownerId, JSON.stringify(unique)],
  );
  return result.rows.length;
}

/** The caller's open mistakes for one concept, newest first (thin wrapper). */
export async function mistakesForConcept(
  db: MistakeQueryable,
  ownerId: string,
  conceptId: string,
  learnerKey?: string,
): Promise<Mistake[]> {
  return listMistakes(db, {
    ownerId,
    ...(learnerKey === undefined ? {} : { learnerKey }),
    conceptId,
    includeArchived: false,
    limit: MISTAKE_LIST_LIMIT_MAX,
  });
}
