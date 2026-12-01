/**
 * Quiz Grading API
 *
 * POST: Receives a text question + user answer, calls LLM for scoring and feedback.
 * Used for short-answer (text) questions that cannot be graded locally.
 */
import { modelAuthorizationResponse } from '@/lib/server/api-response';

import { NextRequest } from 'next/server';
import { callLLM } from '@/lib/ai/llm';
import { isServerPersistenceConfigured } from '@/lib/config/feature-flags';
import { recordQuizObservation } from '@/lib/learner-model/observation';
import { openLearnerModelStore } from '@/lib/learner-model/http';
import { isValidLearnerKey } from '@/lib/learner-model/types';
import { createLogger } from '@/lib/logger';
import { appendMistake, getMistakeDatabase } from '@/lib/mistakes/repository';
import { apiError, apiSuccess } from '@/lib/server/api-response';
import { authenticateRequestOwner } from '@/lib/server/identity/with-owner';
import { resolveModelFromRequest } from '@/lib/server/resolve-model';
const log = createLogger('Quiz Grade');

interface GradeRequest {
  question: string;
  userAnswer: string;
  points: number;
  commentPrompt?: string;
  language?: string;
  /**
   * Mistake-bank context, all optional: the client sends what the scene
   * knows. Grading never reads these; only the capture hook below does.
   */
  stageId?: string;
  sceneId?: string;
  learnerKey?: string;
  conceptIds?: string[];
  standardAnswer?: string;
  errorTags?: string[];
  difficulty?: number;
}

function optionalText(value: unknown, max: number): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : undefined;
}

/**
 * Persist a mistake for a wrong answer, if the request identifies the scene.
 *
 * Deliberately best-effort: every failure (no persistence, no owner, database
 * down, bad payload) is logged and swallowed, and the grading response is
 * returned unchanged. The owner is resolved here rather than taken from the
 * body -- a client-supplied owner would let one owner write into another's
 * bank -- and the resolution's `Set-Cookie` values ride the grading response,
 * exactly as on the owner-scoped routes.
 */
async function captureMistake(
  body: GradeRequest,
  grade: GradeResponse,
  points: number,
  ownerId: string,
): Promise<void> {
  if (!(grade.score < points)) return;

  const stageId = optionalText(body.stageId, 200);
  const sceneId = optionalText(body.sceneId, 200);
  const learnerKey = optionalText(body.learnerKey, 200);
  if (!stageId || !sceneId || !learnerKey) return;

  const db = await getMistakeDatabase();
  if (!db) return;
  await appendMistake(db, {
    ownerId,
    learnerKey,
    stageId,
    sceneId,
    question: body.question,
    studentAnswer: body.userAnswer,
    source: 'quiz-grade',
    conceptIds: Array.isArray(body.conceptIds) ? body.conceptIds : [],
    errorTags: Array.isArray(body.errorTags) ? body.errorTags : [],
    ...(optionalText(body.standardAnswer, 8000) === undefined
      ? {}
      : { standardAnswer: optionalText(body.standardAnswer, 8000) }),
    ...(body.difficulty === undefined ? {} : { difficulty: body.difficulty }),
  });
}

/**
 * Record the answer in the learner model: one mastery observation plus the
 * `quiz_attempt` event, in the same transaction.
 *
 * Best-effort like the mistake capture: a missing learner key, persistence off,
 * an unreadable store or an invalid concept key only logs. It writes for every
 * graded answer, right or wrong, because the mastery estimate needs both. The
 * concept key is the question's first concept id, or the scene id when the
 * question carries none -- the same fallback the study loop uses.
 */
async function captureLearnerObservation(
  body: GradeRequest,
  grade: GradeResponse,
  points: number,
  ownerId: string,
  learnerKey: string,
  stageId: string,
  sceneId: string,
): Promise<void> {
  const store = await openLearnerModelStore();
  if (!store) return;
  await recordQuizObservation(
    store,
    { ownerId, learnerKey },
    {
      stageId,
      sceneId,
      points,
      score: grade.score,
      ...(typeof body.question === 'string' ? { question: body.question } : {}),
      conceptIds: Array.isArray(body.conceptIds) ? body.conceptIds : [],
    },
  );
}

/**
 * Both post-grading writes, behind one owner resolution.
 *
 * Resolving the owner once matters: an anonymous request has no cookie, and a
 * second resolution would mint a second owner and file the observation under a
 * partition the mistake never reaches. Each write is still isolated -- one
 * failing never stops the other, and neither changes the grading response. The
 * resolution's `Set-Cookie` values are handed back for the response.
 */
