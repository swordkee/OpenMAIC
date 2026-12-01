/**
 * The same store against a real engine (embedded PGlite, the deployment's
 * PostgreSQL): proves the DDL and every statement actually run, that
 * `recordObservation` is atomic, and that isolation holds in SQL, not just in
 * the in-memory fake.
 */
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  createLearnerModelStore,
  ensureLearnerModelSchema,
  type LearnerModelQueryable,
  type LearnerModelWithTransaction,
} from '@/lib/learner-model/store';

let db: PGlite;
let queryable: LearnerModelQueryable;
let withTransaction: LearnerModelWithTransaction;

const A = { ownerId: 'owner-a', learnerKey: 'anon:learner-1' };
const B = { ownerId: 'owner-b', learnerKey: 'anon:learner-1' };

beforeAll(async () => {
  db = new PGlite();
  await db.waitReady;
  queryable = {
    query: async <TRow extends Record<string, unknown> = Record<string, unknown>>(
      text: string,
      params?: unknown[],
    ) => (await db.query<TRow>(text, params)) as { rows: TRow[] },
  };
  withTransaction = async (body) => {
    await queryable.query('BEGIN');
    try {
      const value = await body(queryable);
      await queryable.query('COMMIT');
      return value;
    } catch (error) {
      await queryable.query('ROLLBACK');
      throw error;
    }
  };
});

afterAll(async () => {
  await db.close();
});

describe('learner model on PGlite', () => {
  it('creates the schema idempotently', async () => {
    await ensureLearnerModelSchema(queryable);
    await ensureLearnerModelSchema(queryable);
    const tables = await queryable.query<{ table_name: string }>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = 'public' AND table_name LIKE 'learner_%'
        ORDER BY table_name`,
    );
    expect(tables.rows.map((row) => row.table_name)).toEqual([
      'learner_concepts',
      'learner_events',
      'learner_profiles',
    ]);
  });

  it('round-trips profile, mastery and events, isolated per owner', async () => {
    const store = createLearnerModelStore({ queryable, withTransaction });

    const profile = await store.upsertProfile(A, {
      stage: 'senior',
      subject: 'physics',
      goals: ['understand forces'],
      preferences: { prefersExamples: true },
    });
    expect(profile.ownerId).toBe('owner-a');
    expect(profile.createdAt).toBeGreaterThan(0);

    const merged = await store.upsertProfile(A, { subject: 'math' });
    expect(merged.stage).toBe('senior');
    expect(merged.subject).toBe('math');

    const mastery = await store.upsertMastery(A, {
      conceptId: 'newton-second-law',
      score: 0.4,
      confidence: 0.7,
      evidence: [{ kind: 'quiz', sourceId: 'quiz-1', at: 1 }],
    });
    expect(mastery.evidence).toHaveLength(1);

    const eventOne = await store.appendEvent(A, {
      kind: 'quiz_attempt',
      payload: { correct: false },
      sceneId: 'scene-1',
    });
    const eventTwo = await store.appendEvent(A, { kind: 'chat_turn' });
    expect(eventTwo.id).toBeGreaterThan(eventOne.id);
    expect((await store.listEvents(A)).map((event) => event.id)).toEqual([
      eventOne.id,
      eventTwo.id,
    ]);

    // Another owner with the same learner key sees nothing.
    expect(await store.getProfile(B)).toBeNull();
    expect(await store.listMastery(B)).toEqual([]);
    expect(await store.listEvents(B)).toEqual([]);
  });

  it('rolls back a mastery write when the accompanying event is refused', async () => {
    const store = createLearnerModelStore({ queryable, withTransaction });
    const scope = { ownerId: 'owner-tx', learnerKey: 'anon:tx' };
    await expect(
      store.recordObservation(scope, {
        mastery: { conceptId: 'atomic', score: 0.2 },
        event: { kind: 'note', at: 0 },
      }),
    ).rejects.toThrow();
    expect(await store.getMastery(scope, 'atomic')).toBeNull();
  });
});
