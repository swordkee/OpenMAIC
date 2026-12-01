/**
 * One learner's study session for one course.
 *
 * The session owns only the data the loop needs to resume: which stage it is
 * in, the first diagnosis, the items still marked wrong, and the final retest.
 * It deliberately does NOT import a learner profile, a mistake repository or
 * the adaptive selector — those are P0-1/2/3 and are not merged yet. The
 * contract in `docs/study-loop-contract.md` describes the seams where they
 * will attach.
 *
 * Persistence uses the browser `Storage` interface directly (no new dependency,
 * no zustand): an injectable store keeps this unit-testable and SSR-safe.
 */

import {
  isLoopEvent,
  isStudyStage,
  transition,
  type LoopEvent,
  type StudyStage,
} from '@/lib/study/loop';

/**
 * A question in this course's local question bank. Kept on the session so a
 * reload can resume mid-loop; it is built from the course's quiz scenes
 * (`lib/study/course-items.ts`).
 *
 * The last three fields are optional and additive: `sceneId` is what the
 * grading request and the learner model need to file an answer, `conceptIds`
 * are the concept keys the adaptive selector ranks by (the scene id when the
 * question carries none), and `difficulty` is 1..5 as the course knows it.
 * A session persisted before this change simply has none of them.
 */
export interface StudyItem {
  id: string;
  question: string;
  points: number;
  guidance?: string;
  sceneId?: string;
  conceptIds?: string[];
  difficulty?: number;
}

/** A graded answer, kept verbatim so the review stage can show it back. */
export interface AnswerRecord {
  itemId: string;
  answer: string;
  score: number;
  comment: string;
  correct: boolean;
}

/** Outcome of the entry diagnosis; mastery is the correct-answer ratio. */
export interface DiagnosisResult {
  answers: AnswerRecord[];
  initialMastery: number;
  diagnosedAt: string;
}

/** Outcome of the same-concept retest. `passed` closes the loop. */
export interface RetestResult {
  answers: AnswerRecord[];
  passed: boolean;
  score: number;
  retestedAt: string;
}

export interface StudySession {
  /** Stable, course-scoped id: one active loop per course on this device. */
  sessionId: string;
  courseId: string;
  stage: StudyStage;
  items: StudyItem[];
  diagnosis: DiagnosisResult | null;
  /** Answers from the current practice round (reset when a retest fails). */
  practiceAnswers: AnswerRecord[];
  /** Item ids still wrong; these are the items carried into review/retest. */
  mistakeIds: string[];
  retest: RetestResult | null;
  updatedAt: string;
}

/** Payloads accepted by the loop events. Validation is explicit, not implicit. */
export interface StudyEventData {
  diagnosis?: DiagnosisResult;
  answers?: AnswerRecord[];
  retest?: RetestResult;
}

/** Thrown when an event is legal but its required payload is missing/invalid. */
export class InvalidStudyEventDataError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidStudyEventDataError';
  }
}

export function createSession(courseId: string, now: Date = new Date()): StudySession {
  return {
    sessionId: `study:${courseId}`,
    courseId,
    stage: 'diagnose',
    items: [],
    diagnosis: null,
    practiceAnswers: [],
    mistakeIds: [],
    retest: null,
    updatedAt: now.toISOString(),
  };
}

function dedupe(ids: readonly string[]): string[] {
  return [...new Set(ids)];
}

/** Ids the learner got wrong — the raw material of the review/retest stages. */
export function wrongAnswerIds(answers: readonly AnswerRecord[]): string[] {
  return dedupe(answers.filter((a) => !a.correct).map((a) => a.itemId));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isStudyItem(value: unknown): value is StudyItem {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.question === 'string' &&
    typeof value.points === 'number' &&
    Number.isFinite(value.points) &&
    value.points > 0 &&
    (value.guidance === undefined || typeof value.guidance === 'string') &&
    (value.sceneId === undefined || typeof value.sceneId === 'string') &&
    (value.conceptIds === undefined ||
      (Array.isArray(value.conceptIds) &&
        value.conceptIds.every((id) => typeof id === 'string'))) &&
    (value.difficulty === undefined ||
      (typeof value.difficulty === 'number' && Number.isFinite(value.difficulty)))
  );
}

function isAnswerRecord(value: unknown): value is AnswerRecord {
  return (
    isRecord(value) &&
    typeof value.itemId === 'string' &&
    typeof value.answer === 'string' &&
    typeof value.score === 'number' &&
    Number.isFinite(value.score) &&
    typeof value.comment === 'string' &&
    typeof value.correct === 'boolean'
  );
}

function isAnswerArray(value: unknown): value is AnswerRecord[] {
  return Array.isArray(value) && value.every(isAnswerRecord);
}

function isDiagnosisResult(value: unknown): value is DiagnosisResult {
  return (
    isRecord(value) &&
    isAnswerArray(value.answers) &&
    typeof value.initialMastery === 'number' &&
    Number.isFinite(value.initialMastery) &&
    typeof value.diagnosedAt === 'string'
  );
}

function isRetestResult(value: unknown): value is RetestResult {
  return (
    isRecord(value) &&
    isAnswerArray(value.answers) &&
    typeof value.passed === 'boolean' &&
    typeof value.score === 'number' &&
    Number.isFinite(value.score) &&
    typeof value.retestedAt === 'string'
  );
}

function requireDiagnosis(value: DiagnosisResult | undefined): DiagnosisResult {
  if (!isDiagnosisResult(value)) {
    throw new InvalidStudyEventDataError('DIAGNOSE_COMPLETE requires a valid diagnosis result');
  }
  return value;
}

