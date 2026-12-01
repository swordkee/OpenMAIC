/**
 * Writing one graded answer into the learner model.
 *
 * Kept apart from the route so the rules are testable without an HTTP request:
 * how a score becomes a 0..1 mastery observation, which concept key an answer
 * is filed under, and what the ledger event carries. The route only resolves
 * the owner, opens the store and swallows failures.
 *
 * `recordObservation` writes the mastery row and the event in one transaction
 * (when the provider has one), so the ledger never claims an observation the
 * mastery row does not reflect.
 */
import { createLogger } from '@/lib/logger';

import type { LearnerModelStore } from './store';
import type { LearnerScope, LearningEventInput, RecordObservationResult } from './types';

const log = createLogger('Learner Observation');

/** A score at or above this fraction of the points counts as correct. */
export const QUIZ_CORRECT_RATIO = 0.8;

/** The constants a quiz answer contributes as mastery evidence. */
export const QUIZ_EVIDENCE_WEIGHT = 1;

export interface QuizObservationInput {
  stageId: string;
  sceneId: string;
  /** Points the question is worth (the grading scale's maximum). */
  points: number;
  /** What the grader awarded, on the same scale. */
  score: number;
  /** The question text; only a short snippet is kept on the event. */
  question?: string;
  /** Concept ids the question exercises, when the caller knows them. */
  conceptIds?: readonly string[];
  /** Epoch millis; defaults to now. */
  at?: number;
}

/** A graded score as a mastery observation in 0..1, clamped and never NaN. */
export function quizMasteryScore(score: number, points: number): number {
  if (!Number.isFinite(score) || !Number.isFinite(points) || points <= 0) return 0;
  return Math.min(1, Math.max(0, score / points));
}

/**
 * The concept keys an answer is filed under: the question's own concept ids
 * when it has any, the scene id otherwise. The scene id is the concept key the
 * study loop and the adaptive selector use for a quiz scene, so an answer
 * always lands somewhere a later reader looks.
 */
export function quizConceptKeys(
  conceptIds: readonly string[] | undefined,
  sceneId: string,
): string[] {
  const keys = (conceptIds ?? [])
    .map((id) => (typeof id === 'string' ? id.trim() : ''))
    .filter((id) => id !== '');
  const unique = [...new Set(keys)];
  if (unique.length > 0) return unique;
  return sceneId.trim() === '' ? [] : [sceneId.trim()];
}

/** True when a graded score counts as correct, on the study loop's threshold. */
export function isCorrectScore(score: number, points: number): boolean {
  return points > 0 && score >= points * QUIZ_CORRECT_RATIO;
}

/** A short, single-line snippet of the question for the ledger. */
function questionSnippet(question: string | undefined): string | undefined {
  if (typeof question !== 'string') return undefined;
  const trimmed = question.replace(/\s+/gu, ' ').trim();
  if (trimmed === '') return undefined;
  return trimmed.length <= 160 ? trimmed : `${trimmed.slice(0, 159)}…`;
}

/**
 * Record one quiz answer: one mastery observation under the answer's primary
 * concept key, plus the `quiz_attempt` event that caused it.
 *
 * Returns `null` when the answer cannot be filed (no concept key at all).
 * Throws only what the store throws; the caller decides whether that is fatal.
 */
export async function recordQuizObservation(
  store: LearnerModelStore,
  scope: LearnerScope,
  input: QuizObservationInput,
): Promise<RecordObservationResult | null> {
  const conceptId = quizConceptKeys(input.conceptIds, input.sceneId)[0];
  if (!conceptId) return null;

  const at = input.at ?? Date.now();
  const ratio = quizMasteryScore(input.score, input.points);
  const correct = isCorrectScore(input.score, input.points);
  const snippet = questionSnippet(input.question);
  const event: LearningEventInput = {
    kind: 'quiz_attempt',
    payload: {
      score: input.score,
      points: input.points,
      ratio,
      correct,
      conceptId,
      ...(snippet ? { question: snippet } : {}),
    },
    stageId: input.stageId,
    sceneId: input.sceneId,
    at,
  };

  log.info(`Recording quiz observation for concept "${conceptId}" (score ${ratio.toFixed(2)})`);
  return store.recordObservation(scope, {
    mastery: {
      conceptId,
      score: ratio,
      evidence: [
        {
          kind: 'quiz',
          sourceId: `${input.stageId}:${input.sceneId}`,
          stageId: input.stageId,
          sceneId: input.sceneId,
          weight: QUIZ_EVIDENCE_WEIGHT,
          note: `${input.score}/${input.points}${correct ? ' (correct)' : ''}`,
          at,
        },
      ],
    },
    event,
  });
}