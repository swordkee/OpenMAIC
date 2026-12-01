/**
 * GET/POST /api/learner/events — the append-only learning-event ledger.
 *
 * GET ?learnerKey=&limit=&afterId=&kinds=a,b answers
 * `{ events: LearningEvent[] }` oldest first (keyset pagination by `afterId`).
 * POST appends one event and answers 201 with `{ event }`.
 *
 * Events are never updated or deleted through this API. Owner-scoped and
 * learner-partitioned exactly like the profile route.
 */
import type { NextRequest } from 'next/server';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

import {
  assertJsonSize,
  learnerErrorResponse,
  learnerKeyRequired,
  learnerPersistenceUnavailable,
  openLearnerModelStore,
  parseLearnerKey,
  readLearnerJsonObject,
} from '@/lib/learner-model/http';
import { DEFAULT_EVENT_LIMIT, MAX_EVENT_LIMIT } from '@/lib/learner-model/store';
import { isLearningEventKind, type LearningEventKind } from '@/lib/learner-model/types';

export const runtime = 'nodejs';

function invalidRequest(message: string): Response {
  return Response.json({ error: { code: 'INVALID_REQUEST', message } }, { status: 400 });
}

function parseLimit(raw: string | null): number | null {
  if (raw === null || raw === '') return DEFAULT_EVENT_LIMIT;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (parsed < 1 || parsed > MAX_EVENT_LIMIT) return null;
  return parsed;
}

function parseKinds(raw: string | null): LearningEventKind[] | null {
  if (raw === null || raw.trim() === '') return [];
  const kinds: LearningEventKind[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    if (!isLearningEventKind(trimmed)) return null;
    if (!kinds.includes(trimmed)) kinds.push(trimmed);
  }
  return kinds;
}

// GET /api/learner/events?learnerKey=…&limit=…&afterId=…&kinds=…
export async function GET(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return learnerPersistenceUnavailable();
  const learnerKey = parseLearnerKey(req.nextUrl.searchParams.get('learnerKey'));
  if (!learnerKey) return learnerKeyRequired();
  const limit = parseLimit(req.nextUrl.searchParams.get('limit'));
  if (limit === null) {
    return invalidRequest(`limit must be an integer between 1 and ${MAX_EVENT_LIMIT}`);
  }
  const afterIdRaw = req.nextUrl.searchParams.get('afterId');
  let afterId: number | undefined;
  if (afterIdRaw !== null && afterIdRaw !== '') {
    if (!/^\d+$/.test(afterIdRaw)) {
      return invalidRequest('afterId must be a non-negative integer');
    }
    afterId = Number(afterIdRaw);
  }
  const kinds = parseKinds(req.nextUrl.searchParams.get('kinds'));
  if (kinds === null) return invalidRequest('kinds contains an unknown learning event kind');

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    try {
      const store = await openLearnerModelStore();
      if (!store) return learnerPersistenceUnavailable();
      const events = await store.listEvents(
        { ownerId, learnerKey },
        {
          limit,
          ...(afterId === undefined ? {} : { afterId }),
          ...(kinds.length === 0 ? {} : { kinds }),
        },
      );
      return Response.json({ events }, { status: 200, headers: responseHeaders });
    } catch (error) {
      return learnerErrorResponse(error, responseHeaders, 'event read failed');
    }
  });
}

// POST /api/learner/events — `{ learnerKey, kind, payload?, stageId?, sceneId?, at? }`
export async function POST(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return learnerPersistenceUnavailable();
  const body = await readLearnerJsonObject(req);
  if (!body) return invalidRequest('the body must be a JSON object');
  const learnerKey = parseLearnerKey(body.learnerKey);
  if (!learnerKey) return learnerKeyRequired();
  if (!isLearningEventKind(body.kind)) {
    return invalidRequest('kind is not a known learning event kind');
  }
  if (body.at !== undefined && (typeof body.at !== 'number' || !Number.isFinite(body.at))) {
    return invalidRequest('at must be an epoch-millisecond number');
  }
  try {
    assertJsonSize(body.payload, 'payload');
  } catch (error) {
    return learnerErrorResponse(error, new Headers(), 'event validation failed');
  }

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    try {
      const store = await openLearnerModelStore();
      if (!store) return learnerPersistenceUnavailable();
      const event = await store.appendEvent(
        { ownerId, learnerKey },
        {
          kind: body.kind as LearningEventKind,
          payload: (body.payload ?? {}) as Record<string, unknown>,
          stageId: (body.stageId ?? null) as string | null,
          sceneId: (body.sceneId ?? null) as string | null,
          ...(body.at === undefined ? {} : { at: body.at as number }),
        },
      );
      return Response.json({ event }, { status: 201, headers: responseHeaders });
    } catch (error) {
      return learnerErrorResponse(error, responseHeaders, 'event append failed');
    }
  });
}
