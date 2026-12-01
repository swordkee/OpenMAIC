/**
 * P0-2 routes: the owner a request resolves to is the owner it writes and
 * reads, and the body/query cannot name a different one.
 *
 * The repository runs for real against PGlite; only the identity seam and the
 * provider lookup are replaced, which is exactly the boundary under test.
 */
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { PGlite } from '@electric-sql/pglite';

import type { MistakeQueryable } from '@/lib/mistakes/repository';

const mocks = vi.hoisted(() => ({
  ownerId: 'owner-a',
  db: undefined as MistakeQueryable | undefined,
}));

vi.mock('server-only', () => ({}));

vi.mock('@/lib/config/feature-flags', () => ({
  isServerPersistenceConfigured: () => true,
}));

vi.mock('@/lib/server/identity/with-owner', () => ({
  withRequestOwner: (
    _req: unknown,
    handler: (principal: unknown, headers: Headers) => Promise<Response>,
  ) =>
    handler(
      { ownerId: mocks.ownerId, kind: 'user', roles: new Set(), assurance: 'verified' },
      new Headers(),
    ),
}));

vi.mock('@/lib/mistakes/repository', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/mistakes/repository')>();
  return {
    ...actual,
    getMistakeDatabase: async () => mocks.db,
  };
});

import { GET as listGetter, PATCH, POST as appendPost } from '@/app/api/mistakes/route';
import { GET as reviewGetter, POST as reviewPost } from '@/app/api/mistakes/review/route';

let pglite: PGlite;

beforeAll(async () => {
  pglite = new PGlite();
  mocks.db = {
    query: (text, params) => (pglite as unknown as MistakeQueryable).query(text, params),
  };
  const { ensureMistakeSchema } = await import('@/lib/mistakes/repository');
  await ensureMistakeSchema(mocks.db);
});

afterAll(async () => {
  await pglite.close();
});

function request(path: string, init?: ConstructorParameters<typeof NextRequest>[1]) {
  return new NextRequest(`http://localhost${path}`, init);
}

function jsonBody(body: unknown) {
  return {
    method: 'POST',
    body: JSON.stringify(body),
    headers: { 'content-type': 'application/json' },
  };
}

describe('/api/mistakes', () => {
  it('writes under the resolved owner even when the body names another', async () => {
    mocks.ownerId = 'owner-a';
    const response = await appendPost(
      request(
        '/api/mistakes',
        jsonBody({
          ownerId: 'owner-b',
          question: 'q',
          studentAnswer: 'wrong',
          conceptIds: ['c1'],
          stageId: 's1',
          sceneId: 'sc1',
        }),
      ),
    );
    expect(response.status).toBe(201);
    const body = (await response.json()) as { mistake: { ownerId: string; learnerKey: string } };
    expect(body.mistake.ownerId).toBe('owner-a');
    // No learnerKey supplied: the server-derived learner key is the owner id.
    expect(body.mistake.learnerKey).toBe('owner-a');

    mocks.ownerId = 'owner-b';
    const list = await listGetter(request('/api/mistakes'));
    const listed = (await list.json()) as { mistakes: unknown[] };
    expect(listed.mistakes).toHaveLength(0);
  });

  it('rejects a malformed body without writing', async () => {
    const response = await appendPost(request('/api/mistakes', jsonBody({ question: 'q' })));
    expect(response.status).toBe(400);
  });

  it('groups by concept for the current owner only', async () => {
    mocks.ownerId = 'group-owner';
    await appendPost(
      request('/api/mistakes', jsonBody({ question: 'q1', studentAnswer: 'x', conceptIds: ['c'] })),
    );
    await appendPost(
      request('/api/mistakes', jsonBody({ question: 'q2', studentAnswer: 'y', conceptIds: ['c'] })),
    );
    const response = await listGetter(request('/api/mistakes?groupByConcept=1'));
    const body = (await response.json()) as {
      groups: { conceptId: string; count: number }[];
    };
    expect(body.groups).toEqual([expect.objectContaining({ conceptId: 'c', count: 2 })]);
  });

  it('archives only the current owner’s rows', async () => {
    mocks.ownerId = 'archive-owner';
    const created = (await (
      await appendPost(request('/api/mistakes', jsonBody({ question: 'q', studentAnswer: 'x' })))
    ).json()) as { mistake: { id: string } };

    mocks.ownerId = 'someone-else';
    const foreign = await PATCH(
      request('/api/mistakes', { ...jsonBody({ ids: [created.mistake.id] }), method: 'PATCH' }),
    );
    expect(((await foreign.json()) as { archived: number }).archived).toBe(0);

    mocks.ownerId = 'archive-owner';
    const own = await PATCH(
      request('/api/mistakes', { ...jsonBody({ ids: [created.mistake.id] }), method: 'PATCH' }),
    );
    expect(((await own.json()) as { archived: number }).archived).toBe(1);
  });
});

describe('/api/mistakes/review', () => {
  it('plans, then records a correct review that archives at the threshold', async () => {
    mocks.ownerId = 'review-owner';
    const created = (await (
      await appendPost(
        request(
          '/api/mistakes',
          jsonBody({
            question: 'q',
            studentAnswer: 'wrong',
            conceptIds: ['c'],
            errorTags: ['sign'],
            stageId: 's',
            sceneId: 'sc',
          }),
        ),
      )
    ).json()) as { mistake: { id: string } };

    const plan = await reviewGetter(request('/api/mistakes/review'));
    const planBody = (await plan.json()) as {
      plan: { candidates: { mistakeId: string }[] };
      tasks: { mistakeId: string; kind: string }[];
    };
    expect(planBody.plan.candidates.map((c) => c.mistakeId)).toContain(created.mistake.id);
    expect(planBody.tasks[0].kind).toBe('mistake-review');

    for (let i = 0; i < 3; i += 1) {
      const response = await reviewPost(
        request(
          '/api/mistakes/review',
          jsonBody({ mistakeIds: [created.mistake.id], outcome: 'correct' }),
        ),
      );
      const body = (await response.json()) as { reviewed: number; archived: number };
      expect(body.reviewed).toBe(1);
      expect(body.archived).toBe(i === 2 ? 1 : 0);
    }

    const after = await reviewGetter(request('/api/mistakes/review'));
    const afterBody = (await after.json()) as { plan: { candidates: unknown[] } };
    expect(afterBody.plan.candidates).toHaveLength(0);
  });

  it('cannot review another owner’s mistake', async () => {
    mocks.ownerId = 'victim-owner';
    const created = (await (
      await appendPost(request('/api/mistakes', jsonBody({ question: 'q', studentAnswer: 'x' })))
    ).json()) as { mistake: { id: string } };

    mocks.ownerId = 'attacker-owner';
    const response = await reviewPost(
      request(
        '/api/mistakes/review',
        jsonBody({ mistakeIds: [created.mistake.id], outcome: 'correct' }),
      ),
    );
    const body = (await response.json()) as { reviewed: number };
    expect(body.reviewed).toBe(0);
  });

  it('rejects an unknown outcome', async () => {
    mocks.ownerId = 'owner-a';
    const response = await reviewPost(
      request('/api/mistakes/review', jsonBody({ mistakeIds: ['x'], outcome: 'maybe' })),
    );
    expect(response.status).toBe(400);
  });
});
