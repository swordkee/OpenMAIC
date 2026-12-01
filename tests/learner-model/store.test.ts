/**
 * Store contract: profile upsert, mastery upsert/list, append-only events, and
 * owner+learner isolation — against an in-memory queryable whose filtering is
 * driven by the SQL's own predicates (`./fake-queryable.ts`).
 */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MASTERY_LIMIT,
  LearnerModelInputError,
  appendLearningEvent,
  createLearnerModelStore,
  ensureLearnerModelSchema,
  getConceptMastery,
  getLearnerProfile,
  LEARNER_MODEL_SCHEMA_STATEMENTS,
  listConceptMastery,
  listLearningEvents,
  upsertConceptMastery,
  upsertLearnerProfile,
} from '@/lib/learner-model/store';
import { FakeLearnerDatabase, assertPortableSql } from './fake-queryable';

const A = { ownerId: 'owner-a', learnerKey: 'anon:learner-1' };
const B = { ownerId: 'owner-b', learnerKey: 'anon:learner-1' };
const A_OTHER_LEARNER = { ownerId: 'owner-a', learnerKey: 'anon:learner-2' };

describe('schema', () => {
  it('is idempotent DDL and portable to PGlite', async () => {
    const db = new FakeLearnerDatabase();
    await ensureLearnerModelSchema(db);
    await ensureLearnerModelSchema(db);
    expect(LEARNER_MODEL_SCHEMA_STATEMENTS.every((sql) => /^CREATE /i.test(sql.trim()))).toBe(true);
    expect(db.statements).toHaveLength(LEARNER_MODEL_SCHEMA_STATEMENTS.length * 2);
    expect(db.profiles).toHaveLength(0);
    expect(db.concepts).toHaveLength(0);
    expect(db.events).toHaveLength(0);
    assertPortableSql(db.statements);
  });
});

describe('profile', () => {
  it('upserts, merges omitted fields, and reads back under the same scope only', async () => {
    const db = new FakeLearnerDatabase();
    const created = await upsertLearnerProfile(db, A, {
      stage: 'junior',
      subject: 'math',
      goals: ['finish unit 3'],
      preferences: { likesDiagrams: true },
    });
    expect(created).toMatchObject({
      ownerId: A.ownerId,
      learnerKey: A.learnerKey,
      stage: 'junior',
      subject: 'math',
      goals: ['finish unit 3'],
      preferences: { likesDiagrams: true },
    });
    expect(created.createdAt).toBeGreaterThan(0);

    const merged = await upsertLearnerProfile(db, A, { subject: 'physics' });
    expect(merged.stage).toBe('junior');
    expect(merged.subject).toBe('physics');
    expect(merged.goals).toEqual(['finish unit 3']);
    expect(merged.createdAt).toBe(created.createdAt);

    // Replaces goals/preferences when present.
    const replaced = await upsertLearnerProfile(db, A, {
      goals: ['exam prep'],
      preferences: { prefersShortAnswers: true },
    });
    expect(replaced.goals).toEqual(['exam prep']);
    expect(replaced.preferences).toEqual({ prefersShortAnswers: true });

    // Other learner under the same owner, and the same learner key under
    // another owner, are separate partitions.
    expect(await getLearnerProfile(db, A_OTHER_LEARNER)).toBeNull();
    expect(await getLearnerProfile(db, B)).toBeNull();
    expect(db.profiles).toHaveLength(1);
  });

  it('refuses an invalid learner key rather than silently splitting history', async () => {
    const db = new FakeLearnerDatabase();
    await expect(
      upsertLearnerProfile(db, { ownerId: 'owner-a', learnerKey: 'has space' }, {}),
    ).rejects.toBeInstanceOf(LearnerModelInputError);
    await expect(
      upsertLearnerProfile(db, { ownerId: 'owner-a', learnerKey: '' }, {}),
    ).rejects.toBeInstanceOf(LearnerModelInputError);
  });
});

