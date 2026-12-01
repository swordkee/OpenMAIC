/**
 * The study loop's inputs, derived from a stored course.
 *
 * A course document (`GET /api/stages/:id`) holds scenes; a quiz scene holds
 * `QuizQuestion`s. The study loop works on flat `StudyItem`s, so this module is
 * the one place that maps one to the other — pure, so the page, the adaptive
 * candidates and the tests all see the same item ids, concept keys and scores.
 *
 * Concept keys: a quiz question carries no concept of its own, so a question is
 * filed under its scene (`conceptKeyOf`). That must match what the quiz-grade
 * hook falls back to (`lib/learner-model/observation.ts`): both use the scene
 * id, so a wrong answer's mastery observation and the practice item that comes
 * back for it are the same concept.
 */
import type { StudyItem } from './session';

/** A quiz question as the course document stores it. */
export interface CourseQuizQuestion {
  id?: unknown;
  question?: unknown;
  commentPrompt?: unknown;
  points?: unknown;
  type?: unknown;
  answer?: unknown;
}

/** A quiz scene as the course document stores it. */
export interface CourseQuizScene {
  id?: unknown;
  title?: unknown;
  type?: unknown;
  order?: unknown;
  content?: { questions?: unknown } | null;
}

/** The course document's shape, as much of it as this module reads. */
export interface CourseDocumentLike {
  stage?: { id?: unknown; name?: unknown } | null;
  scenes?: unknown;
}

/** Difficulty sent to the selector: the course has none, so items are neutral. */
export const NEUTRAL_ITEM_DIFFICULTY = 0;

/** The points a question defaults to when the document does not say (quiz view's default). */
export const DEFAULT_QUESTION_POINTS = 1;

/** Difficulty on the selector's scale (1..5 → -1..+1), 0 when unknown. */
export function difficultyToSelector(difficulty: number | undefined): number {
  if (typeof difficulty !== 'number' || !Number.isFinite(difficulty)) {
    return NEUTRAL_ITEM_DIFFICULTY;
  }
  return Math.max(-1, Math.min(1, (difficulty - 3) / 2));
}

/** The concept key an item's answers are filed under: its scene id. */
export function conceptKeyOf(item: Pick<StudyItem, 'sceneId' | 'id'>): string {
  return item.sceneId && item.sceneId.trim() !== '' ? item.sceneId : item.id;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function optionalText(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;
}

function positivePoints(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : DEFAULT_QUESTION_POINTS;
}

function quizScenes(document: CourseDocumentLike): CourseQuizScene[] {
  if (!Array.isArray(document.scenes)) return [];
  return document.scenes
    .filter((scene): scene is CourseQuizScene => isRecord(scene) && scene.type === 'quiz')
    .sort((a, b) => {
      const left = typeof a.order === 'number' ? a.order : 0;
      const right = typeof b.order === 'number' ? b.order : 0;
      return left - right;
    });
}

/**
 * Every answerable question of a course, in scene order then question order.
 *
 * Item ids are `<sceneId>:<questionId>`, so an item identifies the exact
 * question even across scenes; the scene id rides along as `sceneId`, which is
 * what the grading hook needs to file the answer. Questions without text are
 * skipped (there is nothing to answer or grade).
 */
export function studyItemsFromCourse(document: CourseDocumentLike): StudyItem[] {
  const items: StudyItem[] = [];
  for (const scene of quizScenes(document)) {
    const sceneId = optionalText(scene.id);
    if (!sceneId) continue;
    const questions = isRecord(scene.content) ? scene.content.questions : undefined;
    if (!Array.isArray(questions)) continue;
    questions.forEach((raw, index) => {
      if (!isRecord(raw)) return;
      const question = optionalText((raw as CourseQuizQuestion).question);
      if (!question) return;
      const questionId = optionalText((raw as CourseQuizQuestion).id) ?? `q${index + 1}`;
      const guidance = optionalText((raw as CourseQuizQuestion).commentPrompt);
      items.push({
        id: `${sceneId}:${questionId}`,
        question,
        points: positivePoints((raw as CourseQuizQuestion).points),
        ...(guidance ? { guidance } : {}),
        sceneId,
        // The question's own concept ids when a producer added them, its scene
        // otherwise -- the same fallback the grading hook applies.
        conceptIds: [sceneId],
        difficulty: 3,
      });
    });
  }
  return items;
}

/** The course's display name, or `undefined` when it has none. */
export function courseNameOf(document: CourseDocumentLike): string | undefined {
  return isRecord(document.stage) ? optionalText(document.stage.name) : undefined;
}