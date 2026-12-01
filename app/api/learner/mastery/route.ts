/**
 * GET/POST /api/learner/mastery — per-concept mastery for one learner scope.
 *
 * GET ?learnerKey=&conceptId=… answers `{ mastery: ConceptMastery | null }`;
 * without `conceptId` it answers `{ mastery: ConceptMastery[] }` (weakest
 * first, `limit` default 200). POST upserts one concept.
 *
 * Owner-scoped and learner-partitioned exactly like the profile route.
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
import { DEFAULT_MASTERY_LIMIT, MAX_MASTERY_LIMIT } from '@/lib/learner-model/store';
import type { MasteryEvidence } from '@/lib/learner-model/types';

export const runtime = 'nodejs';

function parseLimit(raw: string | null): number | null {
  if (raw === null || raw === '') return DEFAULT_MASTERY_LIMIT;
  if (!/^\d+$/.test(raw)) return null;
  const parsed = Number(raw);
  if (parsed < 1 || parsed > MAX_MASTERY_LIMIT) return null;
  return parsed;
}

// GET /api/learner/mastery?learnerKey=…&conceptId=…&limit=…
export async function GET(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return learnerPersistenceUnavailable();
  const learnerKey = parseLearnerKey(req.nextUrl.searchParams.get('learnerKey'));
  if (!learnerKey) return learnerKeyRequired();
  const conceptIdRaw = req.nextUrl.searchParams.get('conceptId');
  if (conceptIdRaw !== null && conceptIdRaw.trim() === '') {
    return Response.json(
      { error: { code: 'INVALID_REQUEST', message: 'conceptId must not be empty' } },
      { status: 400 },
    );
  }
  const limit = parseLimit(req.nextUrl.searchParams.get('limit'));
  if (limit === null) {
    return Response.json(
      {
        error: {
          code: 'INVALID_REQUEST',
          message: `limit must be an integer between 1 and ${MAX_MASTERY_LIMIT}`,
        },
      },
      { status: 400 },
    );
  }

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    try {
      const store = await openLearnerModelStore();
      if (!store) return learnerPersistenceUnavailable();
      const scope = { ownerId, learnerKey };
      if (conceptIdRaw !== null) {
        const mastery = await store.getMastery(scope, conceptIdRaw);
        return Response.json({ mastery }, { status: 200, headers: responseHeaders });
      }
      const mastery = await store.listMastery(scope, { limit });
      return Response.json({ mastery }, { status: 200, headers: responseHeaders });
    } catch (error) {
      return learnerErrorResponse(error, responseHeaders, 'mastery read failed');
    }
  });
}

// POST /api/learner/mastery — `{ learnerKey, conceptId, score, confidence?, evidence? }`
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
  if (typeof body.conceptId !== 'string' || body.conceptId.trim() === '') {
    return Response.json(
      { error: { code: 'INVALID_REQUEST', message: 'conceptId is required' } },
      { status: 400 },
    );
  }
  if (typeof body.score !== 'number' || !Number.isFinite(body.score)) {
    return Response.json(
      { error: { code: 'INVALID_REQUEST', message: 'score must be a number between 0 and 1' } },
      { status: 400 },
    );
  }

  try {
    assertJsonSize(body.evidence, 'evidence');
  } catch (error) {
    return learnerErrorResponse(error, new Headers(), 'mastery validation failed');
  }

  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    try {
      const store = await openLearnerModelStore();
      if (!store) return learnerPersistenceUnavailable();
      const mastery = await store.upsertMastery(
        { ownerId, learnerKey },
        {
          conceptId: body.conceptId as string,
          score: body.score as number,
          confidence: body.confidence as number | undefined,
          evidence: body.evidence as MasteryEvidence[] | undefined,
        },
      );
      return Response.json({ mastery }, { status: 200, headers: responseHeaders });
    } catch (error) {
      return learnerErrorResponse(error, responseHeaders, 'mastery write failed');
    }
  });
}
