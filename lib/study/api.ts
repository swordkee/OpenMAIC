/**
 * The study loop's browser data client.
 *
 * Every call the page makes goes through here, so the page renders and the
 * tests exercise the same mapping between routes and shapes: the course
 * document (`GET /api/stages/:id`), the learner surface (`/api/learner/**`),
 * the mistake bank and its review plan (`/api/mistakes/**`), the adaptive
 * ranker (`POST /api/adaptive/next`) and grading (`POST /api/quiz-grade`).
 *
 * Failures are values, never exceptions the page has to catch per call: the
 * study loop is local-first (its stage machine and session live in the browser),
 * so a route that is off or unreachable must leave the loop usable and only
 * degrade the data it would have added. Each helper returns
 * `{ ok: false, message }` with text the page can show as is.
 */
import type { SelectionResult } from '@/lib/adaptive-learning/selector';
import type { ConceptMastery, LearnerProfile } from '@/lib/learner-model/types';
import type { Mistake } from '@/lib/mistakes/model';
import type { ReviewPlan } from '@/lib/mistakes/scheduler';

import { chooseTier, type Tier } from '@/lib/adaptive-learning/proficiency';

import type { CourseDocumentLike } from './course-items';
import type { StudyItem } from './session';

export type StudyDataResult<T> =
  | { ok: true; value: T }
  | { ok: false; message: string; status?: number };

/** The score at or above which an answer counts as correct (quiz view's rule). */
export const CORRECT_RATIO = 0.8;

async function readError(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: unknown } } | null;
    const message = body?.error?.message;
    if (typeof message === 'string' && message.trim() !== '') return message;
  } catch {
    // A non-JSON error body: fall through to the status line.
  }
  return `HTTP ${response.status}`;
}

async function getJson<T>(url: string): Promise<StudyDataResult<T>> {
  try {
    const response = await fetch(url, { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) {
      return { ok: false, message: await readError(response), status: response.status };
    }
    return { ok: true, value: (await response.json()) as T };
  } catch (error) {
    return { ok: false, message: `网络不可用：${error instanceof Error ? error.message : '请求失败'}` };
  }
}

async function postJson<T>(url: string, body: unknown): Promise<StudyDataResult<T>> {
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify(body),
    });
    if (!response.ok) {
      return { ok: false, message: await readError(response), status: response.status };
    }
    return { ok: true, value: (await response.json()) as T };
  } catch (error) {
    return { ok: false, message: `网络不可用：${error instanceof Error ? error.message : '请求失败'}` };
  }
}

function learnerQuery(learnerKey: string, extra?: Record<string, string>): string {
  const params = new URLSearchParams({ learnerKey, ...(extra ?? {}) });
  return params.toString();
}

/** The course document, or null when the course does not exist. */
export async function fetchCourseDocument(
  courseId: string,
): Promise<StudyDataResult<CourseDocumentLike | null>> {
  return getJson<CourseDocumentLike>(`/api/stages/${encodeURIComponent(courseId)}`);
}

export interface LearnerState {
  profile: LearnerProfile | null;
  mastery: ConceptMastery[];
}

function masteryList(value: unknown): ConceptMastery[] {
  return Array.isArray(value) ? (value as ConceptMastery[]) : [];
}

/** The learner's profile and mastery rows (empty when the learner is new). */
export async function fetchLearnerState(
  learnerKey: string,
): Promise<StudyDataResult<LearnerState>> {
  const [profile, mastery] = await Promise.all([
    getJson<{ profile: LearnerProfile | null }>(`/api/learner/profile?${learnerQuery(learnerKey)}`),
    getJson<{ mastery: unknown }>(
      `/api/learner/mastery?${learnerQuery(learnerKey, { limit: '200' })}`,
    ),
  ]);
  if (!profile.ok && !mastery.ok) return { ok: false, message: profile.message };
  return {
    ok: true,
    value: {
      profile: profile.ok ? profile.value.profile : null,
      mastery: mastery.ok ? masteryList(mastery.value.mastery) : [],
    },
  };
}

/** The owner's open mistakes (newest first, as the route orders them). */
export async function fetchOpenMistakes(
  learnerKey: string,
): Promise<StudyDataResult<Mistake[]>> {
  const result = await getJson<{ mistakes?: unknown }>(
    `/api/mistakes?${learnerQuery(learnerKey, { limit: '200' })}`,
  );
  if (!result.ok) return result;
  return { ok: true, value: Array.isArray(result.value.mistakes) ? (result.value.mistakes as Mistake[]) : [] };
}

/** The due-review plan: which open mistakes are back, in priority order. */
export async function fetchReviewPlan(learnerKey: string): Promise<StudyDataResult<ReviewPlan>> {
  return getJson<ReviewPlan>(`/api/mistakes/review?${learnerQuery(learnerKey, { limit: '10' })}`);
}

/** One mastery score on the selector's [-1, +1] scale. */
function selectorScore(score: number): number {
  return Math.max(-1, Math.min(1, score * 2 - 1));
}

