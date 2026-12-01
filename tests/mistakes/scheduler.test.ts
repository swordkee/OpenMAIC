/**
 * P0-2 review scheduler: pure ordering and due-date rules.
 *
 * Every case passes an explicit `now`, so no test depends on the wall clock.
 * The counter-example locks are the ones that would go green if the scheduler
 * forgot the review interval (a just-reviewed item reappearing) or the error
 * frequency (a rarer error outranking a repeated one).
 */
import { describe, expect, it } from 'vitest';

import type { Mistake } from '@/lib/mistakes/model';
import {
  DAY_MS,
  REVIEW_INTERVAL_DAYS,
  summarizeErrorTags,
  nextReviewAt,
  planReview,
  reviewIntervalDays,
  toReviewTask,
} from '@/lib/mistakes/scheduler';

const NOW = Date.UTC(2026, 5, 1, 12, 0, 0);

function mistake(overrides: Partial<Mistake> = {}): Mistake {
  return {
    id: 'm-1',
    ownerId: 'owner-a',
    learnerKey: 'owner-a',
    stageId: 'stage-1',
    sceneId: 'scene-1',
    conceptIds: ['fraction'],
    question: 'q',
    standardAnswer: 'a',
    studentAnswer: 'b',
    errorTags: [],
    difficulty: 3,
    source: 'quiz-grade',
    createdAt: NOW - 10 * DAY_MS,
    reviewCount: 0,
    lastReviewedAt: null,
    archived: false,
    ...overrides,
  };
}

describe('reviewIntervalDays', () => {
  it('follows the spacing schedule and clamps at the end', () => {
    expect(REVIEW_INTERVAL_DAYS).toEqual([0, 1, 3, 7, 14, 30]);
    expect(reviewIntervalDays(0)).toBe(0);
    expect(reviewIntervalDays(1)).toBe(1);
    expect(reviewIntervalDays(5)).toBe(30);
    expect(reviewIntervalDays(99)).toBe(30);
    expect(reviewIntervalDays(-3)).toBe(0);
  });
});

describe('planReview', () => {
  it('returns an unreviewed mistake at once, and a reviewed one only when due', () => {
    const fresh = mistake({ id: 'fresh' });
    const justReviewed = mistake({
      id: 'just-reviewed',
      reviewCount: 1,
      lastReviewedAt: NOW - 1000,
    });
    const dueYesterday = mistake({
      id: 'due',
      reviewCount: 1,
      lastReviewedAt: NOW - DAY_MS - 1000,
    });

    const plan = planReview([fresh, justReviewed, dueYesterday], { now: NOW });
    const ids = plan.candidates.map((candidate) => candidate.mistakeId);
    expect(ids).toContain('fresh');
    expect(ids).toContain('due');
    // Counter-example lock: were the interval ignored (or lastReviewedAt
    // dropped), the just-reviewed item would be scheduled again immediately.
    expect(ids).not.toContain('just-reviewed');
    expect(nextReviewAt(justReviewed)).toBeGreaterThan(NOW);
  });

  it('orders by error-tag frequency first, then by how overdue', () => {
    const repeatedTag = mistake({
      id: 'repeated',
      errorTags: ['sign'],
      createdAt: NOW - DAY_MS,
    });
    const otherTag = mistake({ id: 'other', errorTags: ['sign'], createdAt: NOW - 2 * DAY_MS });
    const rareTag = mistake({
      id: 'rare',
      errorTags: ['unit'],
      createdAt: NOW - 40 * DAY_MS,
    });

    const plan = planReview([rareTag, otherTag, repeatedTag], { now: NOW });
    // 'sign' occurs twice, 'unit' once: the repeated error wins even though
    // the rare one is 40 days overdue. Ignoring frequency flips this order.
    expect(plan.candidates.map((candidate) => candidate.mistakeId)).toEqual([
      'other',
      'repeated',
      'rare',
    ]);
    expect(plan.candidates[0].errorWeight).toBe(2);
    expect(plan.candidates[2].errorWeight).toBe(1);
  });

  it('breaks a frequency tie by overdue days, then by due time', () => {
    const older = mistake({ id: 'older', createdAt: NOW - 5 * DAY_MS });
    const newer = mistake({ id: 'newer', createdAt: NOW - DAY_MS });
    const plan = planReview([newer, older], { now: NOW });
    expect(plan.candidates.map((candidate) => candidate.mistakeId)).toEqual(['older', 'newer']);
    expect(plan.candidates[0].overdueDays).toBe(5);
  });

  it('never schedules archived mistakes', () => {
    const plan = planReview([mistake({ archived: true })], { now: NOW });
    expect(plan.candidates).toHaveLength(0);
    expect(plan.scanned).toBe(0);
  });

  it('honours the limit and the per-concept cap', () => {
    const sameConcept = Array.from({ length: 5 }, (_, index) =>
      mistake({ id: `same-${index}`, conceptIds: ['fraction'], createdAt: NOW - index * DAY_MS }),
    );
    const otherConcept = mistake({ id: 'other', conceptIds: ['ratio'], createdAt: NOW });

    const capped = planReview([...sameConcept, otherConcept], {
      now: NOW,
      limit: 10,
      maxPerConcept: 2,
    });
    const fractionCount = capped.candidates.filter((c) => c.conceptIds.includes('fraction')).length;
    expect(fractionCount).toBe(2);
    expect(capped.candidates.map((c) => c.mistakeId)).toContain('other');

    const limited = planReview([...sameConcept, otherConcept], { now: NOW, limit: 3 });
    expect(limited.candidates).toHaveLength(3);
    expect(limited.due).toBe(6);
  });

  it('is deterministic for the same inputs', () => {
    const items = [
      mistake({ id: 'b', errorTags: ['x'], createdAt: NOW - DAY_MS }),
      mistake({ id: 'a', errorTags: ['x'], createdAt: NOW - DAY_MS }),
    ];
    const first = planReview(items, { now: NOW });
    const second = planReview([...items].reverse(), { now: NOW });
    expect(first.candidates.map((c) => c.mistakeId)).toEqual(
      second.candidates.map((c) => c.mistakeId),
    );
    // Same priority and due time: the id is the stable tie-break.
    expect(first.candidates.map((c) => c.mistakeId)).toEqual(['a', 'b']);
  });

  it('summarizeErrorTags counts across the bank, most frequent first', () => {
    const summary = summarizeErrorTags([
      mistake({ errorTags: ['sign', 'unit'] }),
      mistake({ errorTags: ['sign'] }),
      mistake({ errorTags: [] }),
    ]);
    expect(summary).toEqual([
      { tag: 'sign', count: 2 },
      { tag: 'unit', count: 1 },
    ]);
  });

  it('describes a candidate as a quiz-generation task without leaking the owner id', () => {
    const plan = planReview([mistake({ id: 'task', conceptIds: ['c1'], errorTags: ['sign'] })], {
      now: NOW,
    });
    const task = toReviewTask(plan.candidates[0]);
    expect(task).toMatchObject({
      kind: 'mistake-review',
      mistakeId: 'task',
      learnerKey: 'owner-a',
      conceptIds: ['c1'],
      errorTags: ['sign'],
    });
    expect('ownerId' in task).toBe(false);
  });
});