async function captureLearning(
  req: NextRequest,
  body: GradeRequest,
  grade: GradeResponse,
  points: number,
): Promise<Headers | undefined> {
  if (!isServerPersistenceConfigured()) return undefined;

  const stageId = optionalText(body.stageId, 200);
  const sceneId = optionalText(body.sceneId, 200);
  const learnerKey = optionalText(body.learnerKey, 200);
  if (!stageId || !sceneId || !learnerKey) return undefined;

  let resolution: Awaited<ReturnType<typeof authenticateRequestOwner>>;
  try {
    resolution = await authenticateRequestOwner(req);
  } catch (error) {
    log.warn('Learning capture skipped (grading is unaffected):', error);
    return undefined;
  }
  if (!resolution.ok) return undefined;
  const ownerId = resolution.principal.ownerId;

  try {
    await captureMistake(body, grade, points, ownerId);
  } catch (error) {
    log.warn('Mistake capture skipped (grading is unaffected):', error);
  }

  try {
    if (isValidLearnerKey(learnerKey)) {
      await captureLearnerObservation(body, grade, points, ownerId, learnerKey, stageId, sceneId);
    }
  } catch (error) {
    log.warn('Learner observation skipped (grading is unaffected):', error);
  }

  return resolution.responseHeaders;
}

interface GradeResponse {
  score: number;
  comment: string;
}

export async function POST(req: NextRequest) {
  let questionSnippet: string | undefined;
  let resolvedPoints: number | undefined;
  try {
    const body = (await req.json()) as GradeRequest;
    const { question, userAnswer, points, commentPrompt, language } = body;
    questionSnippet = question?.substring(0, 60);
    resolvedPoints = points;

    if (!question || !userAnswer) {
      return apiError('MISSING_REQUIRED_FIELD', 400, 'question and userAnswer are required');
    }

    // Validate points is a positive finite number
    if (!points || !Number.isFinite(points) || points <= 0) {
      return apiError('INVALID_REQUEST', 400, 'points must be a positive number');
    }

    // Resolve model from request headers/body
    const {
      model: languageModel,
      thinkingConfig,
      serverManaged,
    } = await resolveModelFromRequest(req, body, 'quiz-grade');

    const isZh = language === 'zh-CN';

    const systemPrompt = isZh
      ? `你是一位专业的教育评估专家。请根据题目和学生答案进行评分并给出简短评语。
必须以如下 JSON 格式回复（不要包含其他内容）：
{"score": <0到${points}的整数>, "comment": "<一两句评语>"}`
      : `You are a professional educational assessor. Grade the student's answer and provide brief feedback.
You must reply in the following JSON format only (no other content):
{"score": <integer from 0 to ${points}>, "comment": "<one or two sentences of feedback>"}`;

    const userPrompt = isZh
      ? `题目：${question}
满分：${points}分
${commentPrompt ? `评分要点：${commentPrompt}\n` : ''}学生答案：${userAnswer}`
      : `Question: ${question}
Full marks: ${points} points
${commentPrompt ? `Grading guidance: ${commentPrompt}\n` : ''}Student answer: ${userAnswer}`;

    const result = await callLLM(
      {
        model: languageModel,
        system: systemPrompt,
        prompt: userPrompt,
      },
      'quiz-grade',
      undefined,
      thinkingConfig,
      { serverManaged },
    );

    // Parse the LLM response as JSON
    const text = result.text.trim();
    let gradeResult: GradeResponse;

    try {
      // Try to extract JSON from the response
      const jsonMatch = text.match(/\{[\s\S]*\}/);
      if (!jsonMatch) throw new Error('No JSON found');
      const parsed = JSON.parse(jsonMatch[0]);
      gradeResult = {
        score: Math.max(0, Math.min(points, Math.round(Number(parsed.score)))),
        comment: String(parsed.comment || ''),
      };
    } catch {
      // Fallback: give partial credit with a generic comment
      gradeResult = {
        score: Math.round(points * 0.5),
        comment: isZh
          ? '已作答，请参考标准答案。'
          : 'Answer received. Please refer to the standard answer.',
      };
    }

    const response = apiSuccess({ ...gradeResult });
    const captureHeaders = await captureLearning(req, body, gradeResult, points);
    if (captureHeaders) {
      for (const [key, value] of captureHeaders) response.headers.append(key, value);
    }
    return response;
  } catch (error) {
    const authorization = modelAuthorizationResponse(error);
    if (authorization) return authorization;
    log.error(
      `Quiz grading failed [question="${questionSnippet ?? 'unknown'}...", points=${resolvedPoints ?? 'unknown'}]:`,
      error,
    );
    return apiError('INTERNAL_ERROR', 500, 'Failed to grade answer');
  }
}
