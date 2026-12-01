/**
 * Stage rail for the study loop. Purely presentational: it reads the stage
 * from the session and never decides a transition itself, so the UI cannot
 * disagree with `lib/study/loop.ts` about where the learner is.
 */
import { STUDY_STAGES as STAGE_ORDER, stageIndex, type StudyStage } from '@/lib/study/loop';
import { cn } from '@/lib/utils';

const STAGE_LABELS: Record<StudyStage, string> = {
  diagnose: '入门诊断',
  practice: '针对练习',
  review: '错题复盘',
  retest: '同概念复测',
  done: '完成',
};

/** The first-screen call to action for each stage. */
const NEXT_ACTIONS: Record<StudyStage, string> = {
  diagnose: '先添加并完成 3–5 道诊断题，系统会记录初始掌握度与错题。',
  practice: '重做错题并提交，判分后仍未掌握的题会保留到复盘与复测。',
  review: '查看每道错题的作答与反馈，确认理解后进入复测。',
  retest: '重答错题：全部答对即完成本轮；仍有错误则自动回到练习。',
  done: '本轮闭环已结束，可查看提升并再学一轮。',
};

export function nextActionForStage(stage: StudyStage): string {
  return NEXT_ACTIONS[stage];
}

export function StudyStageIndicator({
  stage,
  className,
}: {
  stage: StudyStage;
  className?: string;
}) {
  const current = stageIndex(stage);
  return (
    <section className={cn('space-y-3', className)} aria-label="学习阶段">
      <ol className="flex flex-wrap items-center gap-2" data-slot="study-stage-rail">
        {STAGE_ORDER.map((step, index) => {
          const active = index === current;
          const done = index < current;
          return (
            <li
              key={step}
              aria-current={active ? 'step' : undefined}
              className={cn(
                'flex items-center gap-2 rounded-md border px-3 py-1.5 text-sm',
                active
                  ? 'border-primary bg-primary/10 text-primary font-medium'
                  : done
                    ? 'border-border bg-muted/40 text-muted-foreground'
                    : 'border-border text-muted-foreground/70',
              )}
            >
              <span className="text-xs tabular-nums">{done ? '✓' : index + 1}</span>
              <span>{STAGE_LABELS[step]}</span>
            </li>
          );
        })}
      </ol>
      <p className="text-sm text-muted-foreground" data-slot="study-next-action">
        <span className="text-foreground font-medium">当前阶段：{STAGE_LABELS[stage]}。</span>{' '}
        {NEXT_ACTIONS[stage]}
      </p>
    </section>
  );
}
