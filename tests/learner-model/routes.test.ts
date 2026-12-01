/**
 * Route contract for `/api/learner/**`: owner comes from `withRequestOwner`
 * (never the body), learnerKey is required, foreign owners read nothing, and
 * store failures answer the repo's error envelope instead of an unhandled 500.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { NextRequest } from 'next/server';

const state = vi.hoisted(() => ({ ownerId: 'owner-a' }));
const holder = vi.hoisted(() => ({ db: undefined as unknown }));

vi.mock('@/lib/server/identity/with-owner', () => ({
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

import { GET as getEvents, POST as postEvent } from '@/app/api/learner/events/route';
import { GET as getMastery, POST as postMastery } from '@/app/api/learner/mastery/route';
import { GET as getProfile, POST as postProfile } from '@/app/api/learner/profile/route';
import { FakeLearnerDatabase } from './fake-queryable';

function jsonRequest(path: string, body: unknown): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
}

function getRequest(path: string): NextRequest {
  return new NextRequest(`http://localhost${path}`);
}

beforeEach(() => {
  vi.stubEnv('DATABASE_URL', 'postgres://learner-model-test');
  state.ownerId = 'owner-a';
  holder.db = new FakeLearnerDatabase();
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const db = () => holder.db as FakeLearnerDatabase;

describe('profile route', () => {
  it('writes under the resolved owner, ignoring a forged body owner, and reads it back', async () => {
    const response = await postProfile(
      jsonRequest('/api/learner/profile', {
        learnerKey: 'anon:learner-1',
        ownerId: 'victim',
        stage: 'senior',
        subject: 'chemistry',
        goals: ['pass the midterm'],
      }),
    );
    expect(response.status).toBe(200);
    const body = (await response.json()) as { profile: { stage: string; subject: string } };
    expect(body.profile).toMatchObject({ stage: 'senior', subject: 'chemistry' });
    expect(db().profiles[0].owner_id).toBe('owner-a');
    expect(db().profiles[0].owner_id).not.toBe('victim');

    const read = await getProfile(getRequest('/api/learner/profile?learnerKey=anon:learner-1'));
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      profile: { ownerId: 'owner-a', learnerKey: 'anon:learner-1', stage: 'senior' },
    });
  });

  it('does not leak a profile to another owner with the same learner key', async () => {
    await postProfile(
      jsonRequest('/api/learner/profile', { learnerKey: 'anon:learner-1', subject: 'math' }),
    );
    state.ownerId = 'owner-b';
    const read = await getProfile(getRequest('/api/learner/profile?learnerKey=anon:learner-1'));
    expect(await read.json()).toEqual({ profile: null });
  });

  it('requires a learner key and rejects a malformed body without writing', async () => {
    expect((await getProfile(getRequest('/api/learner/profile'))).status).toBe(400);
    expect(
      (await postProfile(jsonRequest('/api/learner/profile', { learnerKey: 'has space' }))).status,
    ).toBe(400);
    const malformed = new NextRequest('http://localhost/api/learner/profile', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{not json',
    });
    expect((await postProfile(malformed)).status).toBe(400);
    expect(db().statements.filter((sql) => /^INSERT/i.test(sql))).toHaveLength(0);
  });

  it('answers 404 when server persistence is off', async () => {
    vi.stubEnv('DATABASE_URL', '');
    const response = await getProfile(getRequest('/api/learner/profile?learnerKey=anon:learner-1'));
    expect(response.status).toBe(404);
  });

  it('answers a 500 envelope (not an unhandled throw) when the store fails', async () => {
    holder.db = { query: vi.fn().mockRejectedValue(new Error('database is down')) };
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await getProfile(getRequest('/api/learner/profile?learnerKey=anon:learner-1'));
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({
      success: false,
      errorCode: 'INTERNAL_ERROR',
    });
  });
});

describe('mastery route', () => {
  it('upserts one concept and lists the scope weakest first', async () => {
    await postMastery(
      jsonRequest('/api/learner/mastery', {
        learnerKey: 'anon:learner-1',
        conceptId: 'algebra',
        score: 0.8,
        confidence: 0.9,
      }),
    );
    const second = await postMastery(
      jsonRequest('/api/learner/mastery', {
        learnerKey: 'anon:learner-1',
        conceptId: 'fractions',
        score: 0.3,
      }),
    );
    expect(second.status).toBe(200);
    const created = (await second.json()) as { mastery: { confidence: number } };
    expect(created.mastery.confidence).toBe(0.5);

    const listed = await getMastery(getRequest('/api/learner/mastery?learnerKey=anon:learner-1'));
    const body = (await listed.json()) as { mastery: { conceptId: string }[] };
    expect(body.mastery.map((row) => row.conceptId)).toEqual(['fractions', 'algebra']);

    const single = await getMastery(
      getRequest('/api/learner/mastery?learnerKey=anon:learner-1&conceptId=algebra'),
    );
    expect(await single.json()).toMatchObject({ mastery: { conceptId: 'algebra', score: 0.8 } });
  });

  it('rejects bad scores, unknown fields and invalid limits', async () => {
    expect(
      (
        await postMastery(
          jsonRequest('/api/learner/mastery', {
            learnerKey: 'anon:learner-1',
            conceptId: 'x',
            score: 2,
          }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await getMastery(getRequest('/api/learner/mastery?learnerKey=anon:learner-1&limit=0')))
        .status,
    ).toBe(400);
    expect(
      (await getMastery(getRequest('/api/learner/mastery?learnerKey=anon:learner-1&conceptId=')))
        .status,
    ).toBe(400);
    expect(db().concepts).toHaveLength(0);
  });
});

describe('events route', () => {
  it('appends append-only events and pages them', async () => {
    const first = await postEvent(
      jsonRequest('/api/learner/events', {
        learnerKey: 'anon:learner-1',
        kind: 'quiz_attempt',
        payload: { correct: false },
        stageId: 'stage-1',
        sceneId: 'scene-2',
      }),
    );
    expect(first.status).toBe(201);
    const created = (await first.json()) as { event: { id: number; at: number } };
    expect(created.event.id).toBe(1);
    expect(created.event.at).toBeGreaterThan(0);

    await postEvent(
      jsonRequest('/api/learner/events', {
        learnerKey: 'anon:learner-1',
        kind: 'chat_turn',
      }),
    );

    const all = await getEvents(getRequest('/api/learner/events?learnerKey=anon:learner-1'));
    expect(((await all.json()) as { events: { id: number }[] }).events.map((e) => e.id)).toEqual([
      1, 2,
    ]);

    const page = await getEvents(
      getRequest('/api/learner/events?learnerKey=anon:learner-1&afterId=1'),
    );
    expect(((await page.json()) as { events: { id: number }[] }).events.map((e) => e.id)).toEqual([
      2,
    ]);

    const quizzes = await getEvents(
      getRequest('/api/learner/events?learnerKey=anon:learner-1&kinds=quiz_attempt'),
    );
    expect(((await quizzes.json()) as { events: { kind: string }[] }).events).toHaveLength(1);

    state.ownerId = 'owner-b';
    const foreign = await getEvents(getRequest('/api/learner/events?learnerKey=anon:learner-1'));
    expect(await foreign.json()).toEqual({ events: [] });
  });

  it('rejects an unknown kind before writing anything', async () => {
    const response = await postEvent(
      jsonRequest('/api/learner/events', {
        learnerKey: 'anon:learner-1',
        kind: 'invented',
      }),
    );
    expect(response.status).toBe(400);
    expect(db().events).toHaveLength(0);
  });

  it('rejects an oversized payload', async () => {
    const response = await postEvent(
      jsonRequest('/api/learner/events', {
        learnerKey: 'anon:learner-1',
        kind: 'custom',
        payload: { blob: 'x'.repeat(70 * 1024) },
      }),
    );
    expect(response.status).toBe(400);
    expect(db().events).toHaveLength(0);
  });
});
