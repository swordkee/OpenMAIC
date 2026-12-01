/**
 * GET/POST/PATCH /api/mistakes — the mistake bank of one owner.
 *
 * The owner comes from `withRequestOwner` only: no field of the body or the
 * query string can name a different owner, and every repository call passes
 * the resolved id as its mandatory `ownerId` filter. `learnerKey` is an
 * optional partition INSIDE the owner and defaults to the owner id (the
 * server-derived learner key, see `app/api/persistence/[...path]/route.ts`).
 *
 * Off without `DATABASE_URL`, like the other server-persistence routes: the
 * whole family answers a plain 404 rather than advertising an empty bank.
 */
import type { NextRequest } from 'next/server';

import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { ownerApiError, ownerJson } from '@/lib/server/agent-runtime/route-response';
import { withRequestOwner } from '@/lib/server/identity/with-owner';
import {
  MISTAKE_LIST_LIMIT_DEFAULT,
  MISTAKE_LIST_LIMIT_MAX,
  appendMistake,
  archiveMistakes,
  getMistakeDatabase,
  listMistakes,
  mistakesByConcept,
} from '@/lib/mistakes/repository';
import {
  MISTAKE_LIMITS,
  MISTAKE_SOURCES,
  isAppendableMistake,
  normalizeDifficulty,
  type NewMistake,
} from '@/lib/mistakes/model';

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

/** A 400 in the repo's envelope. Validation runs before owner resolution, so
 * a malformed body mints no anonymous cookie partition (same rule as the
 * folder routes). */
function badRequest(message: string) {
  return ownerApiError('INVALID_REQUEST', 400, message, new Headers());
}

// GET /api/mistakes?learnerKey=&conceptId=&includeArchived=1&groupByConcept=1&limit=&offset=
export async function GET(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  return withRequestOwner(req, async ({ ownerId }, headers) => {
    try {
      const url = new URL(req.url);
      const learnerKey = optionalString(
        url.searchParams.get('learnerKey'),
        MISTAKE_LIMITS.learnerKey,
      );
      const conceptId = optionalString(
        url.searchParams.get('conceptId'),
        MISTAKE_LIMITS.conceptIdLength,
      );
      const includeArchived = url.searchParams.get('includeArchived') === '1';
      const rawLimit = Number(url.searchParams.get('limit'));
      const limit =
        Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : MISTAKE_LIST_LIMIT_DEFAULT;
      const rawOffset = Number(url.searchParams.get('offset'));
      const offset = Number.isFinite(rawOffset) && rawOffset > 0 ? rawOffset : 0;

      const db = await getMistakeDatabase();
      if (!db) return new Response('Not found', { status: 404 });

      const filter = {
        ownerId,
        ...(learnerKey === undefined ? {} : { learnerKey }),
        ...(conceptId === undefined ? {} : { conceptId }),
        includeArchived,
        limit: Math.min(limit, MISTAKE_LIST_LIMIT_MAX),
        offset,
      };

      if (url.searchParams.get('groupByConcept') === '1') {
        const groups = await mistakesByConcept(db, {
          ownerId,
          ...(learnerKey === undefined ? {} : { learnerKey }),
          includeArchived,
        });
        return ownerJson(
          { groups, count: groups.reduce((sum, g) => sum + g.count, 0) },
          200,
          headers,
        );
      }

      const mistakes = await listMistakes(db, filter);
      return ownerJson({ mistakes, count: mistakes.length }, 200, headers);
    } catch (error) {
      console.error('[Mistakes] Failed to list:', error);
      return ownerApiError('INTERNAL_ERROR', 500, 'Failed to list mistakes', headers);
    }
  });
}

// POST /api/mistakes — append one mistake.
export async function POST(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest('request body must be JSON');
  }
  if (typeof body !== 'object' || body === null) {
    return badRequest('request body must be an object');
  }
  const input = body as Record<string, unknown>;

  const question = typeof input.question === 'string' ? input.question.trim() : '';
  const studentAnswer = typeof input.studentAnswer === 'string' ? input.studentAnswer.trim() : '';
  if (!isAppendableMistake({ question, studentAnswer })) {
    return badRequest('question and studentAnswer are required');
  }
  if (input.conceptIds !== undefined && !isStringArray(input.conceptIds)) {
    return badRequest('conceptIds must be an array of strings');
  }
  if (input.errorTags !== undefined && !isStringArray(input.errorTags)) {
    return badRequest('errorTags must be an array of strings');
  }
  if (
    input.source !== undefined &&
    !(
      typeof input.source === 'string' &&
      (MISTAKE_SOURCES as readonly string[]).includes(input.source)
    )
  ) {
    return badRequest('source is not a known mistake source');
  }
  // Narrow once, outside the owner callback: TypeScript does not carry the
  // property narrowing of a mutable object into a closure.
  const conceptIds = isStringArray(input.conceptIds) ? input.conceptIds : undefined;
  const errorTags = isStringArray(input.errorTags) ? input.errorTags : undefined;
  const source =
    typeof input.source === 'string' &&
    (MISTAKE_SOURCES as readonly string[]).includes(input.source)
      ? (input.source as NewMistake['source'])
      : undefined;
  const difficulty =
    input.difficulty === undefined ? undefined : normalizeDifficulty(input.difficulty);

  return withRequestOwner(req, async ({ ownerId }, headers) => {
    try {
      const learnerKey = optionalString(input.learnerKey, MISTAKE_LIMITS.learnerKey) ?? ownerId;
      const stageId = optionalString(input.stageId, MISTAKE_LIMITS.stageId);
      const sceneId = optionalString(input.sceneId, MISTAKE_LIMITS.sceneId);
      const standardAnswer = optionalString(input.standardAnswer, MISTAKE_LIMITS.answer);
      const newMistake: NewMistake = {
        ownerId,
        learnerKey,
        question,
        studentAnswer,
        ...(stageId === undefined ? {} : { stageId }),
        ...(sceneId === undefined ? {} : { sceneId }),
        ...(conceptIds === undefined ? {} : { conceptIds }),
        ...(standardAnswer === undefined ? {} : { standardAnswer }),
        ...(errorTags === undefined ? {} : { errorTags }),
        ...(difficulty === undefined ? {} : { difficulty }),
        ...(source === undefined ? {} : { source }),
      };

      const db = await getMistakeDatabase();
      if (!db) return new Response('Not found', { status: 404 });
      const mistake = await appendMistake(db, newMistake);
      return ownerJson({ mistake }, 201, headers);
    } catch (error) {
      console.error('[Mistakes] Failed to append:', error);
      return ownerApiError('INTERNAL_ERROR', 500, 'Failed to save mistake', headers);
    }
  });
}

// PATCH /api/mistakes — archive mistakes by id: { ids: string[] }.
export async function PATCH(req: NextRequest) {
  if (!isServerPersistenceConfigured()) return new Response('Not found', { status: 404 });

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest('request body must be JSON');
  }
  const ids = (body as { ids?: unknown } | null)?.ids;
  if (!isStringArray(ids) || ids.length === 0 || ids.length > 100) {
    return badRequest('ids must be an array of 1..100 strings');
  }

  return withRequestOwner(req, async ({ ownerId }, headers) => {
    try {
      const db = await getMistakeDatabase();
      if (!db) return new Response('Not found', { status: 404 });
      const archived = await archiveMistakes(db, ownerId, ids);
      return ownerJson({ archived }, 200, headers);
    } catch (error) {
      console.error('[Mistakes] Failed to archive:', error);
      return ownerApiError('INTERNAL_ERROR', 500, 'Failed to archive mistakes', headers);
    }
  });
}
