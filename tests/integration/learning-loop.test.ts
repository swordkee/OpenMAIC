/**
 * End-to-end shape of the learning flow, without a running server: opening a
 * course that carries practice, grading an answer, the mistake bank and the
 * learner model receiving it, the adaptive selector ranking by that mastery,
 * and the study loop walking diagnose → practice → review → retest → done.
 *
 * The routes are the real ones (`app/api/quiz-grade/route.ts`); only their
 * seams are mocked — the owner resolution, the persistence provider (an
 * in-memory `FakeLearnerDatabase`), the model calls and the mistake writer.
 * That is deliberate: the point is the wiring between the modules, not the
 * SQL or the LLM, both of which have their own suites.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({
  ownerId: 'owner-a',
  appendedMistakes: [] as Record<string, unknown>[],
  grade: { score: 0, comment: 'ok' },
}));

const holder = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock('@/lib/server/identity/with-owner', () => ({
  authenticateRequestOwner: async () => ({
    ok: true,
    principal: { ownerId: state.ownerId },
    responseHeaders: new Headers(),
  }),
  withRequestOwner: async (
    _req: unknown,
    handle: (principal: { ownerId: string }, headers: Headers) => Promise<Response>,
  ) => handle({ ownerId: state.ownerId }, new Headers()),
}));

vi.mock('@/lib/persistence/server-provider', () => ({
  getServerPersistenceProvider: async () => ({
    pool: holder.db,
    withTransaction: async (body: (queryable: unknown) => Promise<unknown>) => body(holder.db),
  }),
}));

vi.mock('@/lib/ai/llm', () => ({
  callLLM: async () => ({ text: JSON.stringify(state.grade) }),
}));

vi.mock('@/lib/server/resolve-model', () => ({
  resolveModelFromRequest: async () => ({
    model: { name: 'fake' },
    thinkingConfig: undefined,
    serverManaged: true,
  }),
}));

vi.mock('@/lib/mistakes/repository', () => ({
  getMistakeDatabase: async () => ({}),
  appendMistake: async (_db: unknown, mistake: Record<string, unknown>) => {
    state.appendedMistakes.push(mistake);
    return mistake;
  },
}));

import { POST as gradeRoute } from '@/app/api/quiz-grade/route';
import { selectNext } from '@/lib/adaptive-learning/selector';
import { createLearnerModelStore } from '@/lib/learner-model/store';
import { readLearnerContext } from '@/lib/learner-model/server';
import { normalizeSceneOutlines } from '@/lib/server/generation/outline-schema';
import { ensurePracticeScene } from '@/lib/server/generation/steps/practice-scene';
import { LEARNER_CONTEXT_HEADING, withLearnerContext } from '@/lib/server/generation/steps/outline';
import { fetchAdaptiveOrder, mistakeRecords, summarizeMastery } from '@/lib/study/api';
import { studyItemsFromCourse } from '@/lib/study/course-items';
import { createSession, reduceSession } from '@/lib/study/session';
import type { SceneOutline } from '@/lib/types/generation';

import { FakeLearnerDatabase } from '../learner-model/fake-queryable';

const db = () => holder.db as FakeLearnerDatabase;

function learnerStore() {
  return createLearnerModelStore({
    queryable: db(),
    withTransaction: async (body) => body(db()),
  });
}

function gradeRequest(body: Record<string, unknown>): NextRequest {
  return new NextRequest('http://localhost/api/quiz-grade', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

const QUIZ_BODY = {
  question: '什么是机会成本？',
  userAnswer: '放弃的最高价值选项',
  points: 2,
  stageId: 'stage-1',
  sceneId: 'scene-1',
  learnerKey: 'anon:learner-1',
};

function outline(overrides: Partial<SceneOutline> & Pick<SceneOutline, 'id'>): SceneOutline {
  return {
    type: 'slide',
    title: 'Intro',
    description: 'An introduction.',
    keyPoints: ['One point'],
    order: 0,
    ...overrides,
  } as SceneOutline;
}

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', 'postgres://learning-flow-test');
  state.ownerId = 'owner-a';
  state.appendedMistakes = [];
  state.grade = { score: 0, comment: 'ok' };
  holder.db = new FakeLearnerDatabase();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('opening a course with practice', () => {
  it('appends one quiz scene to an outline that has none', () => {
    const result = ensurePracticeScene([outline({ id: 's1', order: 1 })], {
      languageDirective: 'Teach in Chinese.',
    });
    expect(result.added).toBe(true);
    expect(result.outlines).toHaveLength(2);
    const practice = result.outlines[1]!;
    expect(practice.type).toBe('quiz');
    expect(practice.order).toBe(2);
    expect(practice.title).toBe('随堂练习');
    expect(practice.quizConfig).toEqual({
      questionCount: 3,
      difficulty: 'medium',
      questionTypes: ['single', 'text'],
    });
    // The appended scene must survive the outline normalizer the run applies.
    const normalized = normalizeSceneOutlines(result.outlines);
    expect(normalized.ok).toBe(true);
    if (normalized.ok) expect(normalized.value[1]!.type).toBe('quiz');
  });

  it('leaves an outline that already has a quiz scene untouched', () => {
    const outlines = [outline({ id: 's1', order: 1 }), outline({ id: 'q1', type: 'quiz', order: 2 })];
    const result = ensurePracticeScene(outlines);
    expect(result.added).toBe(false);
    expect(result.outlines).toEqual(outlines);
    expect(result.outlines).not.toBe(outlines);
  });

  it('never contradicts a task-engine outline, and avoids a taken id', () => {
    expect(ensurePracticeScene([outline({ id: 's1' })], { taskEngineMode: true }).added).toBe(false);
    const collision = ensurePracticeScene([
      outline({ id: 'practice-check', order: 1 }),
      outline({ id: 's2', order: 2 }),
    ]);
    expect(collision.outlines[2]!.id).toBe('practice-check-2');
  });

  it('appends the learner context to the system prompt only when there is one', () => {
    const prompts = { system: 'SYSTEM', user: 'USER' };
    expect(withLearnerContext(prompts, '')).toBe(prompts);
    expect(withLearnerContext(prompts, '   ')).toBe(prompts);
    const enriched = withLearnerContext(prompts, 'stage: senior high school');
    expect(enriched.user).toBe('USER');
    expect(enriched.system).toContain(LEARNER_CONTEXT_HEADING);
    expect(enriched.system.startsWith('SYSTEM')).toBe(true);
    expect(enriched.system).toContain('stage: senior high school');
  });
});

describe('learner context read', () => {
  it('renders the stored profile and weakest concepts, and nothing when empty', async () => {
    const scope = { ownerId: 'owner-a', learnerKey: 'anon:learner-1' };
    const store = learnerStore();
    await store.upsertProfile(scope, { stage: 'senior', subject: 'economics', goals: ['unit 3'] });
    await store.upsertMastery(scope, { conceptId: 'scene-1', score: 0.2 });

    const text = await readLearnerContext(scope.ownerId, scope.learnerKey);
    expect(text).toContain('Learner profile');
    expect(text).toContain('senior high school');
    expect(text).toContain('scene-1');
    expect(text).toContain('needs practice');

    expect(await readLearnerContext(scope.ownerId, 'anon:someone-else')).toBe('');
    expect(await readLearnerContext(scope.ownerId, 'not a key')).toBe('');
    vi.stubEnv('DATABASE_URL', '');
    expect(await readLearnerContext(scope.ownerId, scope.learnerKey)).toBe('');
  });
});

describe('grading writes the mistake bank and the learner model', () => {
  it('files a wrong answer as a mistake and a mastery observation', async () => {
    const response = await gradeRoute(gradeRequest(QUIZ_BODY));
    const body = (await response.json()) as Record<string, unknown>;

    // The grading response is exactly what it was before the hooks existed.
    expect(body).toEqual({ success: true, score: 0, comment: 'ok' });

    expect(state.appendedMistakes).toHaveLength(1);
    expect(state.appendedMistakes[0]).toMatchObject({
      ownerId: 'owner-a',
      learnerKey: 'anon:learner-1',
      stageId: 'stage-1',
      sceneId: 'scene-1',
      source: 'quiz-grade',
    });

    const concepts = db().concepts;
    expect(concepts).toHaveLength(1);
    expect(concepts[0]).toMatchObject({
      owner_id: 'owner-a',
      learner_key: 'anon:learner-1',
      concept_id: 'scene-1',
      score: 0,
    });

    const events = db().events;
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ kind: 'quiz_attempt', stage_id: 'stage-1', scene_id: 'scene-1' });
    expect(JSON.parse(String(events[0]!.payload))).toMatchObject({ score: 0, points: 2, correct: false });
  });

  it('writes the observation for a fully correct answer without a mistake', async () => {
    state.grade = { score: 2, comment: 'good' };
    const response = await gradeRoute(gradeRequest(QUIZ_BODY));
    expect((await response.json()) as Record<string, unknown>).toEqual({
      success: true,
      score: 2,
      comment: 'good',
    });
    expect(state.appendedMistakes).toHaveLength(0);
    expect(db().concepts[0]).toMatchObject({ concept_id: 'scene-1', score: 1 });
    expect(JSON.parse(String(db().events[0]!.payload))).toMatchObject({ correct: true });
  });

  it('grades unchanged when the request carries no learner fields', async () => {
    const response = await gradeRoute(
      gradeRequest({ question: 'q', userAnswer: 'a', points: 1 }),
    );
    expect((await response.json()) as Record<string, unknown>).toEqual({
      success: true,
      score: 0,
      comment: 'ok',
    });
    expect(db().concepts).toHaveLength(0);
    expect(db().events).toHaveLength(0);
    expect(state.appendedMistakes).toHaveLength(0);
  });
});

describe('adaptive selection follows the mastery the grading wrote', () => {
  it('ranks the newly graded weak concept above an already solid one', async () => {
    const scope = { ownerId: 'owner-a', learnerKey: 'anon:learner-1' };
    await gradeRoute(gradeRequest(QUIZ_BODY)); // scene-1 → score 0
    await learnerStore().upsertMastery(scope, { conceptId: 'scene-2', score: 0.9 });

    const items = [
      { id: 'scene-2:q1', question: 'solid', points: 1, sceneId: 'scene-2', conceptIds: ['scene-2'], difficulty: 3 },
      { id: 'scene-1:q1', question: 'weak', points: 1, sceneId: 'scene-1', conceptIds: ['scene-1'], difficulty: 3 },
    ];
    const mastery = await learnerStore().listMastery(scope);
    const mistakes = mistakeRecords([
      {
        id: 'm1',
        ownerId: 'owner-a',
        learnerKey: 'anon:learner-1',
        stageId: 'stage-1',
        sceneId: 'scene-1',
        conceptIds: ['scene-1'],
        question: 'q',
        standardAnswer: '',
        studentAnswer: 'a',
        errorTags: [],
        difficulty: null,
        source: 'quiz-grade',
        createdAt: Date.now(),
        reviewCount: 0,
        lastReviewedAt: null,
        archived: false,
      },
    ]);

    // The selector is a pure function of the body the client sends; the route
    // only validates and echoes it, so the stub stands in for that hop.
    vi.stubGlobal(
      'fetch',
      vi.fn(async (_url: unknown, init?: { body?: unknown }) => {
        const body = JSON.parse(String(init?.body)) as Parameters<typeof selectNext>[0];
        return new Response(JSON.stringify(selectNext(body)), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }),
    );

    expect(summarizeMastery(mastery).score).toBeLessThan(0);
    const ordered = await fetchAdaptiveOrder({ items, mastery, mistakes });
    expect(ordered.ok).toBe(true);
    if (ordered.ok) expect(ordered.value.map((item) => item.id)).toEqual(['scene-1:q1', 'scene-2:q1']);
  });

  it('reports an unreachable ranker as a readable message instead of throwing', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('not found', { status: 404 })),
    );
    const ordered = await fetchAdaptiveOrder({ items: [], mastery: [], mistakes: [] });
    expect(ordered.ok).toBe(false);
    if (!ordered.ok) {
      expect(ordered.status).toBe(404);
      expect(ordered.message).toBe('HTTP 404');
    }
  });
});

describe('study loop over the course’s own questions', () => {
  const document = {
    stage: { id: 'stage-1', name: '经济学入门' },
    scenes: [
      { id: 'scene-0', type: 'slide', order: 0, content: { type: 'slide', canvas: {} } },
      {
        id: 'scene-1',
        type: 'quiz',
        order: 1,
        content: {
          type: 'quiz',
          questions: [
            { id: 'q1', type: 'short_answer', question: '什么是机会成本？', points: 2 },
            { id: 'q2', type: 'short_answer', question: '举例说明沉没成本。', points: 1 },
          ],
        },
      },
    ],
  };

  it('maps quiz scenes to study items keyed by their scene', () => {
    const items = studyItemsFromCourse(document);
    expect(items.map((item) => item.id)).toEqual(['scene-1:q1', 'scene-1:q2']);
    expect(items[0]).toMatchObject({ points: 2, sceneId: 'scene-1', conceptIds: ['scene-1'] });
  });

  it('walks diagnose → practice → review → retest → done', () => {
    const items = studyItemsFromCourse(document);
    let session = { ...createSession('stage-1'), items };
    const wrong = {
      itemId: 'scene-1:q1',
      answer: '不知道',
      score: 0,
      comment: '再想想',
      correct: false,
    };

    session = reduceSession(session, 'DIAGNOSE_COMPLETE', {
      diagnosis: { answers: [wrong], initialMastery: 0, diagnosedAt: '2026-12-01T00:00:00.000Z' },
    });
    expect(session.stage).toBe('practice');
    expect(session.mistakeIds).toEqual(['scene-1:q1']);

    session = reduceSession(session, 'PRACTICE_COMPLETE', {
      answers: [{ ...wrong, score: 2, correct: true }],
    });
    expect(session.stage).toBe('review');
    expect(session.mistakeIds).toEqual([]);

    session = reduceSession(session, 'REVIEW_COMPLETE');
    expect(session.stage).toBe('retest');

    session = reduceSession(session, 'RETEST_PASSED', {
      retest: {
        answers: [{ ...wrong, score: 2, correct: true }],
        passed: true,
        score: 1,
        retestedAt: '2026-12-01T00:10:00.000Z',
      },
    });
    expect(session.stage).toBe('done');
  });
});