import { describe, expect, it } from 'vitest';

import {
  CONFIDENCE_GAIN,
  DEFAULT_TIER,
  EWMA_ALPHA,
  MAX_SIGNAL_HISTORY,
  MIN_CONFIDENCE_FOR_PROMOTION,
  TIER_BOUNDS,
  aggregateMastery,
  chooseTier,
  commitPromotion,
  createMastery,
  needsRemediation,
  shouldPromote,
  updateMastery,
  type MasterySignal,
} from '@/lib/adaptive-learning/proficiency';

function sig(
  direction: number,
  weight: number,
  ts = '2026-01-01T00:00:00.000Z',
  kind: MasterySignal['kind'] = 'quiz_accuracy',
): MasterySignal {
  return { kind, direction, weight, ts };
}

describe('documented constants (contract locks)', () => {
  it('matches the PBL v2 calibration', () => {
    expect(EWMA_ALPHA).toBe(0.2);
    expect(CONFIDENCE_GAIN).toBe(0.5);
    expect(MIN_CONFIDENCE_FOR_PROMOTION).toBe(0.4);
    expect(DEFAULT_TIER).toBe('intermediate');
    expect(TIER_BOUNDS).toEqual({
      enterAdvanced: 0.5,
      leaveAdvanced: 0.2,
      enterBeginner: -0.33,
      leaveBeginner: -0.2,
    });
  });
});

describe('updateMastery — EWMA', () => {
  it('moves the score up by exactly ALPHA * direction * weight', () => {
    const base = { ...createMastery('intermediate'), confidence: 0.5 };
    const next = updateMastery(base, sig(1, 0.5));
    // 0.2 * 1 * 0.5 + 0.8 * 0 = 0.1
    expect(next.score).toBeCloseTo(0.1, 10);
    // 0.5 + 0.5 * CONFIDENCE_GAIN(0.5) = 0.75
    expect(next.confidence).toBeCloseTo(0.75, 10);
    expect(next.lastUpdatedAt).toBe('2026-01-01T00:00:00.000Z');
    expect(base.score).toBe(0); // pure, no mutation
    expect(base.signals).toHaveLength(0);
  });

  it('moves the score down on a negative signal', () => {
    const base = { ...createMastery('intermediate'), confidence: 0 };
    const next = updateMastery(base, sig(-1, 1));
    expect(next.score).toBeCloseTo(-0.2, 10);
    expect(next.confidence).toBeCloseTo(0.5, 10);
  });

  it('accumulates across signals rather than replacing', () => {
    let state = { ...createMastery('intermediate'), confidence: 0.5 };
    state = updateMastery(state, sig(1, 0.5)); // score 0.1
    state = updateMastery(state, sig(1, 0.5)); // 0.2 * 0.5 + 0.8 * 0.1 = 0.18
    expect(state.score).toBeCloseTo(0.18, 10);
    expect(state.confidence).toBeCloseTo(1, 10); // capped
    expect(state.signals).toHaveLength(2);
  });

  it('clamps score and confidence into their ranges', () => {
    const base = { ...createMastery('advanced'), confidence: 0.9 };
    expect(updateMastery(base, sig(1, 1)).score).toBe(1);
    expect(updateMastery(base, sig(1, 1)).confidence).toBe(1);
    expect(updateMastery({ ...createMastery('beginner'), confidence: 0.1 }, sig(-1, 1)).score).toBe(-1);
  });

  it('caps retained signal history', () => {
    let state = createMastery();
    for (let i = 0; i < MAX_SIGNAL_HISTORY + 10; i += 1) {
      state = updateMastery(state, sig(1, 0.1, `t-${i}`));
    }
    expect(state.signals).toHaveLength(MAX_SIGNAL_HISTORY);
    expect(state.signals[0].ts).toBe('t-10');
  });
});

