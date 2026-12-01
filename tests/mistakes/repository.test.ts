/**
 * P0-2 mistake bank: persistence + owner isolation.
 *
 * These run against real embedded PostgreSQL (PGlite), not a fake: the
 * `$n`-only SQL, the JSON-text columns and the single-statement review update
 * are exactly what production runs.
 *
 * The isolation tests are counter-example locks: each one is written so that
 * dropping `owner_id = $1` from the corresponding statement (or comparing the
 * owner in JS after an unscoped read) turns it red.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PGlite } from '@electric-sql/pglite';

import { MISTAKE_MASTERY_REVIEWS, type NewMistake } from '@/lib/mistakes/model';
import {
  appendMistake,
  archiveMistake,
  archiveMistakes,
  ensureMistakeSchema,
  listMistakes,
  mistakesByConcept,
  recordReview,
  type MistakeQueryable,
} from '@/lib/mistakes/repository';

let pglite: PGlite;
let db: MistakeQueryable;

beforeAll(async () => {
  pglite = new PGlite();
  const instance = pglite as unknown as {
    query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
  };
  db = { query: (text, params) => instance.query(text, params) };
  await ensureMistakeSchema(db);
});

afterAll(async () => {
  await pglite.close();
});

const T0 = Date.UTC(2026, 0, 1, 8, 0, 0);

function mistake(overrides: Partial<NewMistake> = {}): NewMistake {
  return {
    ownerId: 'owner-a',
    learnerKey: 'owner-a',
    stageId: 'stage-1',
    sceneId: 'scene-1',
    conceptIds: ['concept-fraction'],
    question: '1/2 + 1/3 = ?',
    standardAnswer: '5/6',
    studentAnswer: '2/5',
    errorTags: ['denominator'],
    difficulty: 3,
    source: 'quiz-grade',
    ...overrides,
  };
}

describe('ensureMistakeSchema', () => {
  it('is idempotent: running it again creates nothing and touches no row', async () => {
    const row = await appendMistake(db, mistake(), T0);
    await ensureMistakeSchema(db);
    await ensureMistakeSchema(db);
    const rows = await listMistakes(db, { ownerId: 'owner-a' });
    expect(rows.some((entry) => entry.id === row.id)).toBe(true);
  });
});

describe('appendMistake / listMistakes', () => {
  it('round-trips every field, normalizing lists and timestamps', async () => {
    const stored = await appendMistake(
      db,
      mistake({
        ownerId: 'owner-roundtrip',
        learnerKey: 'owner-roundtrip',
        conceptIds: ['  concept-a  ', 'concept-a', 'concept-b'],
        errorTags: ['sign', 'sign', 'careless'],
        difficulty: 4,
        source: 'quiz-grade',
      }),
      T0,
    );

    expect(stored.ownerId).toBe('owner-roundtrip');
    expect(stored.conceptIds).toEqual(['concept-a', 'concept-b']);
    expect(stored.errorTags).toEqual(['sign', 'careless']);
    expect(stored.difficulty).toBe(4);
    expect(stored.createdAt).toBe(T0);
    expect(stored.reviewCount).toBe(0);
    expect(stored.lastReviewedAt).toBeNull();
    expect(stored.archived).toBe(false);

    const [again] = await listMistakes(db, { ownerId: 'owner-roundtrip' });
    expect(again).toEqual(stored);
  });

  it('newest first', async () => {
    await appendMistake(db, mistake({ ownerId: 'o-order', learnerKey: 'o-order' }), T0);
    await appendMistake(db, mistake({ ownerId: 'o-order', learnerKey: 'o-order' }), T0 + 1000);
    const rows = await listMistakes(db, { ownerId: 'o-order' });
    expect(rows[0].createdAt).toBeGreaterThan(rows[1].createdAt);
  });
});

describe('owner isolation (counter-example locks)', () => {
  const ownerA1 = 'iso-owner-a';
  const ownerA2 = 'iso-owner-b';
  let row: Awaited<ReturnType<typeof appendMistake>>;

  beforeAll(async () => {
    row = await appendMistake(
      db,
      mistake({ ownerId: ownerA1, learnerKey: 'learner-1', conceptIds: ['c1'] }),
      T0,
    );
    await appendMistake(
      db,
      mistake({ ownerId: ownerA1, learnerKey: 'learner-2', conceptIds: ['c1'] }),
      T0 + 1,
    );
    await appendMistake(
      db,
      mistake({ ownerId: ownerA2, learnerKey: 'learner-1', conceptIds: ['c1'] }),
      T0 + 2,
    );
  });

  it('a list never returns another owner’s rows, even with the same learnerKey', async () => {
    const forA = await listMistakes(db, { ownerId: ownerA1 });
    const forB = await listMistakes(db, { ownerId: ownerA2 });
    expect(forA).toHaveLength(2);
    expect(forB).toHaveLength(1);
    expect(new Set(forA.map((m) => m.ownerId))).toEqual(new Set([ownerA1]));
    expect(new Set(forB.map((m) => m.ownerId))).toEqual(new Set([ownerA2]));
  });

  it('learnerKey narrows within an owner and never crosses it', async () => {
    const narrowed = await listMistakes(db, { ownerId: ownerA1, learnerKey: 'learner-1' });
    expect(narrowed).toHaveLength(1);
    // It is this owner's learner-1 row, and not the other owner's row of the
    // same learner key (which the type-level owner filter must exclude).
    expect(narrowed[0].id).toBe(row.id);
    expect(narrowed[0].ownerId).toBe(ownerA1);
    const other = await listMistakes(db, { ownerId: ownerA2, learnerKey: 'learner-1' });
    expect(other[0].id).not.toBe(row.id);
  });

  it('archiving another owner’s id changes nothing', async () => {
    expect(await archiveMistake(db, ownerA2, row.id)).toBe(false);
    expect(await archiveMistakes(db, ownerA2, [row.id])).toBe(0);
    const stillOpen = await listMistakes(db, { ownerId: ownerA1, learnerKey: 'learner-1' });
    expect(stillOpen[0].archived).toBe(false);
  });

  it('reviewing another owner’s id counts nothing and archives nothing', async () => {
    const updated = await recordReview(db, ownerA2, [row.id], { correct: true });
    expect(updated).toHaveLength(0);
    const [unchanged] = await listMistakes(db, { ownerId: ownerA1, learnerKey: 'learner-1' });
    expect(unchanged.reviewCount).toBe(0);
    expect(unchanged.lastReviewedAt).toBeNull();
  });

  it('reviewing with a foreign learnerKey inside the owner counts nothing', async () => {
    const updated = await recordReview(db, ownerA1, [row.id], {
      correct: true,
      learnerKey: 'learner-2',
    });
    expect(updated).toHaveLength(0);
  });

  it('concept aggregation is owner-scoped', async () => {
    const groupsA = await mistakesByConcept(db, { ownerId: ownerA1 });
    const groupsB = await mistakesByConcept(db, { ownerId: ownerA2 });
    expect(groupsA).toHaveLength(1);
    expect(groupsA[0].count).toBe(2);
    expect(groupsB).toHaveLength(1);
    expect(groupsB[0].count).toBe(1);
    expect(groupsA[0].mistakeIds).not.toContain(groupsB[0].mistakeIds[0]);
  });
});

describe('mistakesByConcept', () => {
  it('groups by concept, most frequent first, and keeps unclassified practice', async () => {
    const ownerId = 'concept-owner';
    await appendMistake(db, mistake({ ownerId, learnerKey: ownerId, conceptIds: ['a'] }), T0);
    await appendMistake(db, mistake({ ownerId, learnerKey: ownerId, conceptIds: ['a'] }), T0 + 1);
    await appendMistake(
      db,
      mistake({ ownerId, learnerKey: ownerId, conceptIds: ['a', 'b'] }),
      T0 + 2,
    );
    await appendMistake(db, mistake({ ownerId, learnerKey: ownerId, conceptIds: [] }), T0 + 3);

    const groups = await mistakesByConcept(db, { ownerId });
    expect(groups.map((group) => [group.conceptId, group.count])).toEqual([
      ['a', 3],
      ['b', 1],
      ['', 1],
    ]);
    expect(groups[0].mistakeIds).toHaveLength(3);
    expect(groups[0].errorTags).toEqual(['denominator']);
  });

  it('filters a single concept through JSON containment', async () => {
    const ownerId = 'concept-filter-owner';
    await appendMistake(db, mistake({ ownerId, learnerKey: ownerId, conceptIds: ['x'] }), T0);
    await appendMistake(db, mistake({ ownerId, learnerKey: ownerId, conceptIds: ['y'] }), T0);
    const rows = await listMistakes(db, { ownerId, conceptId: 'x' });
    expect(rows).toHaveLength(1);
    expect(rows[0].conceptIds).toEqual(['x']);
  });
});

describe('recordReview', () => {
  it('counts attempts, archives on the mastery threshold only when correct', async () => {
    const ownerId = 'review-owner';
    const entry = await appendMistake(db, mistake({ ownerId, learnerKey: ownerId }), T0);

    let updated = await recordReview(db, ownerId, [entry.id], {
      correct: false,
      reviewedAt: T0 + 1000,
    });
    expect(updated[0].reviewCount).toBe(1);
    expect(updated[0].lastReviewedAt).toBe(T0 + 1000);
    expect(updated[0].archived).toBe(false);

    for (let i = 1; i < MISTAKE_MASTERY_REVIEWS; i += 1) {
      updated = await recordReview(db, ownerId, [entry.id], {
        correct: true,
        reviewedAt: T0 + 2000 + i,
      });
    }
    expect(updated[0].reviewCount).toBe(MISTAKE_MASTERY_REVIEWS);
    expect(updated[0].archived).toBe(true);

    // Archived rows stay in the bank but out of the default list.
    const open = await listMistakes(db, { ownerId });
    expect(open).toHaveLength(0);
    const all = await listMistakes(db, { ownerId, includeArchived: true });
    expect(all).toHaveLength(1);
  });

  it('never archives on a wrong answer, however many attempts', async () => {
    const ownerId = 'review-wrong-owner';
    const entry = await appendMistake(db, mistake({ ownerId, learnerKey: ownerId }), T0);
    for (let i = 0; i < MISTAKE_MASTERY_REVIEWS + 2; i += 1) {
      await recordReview(db, ownerId, [entry.id], { correct: false });
    }
    const [row] = await listMistakes(db, { ownerId });
    expect(row.reviewCount).toBe(MISTAKE_MASTERY_REVIEWS + 2);
    expect(row.archived).toBe(false);
  });

  it('deduplicates ids in one call (one review per id, not per occurrence)', async () => {
    const ownerId = 'review-dedupe-owner';
    const entry = await appendMistake(db, mistake({ ownerId, learnerKey: ownerId }), T0);
    const updated = await recordReview(db, ownerId, [entry.id, entry.id, entry.id], {
      correct: false,
    });
    expect(updated).toHaveLength(1);
    expect(updated[0].reviewCount).toBe(1);
  });
});
