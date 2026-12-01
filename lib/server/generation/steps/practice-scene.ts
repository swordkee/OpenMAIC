/**
 * Every course generation ends with something to practise.
 *
 * A generated outline is a plan for a course, and a course without a quiz is
 * one a learner can only read: nothing to grade, nothing for the study loop,
 * the mistake bank or the learner model to observe. This module appends one
 * quiz scene when the outline has none. It is deliberately additive and
 * idempotent:
 *
 * - an outline that already has a `quiz` scene is returned unchanged;
 * - an outline is returned unchanged once it reaches the schema's scene cap
 *   (the appended scene would make it un-confirmable);
 * - a task-engine outline is left alone: its prompt forbids ordinary quiz
 *   scenes and defines its own practice scenes (`interactive` games), so
 *   appending one would contradict the structure it was generated for.
 *
 * The appended scene carries a `quizConfig` the content generator and the
 * outline normalizer both accept, so it survives confirmation unchanged.
 */
import { MAX_OUTLINE_SCENES } from '../outline-schema';

import type { SceneOutline } from '@/lib/types/generation';

/** The largest order a scene outline may take (mirrors the outline normalizer). */
export const MAX_OUTLINE_ORDER = 10_000;

/** The id an appended practice scene starts from; suffixed on collision. */
export const PRACTICE_SCENE_ID = 'practice-check';

const COPY = {
  en: {
    title: 'Practice check',
    description:
      'A short graded practice set that checks whether the learner can apply the course material.',
    teachingObjective: 'Check the learner can apply the course material independently.',
    keyPoints: ['Apply the key ideas of the course', 'Spot and correct common mistakes'],
  },
  zh: {
    title: '随堂练习',
    description: '一组简短的当堂练习，检查学习者能否独立运用本课内容。',
    teachingObjective: '检查学习者能否独立运用本课内容。',
    keyPoints: ['运用本课的核心概念', '发现并纠正常见错误'],
  },
} as const;

export interface EnsurePracticeSceneOptions {
  /**
   * A language directive (the outline step streams one). Chinese characters or
   * an explicit "Chinese" mark select the Chinese copy; anything else English.
   */
  languageDirective?: string;
  /** A task-engine outline defines its own practice scenes; leave it alone. */
  taskEngineMode?: boolean;
}

export interface EnsurePracticeSceneResult {
  outlines: SceneOutline[];
  /** True when a practice scene was appended. */
  added: boolean;
}

function prefersChinese(languageDirective: string | undefined): boolean {
  if (typeof languageDirective !== 'string' || languageDirective.trim() === '') return false;
  return /[\u4e00-\u9fff]/u.test(languageDirective) || /\bchinese\b/i.test(languageDirective);
}

function nextOrder(outlines: readonly SceneOutline[]): number | null {
  const order = outlines.reduce((max, outline) => Math.max(max, outline.order), -1) + 1;
  return order > MAX_OUTLINE_ORDER ? null : order;
}

function freeId(outlines: readonly SceneOutline[]): string {
  const used = new Set(outlines.map((outline) => outline.id));
  if (!used.has(PRACTICE_SCENE_ID)) return PRACTICE_SCENE_ID;
  for (let suffix = 2; ; suffix += 1) {
    const candidate = `${PRACTICE_SCENE_ID}-${suffix}`;
    if (!used.has(candidate)) return candidate;
  }
}

/**
 * The outline with at least one quiz scene: unchanged when it already has one,
 * otherwise with a practice scene appended in the outline's language. Pure:
 * the input array is never mutated.
 */
export function ensurePracticeScene(
  outlines: readonly SceneOutline[],
  options: EnsurePracticeSceneOptions = {},
): EnsurePracticeSceneResult {
  if (options.taskEngineMode) return { outlines: [...outlines], added: false };
  if (outlines.length === 0 || outlines.length >= MAX_OUTLINE_SCENES) {
    return { outlines: [...outlines], added: false };
  }
  if (outlines.some((outline) => outline.type === 'quiz')) {
    return { outlines: [...outlines], added: false };
  }
  const order = nextOrder(outlines);
  if (order === null) return { outlines: [...outlines], added: false };

  const copy = prefersChinese(options.languageDirective) ? COPY.zh : COPY.en;
  const practice: SceneOutline = {
    id: freeId(outlines),
    type: 'quiz',
    title: copy.title,
    description: copy.description,
    keyPoints: [...copy.keyPoints],
    teachingObjective: copy.teachingObjective,
    order,
    quizConfig: { questionCount: 3, difficulty: 'medium', questionTypes: ['single', 'text'] },
  };
  return { outlines: [...outlines, practice], added: true };
}