export interface MasterySummary {
  tier: Tier;
  score: number;
  confidence: number;
}

/**
 * The single mastery view the selector needs, folded from the per-concept rows:
 * the mean score (mapped to [-1, +1]), the mean confidence, and the tier that
 * mean falls in. No rows is the selector's own default (intermediate, no
 * evidence), not an invented weakness.
 */
export function summarizeMastery(mastery: readonly ConceptMastery[]): MasterySummary {
  if (mastery.length === 0) return { tier: 'intermediate', score: 0, confidence: 0 };
  const total = mastery.reduce((sum, row) => sum + selectorScore(row.score), 0);
  const score = total / mastery.length;
  const confidence =
    mastery.reduce((sum, row) => sum + (Number.isFinite(row.confidence) ? row.confidence : 0), 0) /
    mastery.length;
  return { tier: chooseTier(score), score, confidence };
}

/** The mistakes as the selector's per-concept counts. */
export function mistakeRecords(mistakes: readonly Mistake[]): { conceptIds: string[]; count: number }[] {
  const counts = new Map<string, number>();
  for (const mistake of mistakes) {
    for (const conceptId of mistake.conceptIds) {
      counts.set(conceptId, (counts.get(conceptId) ?? 0) + 1);
    }
  }
  return [...counts.entries()].map(([conceptId, count]) => ({ conceptIds: [conceptId], count }));
}

/** An item as an adaptive-selection candidate (`difficulty` on [-1, +1]). */
export function adaptiveCandidates(items: readonly StudyItem[]) {
  return items.map((item) => ({
    id: item.id,
    kind: 'quiz',
    // Study items carry 1..5 (3 = neutral); the selector wants [-1, +1].
    difficulty: Math.max(-1, Math.min(1, ((item.difficulty ?? 3) - 3) / 2)),
    conceptIds: item.conceptIds && item.conceptIds.length > 0 ? item.conceptIds : [item.sceneId ?? item.id],
  }));
}

export interface AdaptiveOrderInput {
  items: readonly StudyItem[];
  mastery: readonly ConceptMastery[];
  mistakes: readonly Mistake[];
}

/**
 * Rank the items for this learner. `items` comes back in the selector's order
 * (best next first); items the selector did not rank keep their order at the
 * end, so a partial answer still reorders rather than drops.
 */
export async function fetchAdaptiveOrder(
  input: AdaptiveOrderInput,
): Promise<StudyDataResult<StudyItem[]>> {
  const byId = new Map(input.items.map((item) => [item.id, item] as const));
  const result = await postJson<SelectionResult>('/api/adaptive/next', {
    mastery: summarizeMastery(input.mastery),
    candidates: adaptiveCandidates(input.items),
    conceptMastery: input.mastery.map((row) => ({
      conceptId: row.conceptId,
      score: selectorScore(row.score),
      confidence: Number.isFinite(row.confidence) ? row.confidence : 0,
    })),
    mistakes: mistakeRecords(input.mistakes),
  });
  if (!result.ok) return result;
  const ordered: StudyItem[] = [];
  const seen = new Set<string>();
  for (const ranked of result.value.ranked ?? []) {
    const item = byId.get(ranked.item.id);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    ordered.push(item);
  }
  for (const item of input.items) if (!seen.has(item.id)) ordered.push(item);
  return { ok: true, value: ordered };
}

export interface GradeOutcome {
  score: number;
  comment: string;
}

export interface GradeTarget {
  /** The course id — the stage the question belongs to. */
  courseId: string;
  /** The learner partition the hooks file the answer under. */
  learnerKey?: string;
}

/**
 * Grade one short answer with the product's quiz-grade route.
 *
 * `stageId`, `sceneId` and `learnerKey` are what the server's best-effort hooks
 * file the mistake and the mastery observation under; grading itself ignores
 * them. A manual question (one the learner typed into the loop) has no scene of
 * its own, so the course id stands in for it.
 */
export async function gradeStudyAnswer(
  item: StudyItem,
  answer: string,
  target: GradeTarget,
): Promise<StudyDataResult<GradeOutcome>> {
  const sceneId = item.sceneId ?? target.courseId;
  const result = await postJson<{ score?: unknown; comment?: unknown }>('/api/quiz-grade', {
    question: item.question,
    userAnswer: answer,
    points: item.points,
    ...(item.guidance ? { commentPrompt: item.guidance } : {}),
    language: 'zh-CN',
    stageId: target.courseId,
    sceneId,
    ...(target.learnerKey ? { learnerKey: target.learnerKey } : {}),
    conceptIds: item.conceptIds && item.conceptIds.length > 0 ? item.conceptIds : [sceneId],
    ...(item.difficulty === undefined ? {} : { difficulty: item.difficulty }),
  });
  if (!result.ok) return result;
  const raw = Number(result.value.score);
  if (!Number.isFinite(raw)) return { ok: false, message: '评分响应缺少有效的 score' };
  return {
    ok: true,
    value: {
      score: Math.max(0, Math.min(item.points, raw)),
      comment: String(result.value.comment ?? ''),
    },
  };
}