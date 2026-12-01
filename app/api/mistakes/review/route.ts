/**
 * GET/POST /api/mistakes/review — the due queue and the review outcome.
 *
 * GET returns the review plan for the request owner: the mistakes that are due
 * now, ordered by error-tag frequency then by how long they are overdue
 * (`lib/mistakes/scheduler.ts`), plus the same items as quiz-generation tasks.
 * POST records one outcome per id: every id counts a review, a correct answer
 * archives the item once it reaches the mastery threshold.
 *
 * Same owner rules as `/api/mistakes`: the owner is resolved, never supplied;
 * `learnerKey` is an optional partition filter inside the owner.
 */
import type { NextRequest } from 'next/server';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { ownerApiError, ownerJson } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import {
  MISTAKE_LIST_LIMIT_MAX,
  getMistakeDatabase,
  listMistakes,
  recordReview,
} from '@/lib/mistakes/repository';
import { MISTAKE_LIMITS } from '@/lib/mistakes/model';
import {
  REVIEW_PLAN_LIMIT_DEFAULT,
  REVIEW_PLAN_LIMIT_MAX,
  planReview,
  toReviewTask,
} from '@/lib/mistakes/scheduler';

export const runtime = 'nodejs';

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === 'string');
}

function optionalString(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.slice(0, max);
}

// GET /api/mistakes/review?learnerKey=&limit=&maxPerConcept=
export async function GET(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  return withRequestOwner(req, async ({ ownerId }, headers) => {
    try {
      const url = new URL(req.url);
      const learnerKey = optionalString(
        url.searchParams.get('learnerKey'),
        MISTAKE_LIMITS.learnerKey,
      );
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : REVIEW_PLAN_LIMIT_DEFAULT;
      const rawPerConcept = Number(url.searchParams.get('maxPerConcept'));
      const maxPerConcept =
        Number.isFinite(rawPerConcept) && rawPerConcept > 0 ? rawPerConcept : undefined;

      const db = await getMistakeDatabase();
      if (!db) return new Response('Not found', { status: 404 });

      const open = await listMistakes(db, {
        ownerId,
        ...(learnerKey === undefined ? {} : { learnerKey }),
        includeArchived: false,
        limit: MISTAKE_LIST_LIMIT_MAX,
      });
      const plan = planReview(open, {
        limit: Math.min(limit, REVIEW_PLAN_LIMIT_MAX),
        ...(maxPerConcept === undefined ? {} : { maxPerConcept }),
      });

      return ownerJson({ plan, tasks: plan.candidates.map(toReviewTask) }, 200, headers);
    } catch (error) {
      console.error('[MistakesReview] Failed to build the review plan:', error);
      return ownerApiError('INTERNAL_ERROR', 500, 'Failed to load the review plan', headers);
    }
  });
}

// POST /api/mistakes/review — { mistakeIds: string[], outcome: 'correct'|'incorrect', learnerKey? }
export async function POST(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return ownerApiError('INVALID_REQUEST', 400, 'request body must be JSON', new Headers());
  }
  const input = (body ?? {}) as Record<string, unknown>;
  const mistakeIds = input.mistakeIds;
  const outcome = input.outcome;
  if (!isStringArray(mistakeIds) || mistakeIds.length === 0 || mistakeIds.length > 100) {
    return ownerApiError(
      'INVALID_REQUEST',
      400,
      'mistakeIds must be an array of 1..100 strings',
      new Headers(),
    );
  }
  if (outcome !== 'correct' && outcome !== 'incorrect') {
    return ownerApiError(
      'INVALID_REQUEST',
      400,
      "outcome must be 'correct' or 'incorrect'",
      new Headers(),
    );
  }

  return withRequestOwner(req, async ({ ownerId }, headers) => {
    try {
      const db = await getMistakeDatabase();
      if (!db) return new Response('Not found', { status: 404 });

      const learnerKey = optionalString(input.learnerKey, MISTAKE_LIMITS.learnerKey);
      const updated = await recordReview(db, ownerId, mistakeIds, {
        correct: outcome === 'correct',
        ...(learnerKey === undefined ? {} : { learnerKey }),
      });

      return ownerJson(
        {
          reviewed: updated.length,
          archived: updated.filter((mistake) => mistake.archived).length,
          mistakes: updated,
        },
        200,
        headers,
      );
    } catch (error) {
      console.error('[MistakesReview] Failed to record the review:', error);
      return ownerApiError('INTERNAL_ERROR', 500, 'Failed to record the review', headers);
    }
  });
}
