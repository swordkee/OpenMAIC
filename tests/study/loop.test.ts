import { describe, expect, test } from 'vitest';

import {
  IllegalStudyTransitionError,
  LOOP_EVENTS,
  STUDY_STAGES,
  STUDY_TRANSITIONS,
  canTransition,
  isLoopEvent,
  isStudyStage,
  stageIndex,
  transition,
  tryTransition,
  type LoopEvent,
  type StudyStage,
} from '@/lib/study/loop';

/** The complete expected edge set, written independently of the implementation. */
const EXPECTED_EDGES: Record<StudyStage, Partial<Record<LoopEvent, StudyStage>>> = {
  diagnose: { DIAGNOSE_COMPLETE: 'practice' },
  practice: { PRACTICE_COMPLETE: 'review' },
  review: { REVIEW_COMPLETE: 'retest' },
  retest: { RETEST_PASSED: 'done', RETEST_FAILED: 'practice' },
  done: { RESTART: 'diagnose' },
};

describe('study loop state machine', () => {
  test('the transition table is exactly the agreed edge set (counter-example lock)', () => {
    // Enumerate every (stage, event) pair, including all illegal ones. Adding,
    // removing or retargeting any edge in STUDY_TRANSITIONS turns this red.
    for (const stage of STUDY_STAGES) {
      for (const event of LOOP_EVENTS) {
        expect(tryTransition(stage, event)).toBe(EXPECTED_EDGES[stage][event] ?? null);
        expect(canTransition(stage, event)).toBe(EXPECTED_EDGES[stage][event] !== undefined);
      }
    }
  });

  test('every stage and event name is in the canonical vocabulary', () => {
    expect(STUDY_STAGES).toEqual(['diagnose', 'practice', 'review', 'retest', 'done']);
    expect(LOOP_EVENTS).toEqual([
      'DIAGNOSE_COMPLETE',
      'PRACTICE_COMPLETE',
      'REVIEW_COMPLETE',
      'RETEST_PASSED',
      'RETEST_FAILED',
      'RESTART',
    ]);
    expect(isStudyStage('retest')).toBe(true);
    expect(isStudyStage('grading')).toBe(false);
    expect(isLoopEvent('RETEST_FAILED')).toBe(true);
    expect(isLoopEvent('SKIP')).toBe(false);
  });

  test('a first diagnosis reaches retest and done through legal edges', () => {
    let stage: StudyStage = 'diagnose';
    stage = transition(stage, 'DIAGNOSE_COMPLETE');
    expect(stage).toBe('practice');
    stage = transition(stage, 'PRACTICE_COMPLETE');
    expect(stage).toBe('review');
    stage = transition(stage, 'REVIEW_COMPLETE');
    expect(stage).toBe('retest');
    stage = transition(stage, 'RETEST_PASSED');
    expect(stage).toBe('done');
    expect(stageIndex(stage)).toBe(4);
  });

  test('illegal edges throw instead of silently skipping a phase', () => {
    const illegal: Array<[StudyStage, LoopEvent]> = [
      ['diagnose', 'PRACTICE_COMPLETE'],
      ['diagnose', 'RETEST_PASSED'],
      ['practice', 'REVIEW_COMPLETE'],
      ['practice', 'RETEST_FAILED'],
      ['review', 'DIAGNOSE_COMPLETE'],
      ['retest', 'PRACTICE_COMPLETE'],
      ['done', 'RETEST_PASSED'],
      ['done', 'REVIEW_COMPLETE'],
    ];
    for (const [stage, event] of illegal) {
      expect(() => transition(stage, event)).toThrow(IllegalStudyTransitionError);
      expect(tryTransition(stage, event)).toBeNull();
    }
    try {
      transition('diagnose', 'RETEST_PASSED');
    } catch (error) {
      expect(error).toBeInstanceOf(IllegalStudyTransitionError);
      expect((error as IllegalStudyTransitionError).from).toBe('diagnose');
      expect((error as IllegalStudyTransitionError).event).toBe('RETEST_PASSED');
    }
  });

  test('a failed retest loops back to practice and done can restart', () => {
    expect(transition('retest', 'RETEST_FAILED')).toBe('practice');
    expect(transition('done', 'RESTART')).toBe('diagnose');
  });
});
