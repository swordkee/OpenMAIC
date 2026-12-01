import { describe, expect, test } from 'vitest';

import { IllegalStudyTransitionError } from '@/lib/study/loop';
import {
  InvalidStudyEventDataError,
  createLocalStudySessionStore,
  createSession,
  reduceSession,
  studySessionKey,
  type AnswerRecord,
  type DiagnosisResult,
  type RetestResult,
  type StudyItem,
  type StudyStorage,
} from '@/lib/study/session';

const FIXED_NOW = new Date('2026-12-01T10:00:00.000Z');

function answer(itemId: string, correct: boolean): AnswerRecord {
  return {
    itemId,
    answer: `answer-${itemId}`,
    score: correct ? 1 : 0,
    comment: correct ? '正确' : '需要复盘',
    correct,
  };
}

const ITEMS: StudyItem[] = [
  { id: 'q1', question: '概念一？', points: 1 },
  { id: 'q2', question: '概念二？', points: 1 },
  { id: 'q3', question: '概念三？', points: 1 },
];

function diagnosis(): DiagnosisResult {
  const answers = [answer('q1', true), answer('q2', false), answer('q3', false)];
  return {
    answers,
    initialMastery: 1 / 3,
    diagnosedAt: FIXED_NOW.toISOString(),
  };
}

function startedSession() {
  const initial = { ...createSession('course-a', FIXED_NOW), items: ITEMS };
  return reduceSession(initial, 'DIAGNOSE_COMPLETE', { diagnosis: diagnosis() }, FIXED_NOW);
}

class MemoryStorage implements StudyStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null {
    return this.values.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    this.values.set(key, value);
  }
  removeItem(key: string): void {
    this.values.delete(key);
  }
}

describe('study session', () => {
  test('a new session starts at diagnose with no results', () => {
    expect(createSession('course-a', FIXED_NOW)).toEqual({
      sessionId: 'study:course-a',
      courseId: 'course-a',
      stage: 'diagnose',
      items: [],
      diagnosis: null,
      practiceAnswers: [],
      mistakeIds: [],
      retest: null,
      updatedAt: FIXED_NOW.toISOString(),
    });
  });

  test('first diagnosis -> practice -> review -> retest -> done closes the loop', () => {
    let session = startedSession();
    expect(session.stage).toBe('practice');
    expect(session.mistakeIds).toEqual(['q2', 'q3']);
    expect(session.diagnosis?.initialMastery).toBeCloseTo(1 / 3);

    // One mistake fixed in practice; the other remains open for review/retest.
    session = reduceSession(
      session,
      'PRACTICE_COMPLETE',
      { answers: [answer('q2', true), answer('q3', false)] },
      FIXED_NOW,
    );
    expect(session.stage).toBe('review');
    expect(session.mistakeIds).toEqual(['q3']);
    expect(session.practiceAnswers).toHaveLength(2);

    session = reduceSession(session, 'REVIEW_COMPLETE', {}, FIXED_NOW);
    expect(session.stage).toBe('retest');

    const retest: RetestResult = {
      answers: [answer('q3', true)],
      passed: true,
      score: 1,
      retestedAt: FIXED_NOW.toISOString(),
    };
    session = reduceSession(session, 'RETEST_PASSED', { retest }, FIXED_NOW);
    expect(session.stage).toBe('done');
    expect(session.retest).toEqual(retest);
    expect(session.mistakeIds).toEqual([]);
  });

  test('a failed retest returns to practice with only the still-wrong items', () => {
    let session = startedSession();
    session = reduceSession(
      session,
      'PRACTICE_COMPLETE',
      { answers: [answer('q2', true)] },
      FIXED_NOW,
    );
    session = reduceSession(session, 'REVIEW_COMPLETE', {}, FIXED_NOW);

    const retest: RetestResult = {
      answers: [answer('q3', false)],
      passed: false,
      score: 0,
      retestedAt: FIXED_NOW.toISOString(),
    };
    session = reduceSession(session, 'RETEST_FAILED', { retest }, FIXED_NOW);
    expect(session.stage).toBe('practice');
    expect(session.mistakeIds).toEqual(['q3']);
    expect(session.practiceAnswers).toEqual([]);
    expect(session.retest?.passed).toBe(false);
  });

  test('illegal events are rejected without touching the session', () => {
    const session = startedSession();
    expect(() => reduceSession(session, 'RETEST_PASSED', {}, FIXED_NOW)).toThrow(
      IllegalStudyTransitionError,
    );
    expect(session.stage).toBe('practice');
    expect(session.mistakeIds).toEqual(['q2', 'q3']);
  });

  test('legal events with missing or contradictory payloads are rejected', () => {
    const initial = createSession('course-a', FIXED_NOW);
    expect(() => reduceSession(initial, 'DIAGNOSE_COMPLETE', {}, FIXED_NOW)).toThrow(
      InvalidStudyEventDataError,
    );
    const reviewing = reduceSession(
      reduceSession(startedSession(), 'PRACTICE_COMPLETE', {}, FIXED_NOW),
      'REVIEW_COMPLETE',
      {},
      FIXED_NOW,
    );
    expect(() =>
      reduceSession(
        reviewing,
        'RETEST_PASSED',
        { retest: { answers: [], passed: false, score: 0, retestedAt: FIXED_NOW.toISOString() } },
        FIXED_NOW,
      ),
    ).toThrow(InvalidStudyEventDataError);
  });

  test('skipped practice items stay in the mistake list', () => {
    const session = startedSession();
    const next = reduceSession(
      session,
      'PRACTICE_COMPLETE',
      { answers: [answer('q2', true)] },
      FIXED_NOW,
    );
    expect(next.mistakeIds).toEqual(['q3']);
  });

  test('local persistence round-trips, clears and fails closed on bad data', () => {
    const storage = new MemoryStorage();
    const store = createLocalStudySessionStore(storage);
    const session = startedSession();

    expect(store.load('course-a')).toBeNull();
    store.save(session);
    expect(storage.values.has(studySessionKey('course-a'))).toBe(true);
    expect(store.load('course-a')).toEqual(session);
    // A different course never reads another course's loop.
    expect(store.load('course-b')).toBeNull();

    storage.values.set(studySessionKey('course-a'), '{not json');
    expect(store.load('course-a')).toBeNull();
    storage.values.set(
      studySessionKey('course-a'),
      JSON.stringify({ ...session, stage: 'grading' }),
    );
    expect(store.load('course-a')).toBeNull();

    store.save(session);
    store.clear('course-a');
    expect(store.load('course-a')).toBeNull();
  });

  test('restart from done clears results but keeps the course-scoped session id', () => {
    let session = startedSession();
    session = reduceSession(
      session,
      'PRACTICE_COMPLETE',
      { answers: [answer('q2', true), answer('q3', true)] },
      FIXED_NOW,
    );
    session = reduceSession(session, 'REVIEW_COMPLETE', {}, FIXED_NOW);
    session = reduceSession(
      session,
      'RETEST_PASSED',
      {
        retest: {
          answers: [answer('q1', true)],
          passed: true,
          score: 1,
          retestedAt: FIXED_NOW.toISOString(),
        },
      },
      FIXED_NOW,
    );
    expect(session.stage).toBe('done');

    const restarted = reduceSession(session, 'RESTART', {}, FIXED_NOW);
    expect(restarted.sessionId).toBe(session.sessionId);
    expect(restarted.stage).toBe('diagnose');
    expect(restarted.diagnosis).toBeNull();
    expect(restarted.mistakeIds).toEqual([]);
  });
});
