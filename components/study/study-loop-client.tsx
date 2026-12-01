/**
 * The four-phase study loop UI.
 *
 * Self-contained on purpose: it works with the workbench/agent runtime off.
 * The grading call reuses the existing `/api/quiz-grade` endpoint; course items
 * are kept on the session until P0-1/2/3 land (see the contract doc). Existing
 * routes and components are untouched.
 */
'use client';

import { useEffect, useRef, useState } from 'react';

import { Alert, AlertDescription, AlertTitle } from '@/components/ui/alert';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { Input } from '@/components/ui/input';
import { Progress } from '@/components/ui/progress';
import { Textarea } from '@/components/ui/textarea';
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

/** Grade one short answer with the product's existing quiz-grade endpoint. */
async function gradeAnswer(item: StudyItem, answer: string): Promise<AnswerRecord> {
  const res = await fetch('/api/quiz-grade', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      question: item.question,
      userAnswer: answer,
      points: item.points,
      commentPrompt: item.guidance,
      language: 'zh-CN',
    }),
  });
  if (!res.ok) throw new Error(`评分服务不可用（HTTP ${res.status}）`);
  const data = (await res.json()) as { score?: unknown; comment?: unknown };
  const raw = Number(data.score);
  if (!Number.isFinite(raw)) throw new Error('评分响应缺少有效的 score');
  const earned = Math.max(0, Math.min(item.points, raw));
  return {
    itemId: item.id,
    answer,
    score: earned,
    comment: String(data.comment ?? ''),
    correct: earned >= item.points * 0.8,
  };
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

export function StudyLoopClient({ courseId }: { courseId: string }) {
  const storeRef = useRef<StudySessionStore | null>(null);
  const [session, setSession] = useState<StudySession | null>(null);
  const [drafts, setDrafts] = useState<Drafts>({});
  const [newQuestion, setNewQuestion] = useState('');
  const [newGuidance, setNewGuidance] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const store = createLocalStudySessionStore();
    storeRef.current = store;
    setSession(store.load(courseId) ?? createSession(courseId));
  }, [courseId]);

  function dispatch(event: LoopEvent, data?: StudyEventData) {
    if (!session) return;
    try {
      // Legality is decided by the pure machine; an illegal event throws before
      // any field is written, and no storage write happens on that path.
      const next = reduceSession(session, event, data);
      storeRef.current?.save(next);
      setSession(next);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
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
        records.push(await gradeAnswer(item, (drafts[item.id] ?? '').trim()));
      }
      const correct = records.filter((record) => record.correct).length;
      const now = new Date().toISOString();

      if (phase === 'diagnose') {
        dispatch('DIAGNOSE_COMPLETE', {
          diagnosis: {
            answers: records,
            initialMastery: correct / records.length,
            diagnosedAt: now,
          },
        });
      } else if (phase === 'practice') {
        dispatch('PRACTICE_COMPLETE', { answers: records });
      } else {
        const passed = answered.length === targets.length && correct === targets.length;
        dispatch(passed ? 'RETEST_PASSED' : 'RETEST_FAILED', {
          retest: {
            answers: records,
            passed,
            score: correct / targets.length,
            retestedAt: now,
          },
        });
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

  const targets =
    session.stage === 'practice' || session.stage === 'retest'
      ? session.items.filter((item) => session.mistakeIds.includes(item.id))
      : session.items;
  const retestTargets = targets.length > 0 ? targets : session.items;

  return (
    <div className="mx-auto max-w-3xl space-y-6 p-6">
      <div className="space-y-2">
        <h1 className="text-2xl font-semibold">课程学习闭环</h1>
        <p className="text-muted-foreground text-sm">课程 {courseId} · 诊断 → 练习 → 复盘 → 再测</p>
        <Progress
          value={(stageIndex(session.stage) / (STUDY_STAGES.length - 1)) * 100}
          aria-label="学习闭环进度"
        />
      </div>

      <StudyStageIndicator stage={session.stage} />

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
              <p className="text-muted-foreground text-sm">请先添加至少一道诊断题。</p>
            ) : (
              <>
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
            <CardDescription>{nextActionForStage(session.stage)}</CardDescription>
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
            <ReviewList session={session} />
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
