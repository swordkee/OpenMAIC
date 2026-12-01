/**
 * Server-side reader for the learner context a prompt can carry.
 *
 * `./inject.ts` renders the text; this module is the only place that turns a
 * request owner plus a learner partition key into the profile and mastery rows
 * it renders. Every failure — no `DATABASE_URL`, an unreadable table, an
 * invalid learner key — answers `''`, so a caller (the outline step) can append
 * the result unconditionally and a broken learner model never fails a course
 * generation.
 *
 * The read is owner-fenced inside the store (`./store.ts`): `ownerId` comes
 * from the request owner, never from a body.
 */
import { createLogger } from '@/lib/logger';

import { renderLearnerContext } from './inject';
import {
  createLearnerModelStore,
  type LearnerModelQueryable,
  type LearnerModelWithTransaction,
} from './store';
import { isValidLearnerKey } from './types';

const log = createLogger('Learner Context');

/** How many concepts the prompt context names at most. */
export const PROMPT_MASTERY_LIMIT = 20;
/** Hard cap on the rendered text, matching the projection's own default. */
export const PROMPT_CONTEXT_MAX_CHARS = 1200;

export interface ReadLearnerContextOptions {
  maxConcepts?: number;
  maxChars?: number;
}

/**
 * The learner context text for one scope, or `''` when there is nothing to say
 * (no persistence, no profile and no mastery, an invalid key, or a failure).
 * Never throws.
 */
export async function readLearnerContext(
  ownerId: string,
  learnerKey: string | null | undefined,
  options: ReadLearnerContextOptions = {},
): Promise<string> {
  if (typeof ownerId !== 'string' || ownerId.trim() === '') return '';
  if (!isValidLearnerKey(learnerKey)) return '';

  const connectionString = process.env.DATABASE_URL?.trim();
  if (!connectionString) return '';

  try {
    const { getServerPersistenceProvider } = await import('@/lib/persistence/server-provider');
    const provider = await getServerPersistenceProvider(connectionString);
    const store = createLearnerModelStore({
      queryable: provider.pool as unknown as LearnerModelQueryable,
      withTransaction: provider.withTransaction as unknown as LearnerModelWithTransaction,
    });
    const scope = { ownerId, learnerKey };
    const [profile, mastery] = await Promise.all([
      store.getProfile(scope),
      store.listMastery(scope, { limit: PROMPT_MASTERY_LIMIT }),
    ]);
    if (!profile && mastery.length === 0) return '';
    return renderLearnerContext({
      profile,
      mastery,
      maxConcepts: options.maxConcepts,
      maxChars: options.maxChars ?? PROMPT_CONTEXT_MAX_CHARS,
    });
  } catch (error) {
    log.warn('Learner context unavailable; the prompt continues without it:', error);
    return '';
  }
}