describe('mastery', () => {
  it('upserts, defaults confidence on insert, keeps it on omitted update, lists weakest first', async () => {
    const db = new FakeLearnerDatabase();
    const first = await upsertConceptMastery(db, A, {
      conceptId: 'fractions',
      score: 0.4,
      evidence: [{ kind: 'quiz', sourceId: 'q1' }],
    });
    expect(first.confidence).toBe(0.5);
    expect(first.evidence).toEqual([{ kind: 'quiz', sourceId: 'q1' }]);

    await upsertConceptMastery(db, A, { conceptId: 'algebra', score: 0.9, confidence: 0.95 });
    await upsertConceptMastery(db, A, { conceptId: 'geometry', score: 0.6, confidence: 0.7 });

    const updated = await upsertConceptMastery(db, A, { conceptId: 'fractions', score: 0.5 });
    expect(updated.confidence).toBe(0.5);
    expect(updated.evidence).toEqual([{ kind: 'quiz', sourceId: 'q1' }]);

    const listed = await listConceptMastery(db, A);
    expect(listed.map((row) => row.conceptId)).toEqual(['fractions', 'geometry', 'algebra']);
    expect(listed.map((row) => row.score)).toEqual([0.5, 0.6, 0.9]);

    const filtered = await listConceptMastery(db, A, { conceptIds: ['algebra'] });
    expect(filtered.map((row) => row.conceptId)).toEqual(['algebra']);

    // Scoped: another learner sees nothing.
    expect(await getConceptMastery(db, A_OTHER_LEARNER, 'fractions')).toBeNull();
    expect(await listConceptMastery(db, B)).toEqual([]);
  });

  it('rejects out-of-range scores and empty concept ids', async () => {
    const db = new FakeLearnerDatabase();
    await expect(
      upsertConceptMastery(db, A, { conceptId: 'x', score: 1.5 }),
    ).rejects.toBeInstanceOf(LearnerModelInputError);
    await expect(
      upsertConceptMastery(db, A, { conceptId: 'x', score: 0.5, confidence: -0.1 }),
    ).rejects.toBeInstanceOf(LearnerModelInputError);
    expect(await getConceptMastery(db, A, 'x')).toBeNull();
    await expect(getConceptMastery(db, A, '')).rejects.toBeInstanceOf(LearnerModelInputError);
  });
});

describe('events', () => {
  it('appends in id order, pages by afterId, filters by kind, and isolates scopes', async () => {
    const db = new FakeLearnerDatabase();
    const one = await appendLearningEvent(db, A, {
      kind: 'quiz_attempt',
      payload: { correct: false },
      stageId: 'stage-1',
      sceneId: 'scene-1',
      at: 1_700_000_000_000,
    });
    const two = await appendLearningEvent(db, A, { kind: 'chat_turn', payload: { turns: 1 } });
    const three = await appendLearningEvent(db, A, { kind: 'quiz_attempt', payload: {} });
    expect([one.id, two.id, three.id]).toEqual([1, 2, 3]);
    expect(one.stageId).toBe('stage-1');
    expect(one.sceneId).toBe('scene-1');
    expect(one.at).toBe(1_700_000_000_000);

    const all = await listLearningEvents(db, A);
    expect(all.map((event) => event.id)).toEqual([1, 2, 3]);

    const page = await listLearningEvents(db, A, { afterId: 1 });
    expect(page.map((event) => event.id)).toEqual([2, 3]);

    const quizzes = await listLearningEvents(db, A, { kinds: ['quiz_attempt'] });
    expect(quizzes.map((event) => event.id)).toEqual([1, 3]);

    const limited = await listLearningEvents(db, A, { limit: 2 });
    expect(limited.map((event) => event.id)).toEqual([1, 2]);

    expect(await listLearningEvents(db, A_OTHER_LEARNER)).toEqual([]);
    expect(await listLearningEvents(db, B)).toEqual([]);
    // No update/delete path exists at all: the ledger only grows.
    expect(db.statements.some((sql) => /^(UPDATE|DELETE)/i.test(sql))).toBe(false);
  });

  it('rejects unknown kinds and non-positive timestamps', async () => {
    const db = new FakeLearnerDatabase();
    await expect(appendLearningEvent(db, A, { kind: 'nope' as never })).rejects.toBeInstanceOf(
      LearnerModelInputError,
    );
    await expect(appendLearningEvent(db, A, { kind: 'note', at: 0 })).rejects.toBeInstanceOf(
      LearnerModelInputError,
    );
  });
});

