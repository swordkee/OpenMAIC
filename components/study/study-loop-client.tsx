/**
 * The four-phase study loop UI, wired to real course and learner data.
 *
 * The stage machine and the session stay local (`lib/study/loop.ts`,
 * `lib/study/session.ts`): this component decides nothing about legality, it
 * only dispatches events and renders the current stage. What it adds is data:
 *
 * - the questions come from the course's own quiz scenes (`GET /api/stages/:id`);
 * - the diagnosis keeps the first pass at the course's questions;
 * - practice is ordered by the adaptive selector (`POST /api/adaptive/next`) from
 *   the learner's mastery and open mistakes;
 * - review shows the due-review plan (`GET /api/mistakes/review`);
 * - every graded answer goes through `/api/quiz-grade`, whose best-effort hooks
 *   file the mistake and the mastery observation server-side.
 *
 * Every read and write is optional: the loop must stay usable with the
 * persistence routes off or the network down, so a failed call becomes a
 * readable notice and the stage machine keeps working.
 */
'use client';

import { useCallback, useEffect, useRef, useState } from 'react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Textarea } from '@/components/ui/textarea';
import type { ConceptMastery, LearnerProfile } from '@/lib/learner-model/types';
import type { Mistake } from '@/lib/mistakes/model';
import type { ReviewPlan } from '@/lib/mistakes/scheduler';
import { getPersistenceLearnerKey } from '@/lib/persistence/bootstrap';
import {
  CORRECT_RATIO,
  fetchAdaptiveOrder,
  fetchCourseDocument,
  fetchLearnerState,
  fetchOpenMistakes,
  fetchReviewPlan,
  gradeStudyAnswer,
} from '@/lib/study/api';
import { courseNameOf, studyItemsFromCourse } from '@/lib/study/course-items';
import { STUDY_STAGES, stageIndex, type LoopEvent } from '@/lib/study/loop';
import {
  createLocalStudySessionStore,
  createSession,
  reduceSession,
  type AnswerRecord,
  type StudyEventData,
  type StudyItem,
  type StudySession,
  type StudySessionStore,
} from '@/lib/study/session';

import { StudyStageIndicator, nextActionForStage } from './stage-indicator';

type Drafts = Record<string, string>;

function toAnswerRecord(
  itemId: string,
  answer: string,
  score: number,
  comment: string,
  points: number,
): AnswerRecord {
  return {
    itemId,
    answer,
    score,
    comment,
    correct: score >= points * CORRECT_RATIO,
  };
}

/** An item's position in the adaptive order; unranked items go last. */
function adaptiveRank(order: readonly string[] | null, id: string): number {
  if (!order) return Number.MAX_SAFE_INTEGER;
  const index = order.indexOf(id);
  return index === -1 ? Number.MAX_SAFE_INTEGER : index;
}

function AnswerFields({
  items,
  drafts,
  disabled,
  onChange,
}: {
  items: StudyItem[];
  drafts: Drafts;
  disabled: boolean;
  onChange: (id: string, value: string) => void;
}) {
  return (
    <div className="space-y-5">
      {items.map((item, index) => (
        <div key={item.id} className="space-y-2">
          <p className="text-sm font-medium">
            {index + 1}. {item.question}
            <span className="text-muted-foreground ml-2 text-xs">（{item.points} 分）</span>
          </p>
          <Textarea
            value={drafts[item.id] ?? ''}
            onChange={(event) => onChange(item.id, event.target.value)}
            disabled={disabled}
            rows={3}
            placeholder="在此输入你的作答…"
          />
        </div>
      ))}
    </div>
  );
}

function ReviewList({ session }: { session: StudySession }) {
  const latest = new Map<string, AnswerRecord>();
  for (const record of [
    ...(session.diagnosis?.answers ?? []),
    ...session.practiceAnswers,
    ...(session.retest?.answers ?? []),
  ]) {
    latest.set(record.itemId, record);
  }
  const openIds = new Set(session.mistakeIds);
  const rows = [...latest.values()].filter((record) => openIds.has(record.itemId));

  if (rows.length === 0) {
    return <p className="text-muted-foreground text-sm">当前没有待复盘的错题，可直接进入复测。</p>;
  }
  return (
    <ul className="space-y-3">
      {rows.map((record) => {
        const item = session.items.find((candidate) => candidate.id === record.itemId);
        return (
          <li key={record.itemId} className="border-border rounded-md border p-3 text-sm">
            <p className="font-medium">{item?.question ?? record.itemId}</p>
            <p className="text-muted-foreground mt-1">你的作答：{record.answer || '（空）'}</p>
            <p className="mt-1">
              得分 {record.score}/{item?.points ?? 1} · {record.comment || '暂无评语'}
            </p>
          </li>
        );
      })}
    </ul>
  );
}

