/**
 * Study-loop state machine — pure, synchronous, React-free.
 *
 * The learning loop is deliberately a *stage* machine, not a content engine:
 * it decides which phase comes next and refuses every edge that is not in the
 * table. Mastery estimates, question selection and grading live in the session
 * layer (`lib/study/session.ts`) and in the P0-1/2/3 modules that will be wired
 * in later; none of that is needed to decide whether a transition is legal.
 *
 * Keeping the table explicit and total (one row per stage, one entry per legal
 * event) is what makes the loop testable: `tests/study/loop.test.ts` enumerates
 * every (stage, event) pair, so adding, removing or retargeting an edge turns
 * the suite red. There is no implicit "fall through to the next stage".
 */

/** The five phases of one study loop, in display order. */
export const STUDY_STAGES = ['diagnose', 'practice', 'review', 'retest', 'done'] as const;
export type StudyStage = (typeof STUDY_STAGES)[number];

/**
 * Explicit events. `RETEST_FAILED` is the loop-closing edge: a failed retest
 * goes back to practice with the still-wrong items rather than dead-ending.
 * `RESTART` opens a fresh loop on the same course.
 */
export const LOOP_EVENTS = [
  'DIAGNOSE_COMPLETE',
  'PRACTICE_COMPLETE',
  'REVIEW_COMPLETE',
  'RETEST_PASSED',
  'RETEST_FAILED',
  'RESTART',
] as const;
export type LoopEvent = (typeof LOOP_EVENTS)[number];

/** The legal edge set. Absence of an entry means "reject". */
export type TransitionTable = Readonly<
  Record<StudyStage, Readonly<Partial<Record<LoopEvent, StudyStage>>>>
>;

export const STUDY_TRANSITIONS: TransitionTable = {
  diagnose: { DIAGNOSE_COMPLETE: 'practice' },
  practice: { PRACTICE_COMPLETE: 'review' },
  review: { REVIEW_COMPLETE: 'retest' },
  retest: { RETEST_PASSED: 'done', RETEST_FAILED: 'practice' },
  done: { RESTART: 'diagnose' },
};

/** Typed guard for values coming from persisted JSON or route params. */
export function isStudyStage(value: unknown): value is StudyStage {
  return typeof value === 'string' && (STUDY_STAGES as readonly string[]).includes(value);
}

/** Typed guard for event names coming from a UI action or a stored record. */
export function isLoopEvent(value: unknown): value is LoopEvent {
  return typeof value === 'string' && (LOOP_EVENTS as readonly string[]).includes(value);
}

/** True only when the table contains this exact edge. */
export function canTransition(
  from: StudyStage,
  event: LoopEvent,
  table: TransitionTable = STUDY_TRANSITIONS,
): boolean {
  return tryTransition(from, event, table) !== null;
}

/** Non-throwing form, for UI code that needs to hide an unavailable action. */
export function tryTransition(
  from: StudyStage,
  event: LoopEvent,
  table: TransitionTable = STUDY_TRANSITIONS,
): StudyStage | null {
  return table[from]?.[event] ?? null;
}

/** Error raised when a caller attempts an edge the table does not contain. */
export class IllegalStudyTransitionError extends Error {
  readonly from: StudyStage;
  readonly event: LoopEvent;

  constructor(from: StudyStage, event: LoopEvent) {
    super(`Illegal study transition: "${from}" does not accept "${event}"`);
    this.name = 'IllegalStudyTransitionError';
    this.from = from;
    this.event = event;
  }
}

/**
 * Apply one event. Illegal events throw — callers may not silently stay in the
 * same stage, because that would let a stale button double-advance or skip a
 * phase (e.g. diagnose straight to done) without any signal.
 */
export function transition(
  from: StudyStage,
  event: LoopEvent,
  table: TransitionTable = STUDY_TRANSITIONS,
): StudyStage {
  const next = tryTransition(from, event, table);
  if (next === null) throw new IllegalStudyTransitionError(from, event);
  return next;
}

/** Position of a stage in the canonical order, for progress indicators. */
export function stageIndex(stage: StudyStage): number {
  return STUDY_STAGES.indexOf(stage);
}