function requireRetest(value: RetestResult | undefined): RetestResult {
  if (!isRetestResult(value)) {
    throw new InvalidStudyEventDataError('RETEST_* requires a valid retest result');
  }
  return value;
}

function requireAnswers(value: AnswerRecord[] | undefined): AnswerRecord[] {
  if (value !== undefined && !isAnswerArray(value)) {
    throw new InvalidStudyEventDataError('PRACTICE_COMPLETE answers must be graded AnswerRecords');
  }
  return value ?? [];
}

/**
 * Advance the session by one event.
 *
 * Stage legality is decided by the pure machine in `lib/study/loop.ts`; an
 * illegal event throws before any field is touched, so a rejected transition
 * cannot half-update the session. Data rules are checked per event.
 */
export function reduceSession(
  session: StudySession,
  event: LoopEvent,
  data: StudyEventData = {},
  now: Date = new Date(),
): StudySession {
  if (!isLoopEvent(event)) {
    throw new InvalidStudyEventDataError(`Unknown study event: ${String(event)}`);
  }
  const stage = transition(session.stage, event);
  const updatedAt = now.toISOString();

  switch (event) {
    case 'DIAGNOSE_COMPLETE': {
      const diagnosis = requireDiagnosis(data.diagnosis);
      return {
        ...session,
        stage,
        diagnosis,
        practiceAnswers: [],
        mistakeIds: wrongAnswerIds(diagnosis.answers),
        retest: null,
        updatedAt,
      };
    }
    case 'PRACTICE_COMPLETE': {
      const answers = requireAnswers(data.answers);
      const answered = new Set(answers.map((a) => a.itemId));
      // Items skipped in this practice round remain open; newly wrong items
      // join them. Items answered correctly this round leave the mistake list.
      const mistakeIds = dedupe([
        ...session.mistakeIds.filter((id) => !answered.has(id)),
        ...wrongAnswerIds(answers),
      ]);
      return {
        ...session,
        stage,
        practiceAnswers: [...session.practiceAnswers, ...answers],
        mistakeIds,
        updatedAt,
      };
    }
    case 'REVIEW_COMPLETE':
      return { ...session, stage, updatedAt };
    case 'RETEST_PASSED': {
      const retest = requireRetest(data.retest);
      if (!retest.passed) {
        throw new InvalidStudyEventDataError('RETEST_PASSED requires retest.passed === true');
      }
      return { ...session, stage, retest, mistakeIds: [], updatedAt };
    }
    case 'RETEST_FAILED': {
      const retest = requireRetest(data.retest);
      if (retest.passed) {
        throw new InvalidStudyEventDataError('RETEST_FAILED requires retest.passed === false');
      }
      const failed = wrongAnswerIds(retest.answers);
      return {
        ...session,
        stage,
        retest,
        // Fresh practice round: keep only the still-wrong concepts.
        practiceAnswers: [],
        mistakeIds: failed.length > 0 ? failed : session.mistakeIds,
        updatedAt,
      };
    }
    case 'RESTART':
      return { ...createSession(session.courseId, now), sessionId: session.sessionId };
  }
}

/** Minimal browser storage surface; injectable so tests need no jsdom. */
export type StudyStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

export interface StudySessionStore {
  load(courseId: string): StudySession | null;
  save(session: StudySession): void;
  clear(courseId: string): void;
}

const MEMORY_ENTRIES = new Map<string, string>();

function fallbackStorage(): StudyStorage {
  return {
    getItem: (key) => MEMORY_ENTRIES.get(key) ?? null,
    setItem: (key, value) => {
      MEMORY_ENTRIES.set(key, value);
    },
    removeItem: (key) => {
      MEMORY_ENTRIES.delete(key);
    },
  };
}

function defaultStorage(): StudyStorage {
  try {
    if (typeof globalThis !== 'undefined' && globalThis.localStorage)
      return globalThis.localStorage;
  } catch {
    // Privacy modes can throw on access; fall through to the in-memory store.
  }
  return fallbackStorage();
}

/** Versioned, course-scoped key — encoding avoids collisions between ids. */
export function studySessionKey(courseId: string): string {
  return `openmaic.study.v1.${encodeURIComponent(courseId)}`;
}

function isStoredSession(value: unknown, courseId: string): value is StudySession {
  return (
    isRecord(value) &&
    typeof value.sessionId === 'string' &&
    value.courseId === courseId &&
    isStudyStage(value.stage) &&
    Array.isArray(value.items) &&
    value.items.every(isStudyItem) &&
    (value.diagnosis === null || isDiagnosisResult(value.diagnosis)) &&
    isAnswerArray(value.practiceAnswers) &&
    Array.isArray(value.mistakeIds) &&
    value.mistakeIds.every((id) => typeof id === 'string') &&
    (value.retest === null || isRetestResult(value.retest)) &&
    typeof value.updatedAt === 'string'
  );
}

/**
 * Local persistence for study sessions. A malformed or foreign payload is
 * treated as "no session" rather than half-hydrated — a resumed loop must
 * always start from a structurally valid state.
 */
export function createLocalStudySessionStore(
  storage: StudyStorage = defaultStorage(),
): StudySessionStore {
  return {
    load(courseId) {
      const raw = storage.getItem(studySessionKey(courseId));
      if (raw === null) return null;
      try {
        const parsed: unknown = JSON.parse(raw);
        return isStoredSession(parsed, courseId) ? parsed : null;
      } catch {
        return null;
      }
    },
    save(session) {
      storage.setItem(studySessionKey(session.courseId), JSON.stringify(session));
    },
    clear(courseId) {
      storage.removeItem(studySessionKey(courseId));
    },
  };
}