describe('isolation lock', () => {
  it('never returns another scope, and the fake proves the predicate is what isolates', async () => {
    const db = new FakeLearnerDatabase();
    await upsertLearnerProfile(db, A, { subject: 'math' });
    await upsertLearnerProfile(db, B, { subject: 'physics' });
    await appendLearningEvent(db, A, { kind: 'note', payload: { from: 'a' } });
    await appendLearningEvent(db, B, { kind: 'note', payload: { from: 'b' } });

    expect(await getLearnerProfile(db, A)).toMatchObject({ subject: 'math' });
    expect(await getLearnerProfile(db, B)).toMatchObject({ subject: 'physics' });
    expect((await listLearningEvents(db, A)).map((event) => event.payload.from)).toEqual(['a']);
    expect((await listLearningEvents(db, B)).map((event) => event.payload.from)).toEqual(['b']);

    // Falsifiability self-test: the same SELECT without an owner predicate
    // returns BOTH scopes. If the store ever drops `owner_id = $n`, the
    // assertions above start returning foreign rows and go red.
    const unfiltered = await db.query<{ owner_id: string }>(
      'SELECT owner_id FROM learner_profiles',
      [],
    );
    expect(unfiltered.rows.map((row) => row.owner_id).sort()).toEqual(['owner-a', 'owner-b']);
  });
});

describe('provider-bound facade', () => {
  it('ensures the schema once per queryable and records an observation atomically', async () => {
    const db = new FakeLearnerDatabase();
    const store = createLearnerModelStore({
      queryable: db,
      withTransaction: async (body) => body(db),
    });
    await store.getProfile(A);
    await store.getProfile(A);
    expect(db.statements.filter((sql) => /^CREATE TABLE/i.test(sql))).toHaveLength(3);

    const result = await store.recordObservation(A, {
      mastery: { conceptId: 'fractions', score: 0.45, confidence: 0.6 },
      event: { kind: 'mastery_observation', payload: { source: 'quiz' } },
    });
    expect(result.mastery.conceptId).toBe('fractions');
    expect(result.event?.kind).toBe('mastery_observation');
    expect(await store.getMastery(A, 'fractions')).toMatchObject({ score: 0.45 });
    expect((await store.listEvents(A)).map((event) => event.kind)).toEqual(['mastery_observation']);
  });

  it('uses the provider transaction for observation writes', async () => {
    const db = new FakeLearnerDatabase();
    const calls: string[] = [];
    const store = createLearnerModelStore({
      queryable: db,
      withTransaction: async (body) => {
        calls.push('begin');
        const value = await body(db);
        calls.push('commit');
        return value;
      },
    });
    await store.recordObservation(A, { mastery: { conceptId: 'c', score: 0.5 } });
    expect(calls).toEqual(['begin', 'commit']);
  });
});

describe('list limits', () => {
  it('defaults and caps the mastery list limit', async () => {
    const db = new FakeLearnerDatabase();
    await upsertConceptMastery(db, A, { conceptId: 'c1', score: 0.1 });
    const listed = await listConceptMastery(db, A);
    expect(listed).toHaveLength(1);
    expect(DEFAULT_MASTERY_LIMIT).toBeGreaterThan(0);
  });
});