describe('chooseTier — boundaries and hysteresis', () => {
  it('enters advanced only strictly above enterAdvanced', () => {
    expect(chooseTier(0.4, 'intermediate')).toBe('intermediate');
    expect(chooseTier(0.5, 'intermediate')).toBe('intermediate');
    expect(chooseTier(0.51, 'intermediate')).toBe('advanced');
  });

  it('enters beginner only strictly below enterBeginner', () => {
    expect(chooseTier(-0.33, 'intermediate')).toBe('intermediate');
    expect(chooseTier(-0.34, 'intermediate')).toBe('beginner');
  });

  it('holds advanced until the score drops below leaveAdvanced', () => {
    expect(chooseTier(0.2, 'advanced')).toBe('advanced');
    expect(chooseTier(0.19, 'advanced')).toBe('intermediate');
  });

  it('holds beginner until the score rises above leaveBeginner', () => {
    expect(chooseTier(-0.2, 'beginner')).toBe('beginner');
    expect(chooseTier(-0.19, 'beginner')).toBe('intermediate');
  });

  it('anchors on the no-evidence default when tier is unset', () => {
    expect(chooseTier(0)).toBe('intermediate');
    expect(chooseTier(0.8, '')).toBe('advanced');
  });
});

describe('shouldPromote — confidence gate', () => {
  it('refuses promotion below the confidence floor', () => {
    const low = { tier: 'intermediate' as const, score: 0.8, confidence: MIN_CONFIDENCE_FOR_PROMOTION - 0.01 };
    expect(shouldPromote(low)).toEqual({ promote: false, reason: 'low confidence' });
  });

  it('promotes at the floor once score crosses the boundary', () => {
    const ready = { tier: 'intermediate' as const, score: 0.8, confidence: MIN_CONFIDENCE_FOR_PROMOTION };
    expect(shouldPromote(ready)).toEqual({
      promote: true,
      to: 'advanced',
      reason: 'crossed bucket boundary',
    });
  });

  it('also refuses demotion on thin evidence', () => {
    expect(
      shouldPromote({ tier: 'intermediate', score: -0.6, confidence: 0.3 }),
    ).toEqual({ promote: false, reason: 'low confidence' });
  });

  it('is a no-op when the desired tier matches the current tier', () => {
    expect(shouldPromote({ tier: 'intermediate', score: 0, confidence: 1 })).toEqual({
      promote: false,
      reason: 'same tier',
    });
  });

  it('commitPromotion returns a new state without touching the score', () => {
    const before = createMastery('intermediate');
    const after = commitPromotion(before, 'advanced');
    expect(after.tier).toBe('advanced');
    expect(after.score).toBe(before.score);
    expect(before.tier).toBe('intermediate');
  });
});

describe('needsRemediation', () => {
  it('flags a beginner tier immediately', () => {
    expect(needsRemediation({ tier: 'beginner', score: -0.1, confidence: 0.2 })).toBe(true);
  });
  it('flags a low score with sufficient confidence', () => {
    expect(needsRemediation({ tier: 'intermediate', score: -0.4, confidence: 0.5 })).toBe(true);
  });
  it('does not flag low score on thin evidence', () => {
    expect(needsRemediation({ tier: 'intermediate', score: -0.4, confidence: 0.3 })).toBe(false);
  });
});

describe('aggregateMastery — static shrinkage', () => {
  it('falls back to the no-evidence default', () => {
    expect(aggregateMastery([])).toMatchObject({ tier: 'intermediate', score: 0, confidence: 0.1 });
  });

  it('keeps one strong quiz signal inside the intermediate band', () => {
    const state = aggregateMastery([sig(1, 0.5)]);
    expect(state.tier).toBe('intermediate');
    expect(state.score).toBeCloseTo(0.5 / 1.2, 10);
    expect(state.confidence).toBeCloseTo(0.5 / 1.2, 10);
  });

  it('lets two corroborating near-maximal signals cross into advanced', () => {
    const state = aggregateMastery([sig(1, 0.5), sig(0.8, 0.5)]); // (0.9/1.0) * 1.0/1.7 ≈ 0.529
    expect(state.score).toBeCloseTo(0.9 / 1.7, 10);
    expect(state.tier).toBe('advanced');
  });
});
