import { describe, expect, it } from 'vitest';

import {
  selectNext,
  targetDifficulty,
  type CandidateItem,
  type SelectionInput,
} from '@/lib/adaptive-learning/selector';

const mastery = { tier: 'intermediate' as const, score: 0, confidence: 0.5 };

const candidates: CandidateItem[] = [
  { id: 'easy', kind: 'quiz', difficulty: -0.6, conceptIds: ['c1'] },
  { id: 'matched', kind: 'quiz', difficulty: 0.1, conceptIds: ['c2'] },
  { id: 'hard', kind: 'quiz', difficulty: 0.9, conceptIds: ['c3'] },
];

describe('targetDifficulty', () => {
  it('centres on the current tier with a small stretch when confident', () => {
    // intermediate centre 0 + 0 score contribution + 0.1 stretch
    expect(targetDifficulty(mastery)).toBeCloseTo(0.1, 10);
  });

  it('pulls the target down into the beginner band during remediation', () => {
    const struggling = { tier: 'intermediate' as const, score: -0.5, confidence: 0.8 };
    // beginner centre -0.6 + (-0.5 * 0.25) = -0.725, no stretch
    expect(targetDifficulty(struggling)).toBeCloseTo(-0.725, 10);
  });
});

describe('selectNext — ranking', () => {
  it('puts the difficulty-matched candidate first with no other evidence', () => {
    const result = selectNext({ mastery, candidates });
    expect(result.remediation).toBe(false);
    expect(result.nextItem?.item.id).toBe('matched');
    expect(result.ranked.map((r) => r.item.id)).toEqual(['matched', 'easy', 'hard']);
  });

  it('promotes a mistaken, weakly-mastered concept above the matched item', () => {
    const input: SelectionInput = {
      mastery,
      candidates,
      conceptMastery: [
        { conceptId: 'c1', score: -0.8, confidence: 0.9 },
        { conceptId: 'c2', score: 0.9, confidence: 0.9 },
      ],
      mistakes: [{ conceptIds: ['c1'], count: 3 }],
    };
    const result = selectNext(input);
    expect(result.nextItem?.item.id).toBe('easy');
    expect(result.nextItem?.breakdown.mistakeBoost).toBe(1);
    expect(result.nextItem?.reasons).toContain('targets 3 recorded mistake(s)');
  });

  it('penalises a candidate whose prerequisite is not mastered', () => {
    const input: SelectionInput = {
      mastery,
      candidates,
      conceptMastery: [{ conceptId: 'c2', score: -0.8, confidence: 0.9 }],
      prerequisites: [{ conceptId: 'c3', requires: ['c2'] }],
    };
    const result = selectNext(input);
    expect(result.ranked[result.ranked.length - 1].item.id).toBe('hard');
    expect(result.ranked.find((r) => r.item.id === 'hard')?.breakdown.prerequisitePenalty).toBe(0.5);
    expect(result.ranked.find((r) => r.item.id === 'hard')?.reasons).toContain(
      'has an unmet prerequisite concept',
    );
  });

  it('is deterministic and breaks ties by id then input order', () => {
    const input: SelectionInput = {
      mastery,
      candidates: [
        { id: 'b', kind: 'quiz', difficulty: 0.1, conceptIds: [] },
        { id: 'a', kind: 'quiz', difficulty: 0.1, conceptIds: [] },
        { id: 'a2', kind: 'quiz', difficulty: 0.1, conceptIds: [] },
      ],
    };
    const first = selectNext(input);
    const second = selectNext(input);
    expect(second).toEqual(first);
    expect(first.ranked.map((r) => r.item.id)).toEqual(['a', 'a2', 'b']);
  });

  it('returns a null nextItem for an empty candidate set', () => {
    const result = selectNext({ mastery, candidates: [] });
    expect(result.nextItem).toBeNull();
    expect(result.ranked).toEqual([]);
  });

  it('does not mutate its inputs', () => {
    const input: SelectionInput = {
      mastery,
      candidates,
      mistakes: [{ conceptIds: ['c1'], count: 2 }],
    };
    const before = JSON.stringify(input);
    selectNext(input);
    expect(JSON.stringify(input)).toBe(before);
  });
});
