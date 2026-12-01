/**
 * GET/POST /api/learner/profile — the durable learner profile.
 *
 * Owner-scoped through `withRequestOwner`: `ownerId` is the resolved request
 * owner and is never read from the request. `learnerKey` is the client's
 * runtime partition key and is required on every call; it only ever narrows
 * the owner's own partition, never reaches another owner's rows.
 *
 * Without server persistence the whole surface answers a plain 404, the same
 * gate the course library uses.
 */
import type { NextRequest } from 'next/server';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { withRequestOwner } from '@/lib/server/identity/with-owner';

import {
  learnerErrorResponse,
  learnerKeyRequired,
  learnerPersistenceUnavailable,
  openLearnerModelStore,
  parseLearnerKey,
  readLearnerJsonObject,
} from '@/lib/learner-model/http';
import type { UpsertLearnerProfileInput } from '@/lib/learner-model/types';

export const runtime = 'nodejs';

// GET /api/learner/profile?learnerKey=…
export async function GET(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return learnerPersistenceUnavailable();
  const learnerKey = parseLearnerKey(req.nextUrl.searchParams.get('learnerKey'));
  if (!learnerKey) return learnerKeyRequired();

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    try {
      const store = await openLearnerModelStore();
      if (!store) return learnerPersistenceUnavailable();
      const profile = await store.getProfile({ ownerId, learnerKey });
      return Response.json({ profile }, { status: 200, headers: responseHeaders });
    } catch (error) {
      return learnerErrorResponse(error, responseHeaders, 'profile read failed');
    }
  });
}

// POST /api/learner/profile — `{ learnerKey, stage?, subject?, goals?, preferences? }`
export async function POST(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return learnerPersistenceUnavailable();
  const body = await readLearnerJsonObject(req);
  if (!body) {
    return Response.json(
      { error: { code: 'INVALID_REQUEST', message: 'the body must be a JSON object' } },
      { status: 400 },
    );
  }
  const learnerKey = parseLearnerKey(body.learnerKey);
  if (!learnerKey) return learnerKeyRequired();

  const input: UpsertLearnerProfileInput = {};
  if (body.stage !== undefined) input.stage = body.stage as UpsertLearnerProfileInput['stage'];
  if (body.subject !== undefined) {
    input.subject = body.subject as UpsertLearnerProfileInput['subject'];
  }
  if (body.goals !== undefined) input.goals = body.goals as UpsertLearnerProfileInput['goals'];
  if (body.preferences !== undefined) {
    input.preferences = body.preferences as UpsertLearnerProfileInput['preferences'];
  }

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    try {
      const store = await openLearnerModelStore();
      if (!store) return learnerPersistenceUnavailable();
      const profile = await store.upsertProfile({ ownerId, learnerKey }, input);
      return Response.json({ profile }, { status: 200, headers: responseHeaders });
    } catch (error) {
      return learnerErrorResponse(error, responseHeaders, 'profile write failed');
    }
  });
}