function ReviewPlanList({ plan }: { plan: ReviewPlan }) {
  if (plan.candidates.length === 0) {
    return (
      <p className="text-muted-foreground text-sm">
        错题库里没有到期的题目（共 {plan.scanned} 道未归档）。
      </p>
    );
  }
  return (
    <ul className="space-y-3">
      {plan.candidates.map((candidate) => (
        <li key={candidate.mistakeId} className="border-border rounded-md border p-3 text-sm">
          <p className="font-medium">{candidate.question}</p>
          <p className="text-muted-foreground mt-1">
            到期 {candidate.overdueDays > 0 ? `${candidate.overdueDays} 天` : '今天'} · 已复习{' '}
            {candidate.reviewCount} 次
            {candidate.errorTags.length > 0 ? ` · 错因：${candidate.errorTags.join('、')}` : ''}
          </p>
          {candidate.standardAnswer ? (
            <p className="mt-1">参考答案：{candidate.standardAnswer}</p>
          ) : null}
        </li>
      ))}
    </ul>
  );
}

function LearnerSummary({
  profile,
  mastery,
  mistakes,
}: {
  profile: LearnerProfile | null;
  mastery: ConceptMastery[];
  mistakes: Mistake[];
}) {
  const weakest = [...mastery].sort((a, b) => a.score - b.score).slice(0, 3);
  const hasAnything = profile !== null || mastery.length > 0 || mistakes.length > 0;
  if (!hasAnything) {
    return (
      <p className="text-muted-foreground text-sm">
        还没有学习记录：完成本轮诊断后，掌握度、错题与复习计划会记录在这里。
      </p>
    );
  }
  return (
    <div className="space-y-1 text-sm">
      {profile?.stage || profile?.subject ? (
        <p>
          学习者：{profile.stage ?? '未填写学段'}
          {profile.subject ? ` · 学科 ${profile.subject}` : ''}
        </p>
      ) : null}
      <p>
        已掌握概念 {mastery.length} 个 · 未归档错题 {mistakes.length} 道
      </p>
      {weakest.length > 0 ? (
        <p className="text-muted-foreground">
          待加强：
          {weakest.map((row) => `${row.conceptId}（${Math.round(row.score * 100)}%）`).join('、')}
        </p>
      ) : null}
    </div>
  );
}

