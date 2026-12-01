/**
 * Route plumbing shared by `/api/learner/**`.
 *
 * Kept next to the model so the three route files contain only their contract:
 * open the provider-bound store, read a JSON object body, validate the
 * learner partition key, and map store errors onto the repo's error envelope.
 */
import type { NextRequest } from 'next/server';

import type { NextResponse } from 'next/server';

import { ownerApiError } from '@/lib/server/agent-runtime/route-response';
import { API_ERROR_CODES, type ApiErrorCode } from '@/lib/server/api-response';

import {
  createLearnerModelStore,
  LearnerModelInputError,
  type LearnerModelQueryable,
  type LearnerModelStore,
  type LearnerModelWithTransaction,
} from './store';
import { isValidLearnerKey } from './types';

/** The largest event payload / evidence blob an HTTP write accepts. */
export const MAX_LEARNER_JSON_CHARS = 64 * 1024;

/** Server persistence is off: the whole learner-model surface answers 404. */
export function learnerPersistenceUnavailable(): Response {
  return new Response('Not found', { status: 404 });
}

export function learnerApiError(
  code: ApiErrorCode,
  status: number,
  message: string,
  headers: Headers,
  details?: string,
): NextResponse {
  return ownerApiError(code, status, message, headers, details);
}

/**
 * Open the learner-model store over the process's persistence provider, or
 * `null` when `DATABASE_URL` is blank (callers answer 404). The provider is
 * shared and memoised, so this is cheap after the first call.
 */
export async function openLearnerModelStore(): Promise<LearnerModelStore | null> {
  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) return null;
  const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
  const provider = await getServerPersistenceProvider(connectionString);
  return createLearnerModelStore({
    queryable: provider.pool as unknown as LearnerModelQueryable,
    withTransaction: provider.withTransaction as unknown as LearnerModelWithTransaction,
  });
}

/** A JSON object body, or `null` when the body is absent, malformed or not an object. */
export async function readLearnerJsonObject(
  req: NextRequest,
): Promise<Record<string, unknown> | null> {
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return null;
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/** A valid learner partition key from a query/body value, or `null`. */
export function parseLearnerKey(value: unknown): string | null {
  const raw = typeof value === 'string' ? value.trim() : '';
  return isValidLearnerKey(raw) ? raw : null;
}

export function learnerKeyRequired(headers?: Headers): Response {
  if (!headers) {
    return Response.json(
      { error: { code: 'INVALID_REQUEST', message: 'learnerKey is required' } },
      { status: 400 },
    );
  }
  return learnerApiError(
    API_ERROR_CODES.INVALID_REQUEST,
    400,
    'learnerKey is required and must be a single printable token',
    headers,
  );
}

/** Map a thrown store/route error onto the repo's envelope. */
export function learnerErrorResponse(error: unknown, headers: Headers, context: string): Response {
  if (error instanceof LearnerModelInputError) {
    return learnerApiError(
      API_ERROR_CODES.INVALID_REQUEST,
      400,
      error.message,
      headers,
      error.field,
    );
  }
  console.error(`[learner-model] ${context}`, error);
  return learnerApiError(
    API_ERROR_CODES.INTERNAL_ERROR,
    500,
    'the learner model request failed',
    headers,
  );
}

/** Refuse a JSON value whose serialized size exceeds the HTTP write limit. */
export function assertJsonSize(value: unknown, field: string): void {
  let size = 0;
  try {
    size = JSON.stringify(value ?? null)?.length ?? 0;
  } catch {
    throw new LearnerModelInputError(field, `${field} is not JSON-serializable`);
  }
  if (size > MAX_LEARNER_JSON_CHARS) {
    throw new LearnerModelInputError(
      field,
      `${field} exceeds ${MAX_LEARNER_JSON_CHARS} characters when serialized`,
    );
  }
}