export function StudyLoopClient({ courseId }: { courseId: string }) {
  const storeRef = useRef<StudySessionStore | null>(null);
  const practicePreparedFor = useRef<string | null>(null);
  const [session, setSession] = useState<StudySession | null>(null);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [newQuestion, setNewQuestion] = useState('');
  const [newGuidance, setNewGuidance] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [learnerKey, setLearnerKey] = useState<string | undefined>(undefined);
  const [courseName, setCourseName] = useState<string | undefined>(undefined);
  const [profile, setProfile] = useState<LearnerProfile | null>(null);
  const [mastery, setMastery] = useState<ConceptMastery[]>([]);
  const [mistakes, setMistakes] = useState<Mistake[]>([]);
  const [reviewPlan, setReviewPlan] = useState<ReviewPlan | null>(null);
  const [adaptiveOrder, setAdaptiveOrder] = useState<string[] | null>(null);
  const [notices, setNotices] = useState<string[]>([]);
  const [loading, setLoading] = useState(true);
  const [itemsLoaded, setItemsLoaded] = useState(false);

  const addNotice = useCallback((message: string) => {
    setNotices((current) => (current.includes(message) ? current : [...current, message]));
  }, []);

  // The local session (stage machine state) is available immediately: the UI
  // never waits on a route to render, and a reload resumes where it left off.
  useEffect(() => {
    const store = createLocalStudySessionStore();
    storeRef.current = store;
    setSession(store.load(courseId) ?? createSession(courseId));
  }, [courseId]);

  // Course questions and learner state. Each call is independent, so one
  // failing route does not hide the others' data.
  useEffect(() => {
    let active = true;
    setLoading(true);
    void (async () => {
      const key = await getPersistenceLearnerKey().catch(() => undefined);
      if (!active) return;
      setLearnerKey(key);

      const [document, learner, mistakeResult] = await Promise.all([
        fetchCourseDocument(courseId),
        key ? fetchLearnerState(key) : Promise.resolve(null),
        key ? fetchOpenMistakes(key) : Promise.resolve(null),
      ]);
      if (!active) return;

      if (document.ok) {
        const name = courseNameOf(document.value);
        if (name) setCourseName(name);
        const items = studyItemsFromCourse(document.value);
        setSession((current) => {
          if (!current) return current;
          if (items.length === 0) return current;
          // Reloading a course refreshes its questions, but keeps a resuming
          // session's own record of what was answered.
          if (current.items.length > 0 && current.stage !== 'diagnose') return current;
          const next: StudySession = { ...current, items, updatedAt: new Date().toISOString() };
          storeRef.current?.save(next);
          return next;
        });
      } else if (document.status === 404) {
        addNotice('课程不存在或已删除，练习题目不可用。');
      } else {
        addNotice(`课程内容读取失败：${document.message}`);
      }
      setItemsLoaded(true);

      if (learner) {
        if (learner.ok) {
          setProfile(learner.value.profile);
          setMastery(learner.value.mastery);
        } else if (learner.status === 404) {
          addNotice('学习记录服务未开启（服务端未配置持久化），掌握度与错题不落库。');
        } else {
          addNotice(`学习者状态读取失败：${learner.message}`);
        }
      }
      if (mistakeResult) {
        if (mistakeResult.ok) setMistakes(mistakeResult.value);
        else if (mistakeResult.status !== 404) {
          addNotice(`错题库读取失败：${mistakeResult.message}`);
        }
      }
      if (!key) addNotice('未获取到学习者标识，本轮答题只保存在本机。');
      setLoading(false);
    })();
    return () => {
      active = false;
    };
  }, [courseId, addNotice]);

  function dispatch(event: LoopEvent, data?: StudyEventData): StudySession | null {
    if (!session) return null;
    try {
      // Legality is decided by the pure machine; an illegal event throws before
      // any field is written, and no storage write happens on that path.
      const next = reduceSession(session, event, data);
      storeRef.current?.save(next);
      setSession(next);
      setError(null);
      return next;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return null;
    }
  }

  function updateItems(items: StudyItem[]) {
    if (!session) return;
    const next = { ...session, items, updatedAt: new Date().toISOString() };
    storeRef.current?.save(next);
    setSession(next);
  }

  function addQuestion() {
    if (!session || newQuestion.trim() === '') return;
    const item: StudyItem = {
      id: crypto.randomUUID(),
      question: newQuestion.trim(),
      points: 1,
      guidance: newGuidance.trim() || undefined,
    };
    updateItems([...session.items, item]);
    setNewQuestion('');
    setNewGuidance('');
  }

  /** Order the practice items for this learner; falls back to course order. */
  const preparePractice = useCallback(
    async (next: StudySession) => {
      const targets = next.items.filter((item) => next.mistakeIds.includes(item.id));
      if (targets.length <= 1) {
        setAdaptiveOrder(null);
        return;
      }
      if (!learnerKey) {
        setAdaptiveOrder(null);
        addNotice('未获取到学习者标识，练习按课程顺序排列。');
        return;
      }
      const result = await fetchAdaptiveOrder({ items: targets, mastery, mistakes });
      if (result.ok) {
        setAdaptiveOrder(result.value.map((item) => item.id));
      } else {
        setAdaptiveOrder(null);
        addNotice(`自适应排序不可用，练习按课程顺序排列：${result.message}`);
      }
    },
    [addNotice, learnerKey, mastery, mistakes],
  );

  // A restored session that is already practising gets its adaptive order once.
  useEffect(() => {
    if (!session || loading || !itemsLoaded) return;
    if (session.stage !== 'practice') return;
    const marker = `practice:${session.mistakeIds.join(',')}`;
    if (practicePreparedFor.current === marker) return;
    practicePreparedFor.current = marker;
    void preparePractice(session);
  }, [session, loading, itemsLoaded, preparePractice]);

  // The review stage shows the server's due plan; a failure leaves the local
  // wrong-answer list as the only review material.
  useEffect(() => {
    if (!session || session.stage !== 'review' || !learnerKey) return;
    let active = true;
    void (async () => {
      const result = await fetchReviewPlan(learnerKey);
      if (!active) return;
      if (result.ok) setReviewPlan(result.value);
      else {
        setReviewPlan(null);
        addNotice(
          result.status === 404
            ? '学习记录服务未开启（服务端未配置持久化），复习计划不可用。'
            : `复习计划读取失败：${result.message}`,
        );
      }
    })();
    return () => {
      active = false;
    };
  }, [session?.stage, learnerKey, addNotice]);

  async function submitAnswers(phase: 'diagnose' | 'practice' | 'retest', targets: StudyItem[]) {
    if (!session || busy) return;
    const answered = targets.filter((item) => (drafts[item.id] ?? '').trim() !== '');
    if (answered.length === 0) {
      setError('请至少作答一道题后再提交。');
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const records: AnswerRecord[] = [];
      for (const item of answered) {
        const graded = await gradeStudyAnswer(item, (drafts[item.id] ?? '').trim(), {
          courseId,
          learnerKey,
        });
        if (!graded.ok) throw new Error(graded.message);
        records.push(
          toAnswerRecord(
            item.id,
            (drafts[item.id] ?? '').trim(),
            graded.value.score,
            graded.value.comment,
            item.points,
          ),
        );
      }
      const correct = records.filter((record) => record.correct).length;
      const now = new Date().toISOString();

      if (phase === 'diagnose') {
        const next = dispatch('DIAGNOSE_COMPLETE', {
          diagnosis: {
            answers: records,
            initialMastery: correct / records.length,
            diagnosedAt: now,
          },
        });
        if (next) {
          practicePreparedFor.current = `practice:${next.mistakeIds.join(',')}`;
          void preparePractice(next);
        }
      } else if (phase === 'practice') {
        dispatch('PRACTICE_COMPLETE', { answers: records });
      } else {
        const passed = answered.length === targets.length && correct === targets.length;
        const next = dispatch(passed ? 'RETEST_PASSED' : 'RETEST_FAILED', {
          retest: {
            answers: records,
            passed,
            score: correct / targets.length,
            retestedAt: now,
          },
        });
        if (next && !passed) {
          practicePreparedFor.current = `practice:${next.mistakeIds.join(',')}`;
          void preparePractice(next);
        }
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  }

  if (!session) {
    return <p className="text-muted-foreground text-sm">正在载入学习会话…</p>;
  }

  const mistakeTargets =
    session.stage === 'practice' || session.stage === 'retest'
      ? session.items.filter((item) => session.mistakeIds.includes(item.id))
      : session.items;
  const orderedTargets = adaptiveOrder
    ? [...mistakeTargets].sort(
        (a, b) => adaptiveRank(adaptiveOrder, a.id) - adaptiveRank(adaptiveOrder, b.id),
      )
    : mistakeTargets;
  const targets = session.stage === 'retest' ? mistakeTargets : orderedTargets;
  const retestTargets = targets.length > 0 ? targets : session.items;

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold">{courseName ?? '课程学习闭环'}</h1>
        <p className="text-muted-foreground text-sm">
          课程 {courseId} · 诊断 → 练习 → 复盘 → 再测
        </p>
        <Progress
          value={(stageIndex(session.stage) / (STUDY_STAGES.length - 1)) * 100}
          aria-label="学习闭环进度"
        />
      </div>

      <StudyStageIndicator stage={session.stage} />

      <Card>
        <CardHeader>
          <CardTitle>学习者状态</CardTitle>
          <CardDescription>
            {loading ? '正在读取课程题目与学习记录…' : '来自学习者模型的掌握度、错题与复习计划'}
          </CardDescription>
        </CardHeader>
        <CardContent>
          <LearnerSummary profile={profile} mastery={mastery} mistakes={mistakes} />
        </CardContent>
      </Card>

      {notices.length > 0 && (
        <Alert>
          <AlertTitle>部分学习数据不可用</AlertTitle>
          <AlertDescription>
            <ul className="list-disc space-y-1 pl-5">
              {notices.map((notice) => (
                <li key={notice}>{notice}</li>
              ))}
            </ul>
          </AlertDescription>
        </Alert>
      )}

      {error && (
        <Alert variant="destructive">
          <AlertTitle>操作未完成</AlertTitle>
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}

      {session.stage === 'diagnose' && (
        <Card>
          <CardHeader>
            <CardTitle>入门诊断</CardTitle>
            <CardDescription>{nextActionForStage(session.stage)}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="border-border space-y-2 rounded-md border p-3">
              <p className="text-sm font-medium">添加诊断题</p>
              <Textarea
                value={newQuestion}
                onChange={(event) => setNewQuestion(event.target.value)}
                rows={2}
                placeholder="输入题干…"
              />
              <Input
                value={newGuidance}
                onChange={(event) => setNewGuidance(event.target.value)}
                placeholder="评分要点（可选）"
              />
              <Button type="button" size="sm" onClick={addQuestion} disabled={!newQuestion.trim()}>
                添加题目
              </Button>
            </div>

            {session.items.length === 0 ? (
              <p className="text-muted-foreground text-sm">
                {loading
                  ? '正在读取课程题目…'
                  : itemsLoaded
                    ? '这门课还没有可作答的练习场景；课程生成完成后会带上随堂练习。你也可以先手动添加诊断题。'
                    : '正在读取课程题目…'}
              </p>
            ) : (
              <>
                <p className="text-muted-foreground text-sm">
                  诊断题目来自课程中的 {session.items.length} 道练习题。
                </p>
                <AnswerFields
                  items={session.items}
                  drafts={drafts}
                  disabled={busy}
                  onChange={(id, value) => setDrafts((prev) => ({ ...prev, [id]: value }))}
                />
                <Button
                  onClick={() => void submitAnswers('diagnose', session.items)}
                  disabled={busy}
                >
                  {busy ? '正在判分…' : '提交诊断'}
                </Button>
              </>
            )}
          </CardContent>
        </Card>
      )}

      {session.stage === 'practice' && (
        <Card>
          <CardHeader>
            <CardTitle>针对练习</CardTitle>
            <CardDescription>
              {nextActionForStage(session.stage)}
              {adaptiveOrder ? ' · 已按掌握度与错题排序' : ''}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <p className="text-muted-foreground text-sm">待练错题：{targets.length} 道</p>
            {targets.length === 0 ? (
              <p className="text-muted-foreground text-sm">诊断全部答对，可直接进入复盘。</p>
            ) : (
              <AnswerFields
                items={targets}
                drafts={drafts}
                disabled={busy}
                onChange={(id, value) => setDrafts((prev) => ({ ...prev, [id]: value }))}
              />
            )}
            <div className="flex flex-wrap gap-2">
              <Button
                onClick={() => void submitAnswers('practice', targets)}
                disabled={busy || targets.length === 0}
              >
                {busy ? '正在判分…' : '提交练习'}
              </Button>
              {targets.length === 0 && (
                <Button variant="outline" onClick={() => dispatch('PRACTICE_COMPLETE')}>
                  跳过练习
                </Button>
              )}
            </div>
          </CardContent>
        </Card>
      )}

      {session.stage === 'review' && (
        <Card>
          <CardHeader>
            <CardTitle>错题复盘</CardTitle>
            <CardDescription>{nextActionForStage(session.stage)}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <div className="space-y-2">
              <p className="text-sm font-medium">本轮错题</p>
              <ReviewList session={session} />
            </div>
            <div className="space-y-2">
              <p className="text-sm font-medium">错题库复习计划</p>
              {learnerKey ? (
                reviewPlan ? (
                  <ReviewPlanList plan={reviewPlan} />
                ) : (
                  <p className="text-muted-foreground text-sm">正在读取复习计划…</p>
                )
              ) : (
                <p className="text-muted-foreground text-sm">未获取到学习者标识，复习计划不可用。</p>
              )}
            </div>
            <Button onClick={() => dispatch('REVIEW_COMPLETE')}>我已复盘，开始复测</Button>
          </CardContent>
        </Card>
      )}

      {session.stage === 'retest' && (
        <Card>
          <CardHeader>
            <CardTitle>同概念复测</CardTitle>
            <CardDescription>{nextActionForStage(session.stage)}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-5">
            <p className="text-muted-foreground text-sm">复测题目：{retestTargets.length} 道</p>
            <AnswerFields
              items={retestTargets}
              drafts={drafts}
              disabled={busy}
              onChange={(id, value) => setDrafts((prev) => ({ ...prev, [id]: value }))}
            />
            <Button
              onClick={() => void submitAnswers('retest', retestTargets)}
              disabled={busy || retestTargets.length === 0}
            >
              {busy ? '正在判分…' : '提交复测'}
            </Button>
          </CardContent>
        </Card>
      )}

      {session.stage === 'done' && (
        <Card>
          <CardHeader>
            <CardTitle>本轮闭环已完成</CardTitle>
            <CardDescription>{nextActionForStage(session.stage)}</CardDescription>
          </CardHeader>
          <CardContent className="space-y-3 text-sm">
            <p>初始掌握度：{Math.round((session.diagnosis?.initialMastery ?? 0) * 100)}%</p>
            <p>复测正确率：{Math.round((session.retest?.score ?? 0) * 100)}%</p>
            <Button variant="outline" onClick={() => dispatch('RESTART')}>
              再学一轮
            </Button>
          </CardContent>
        </Card>
      )}
    </div>
  );
}