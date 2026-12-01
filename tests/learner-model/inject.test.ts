/**
 * The injection projection is pure: given a profile and mastery rows it
 * produces prompt text, focus concepts and strong concepts.
 */
import { describe, expect, it } from 'vitest';

import {
  DEFAULT_MAX_CHARS,
  buildLearnerContextSummary,
  renderLearnerContext,
  summarizeConceptMastery,
  summarizeLearnerProfile,
  summarizeRecentEvents,
} from '@/lib/learner-model/inject';
import type { ConceptMastery, LearningEvent, LearnerProfile } from '@/lib/learner-model/types';

const profile: Pick<LearnerProfile, 'stage' | 'subject' | 'goals' | 'preferences'> = {
  stage: 'junior',
  subject: 'math',
  goals: ['finish unit 3', 'exam prep'],
  preferences: { likesDiagrams: true, avoidsLongText: true },
};

const mastery: ConceptMastery[] = [
  {
    ownerId: 'o',
    learnerKey: 'k',
    conceptId: 'geometry',
    score: 0.85,
    confidence: 0.9,
    evidence: [],
    updatedAt: 1,
  },
  {
    ownerId: 'o',
    learnerKey: 'k',
    conceptId: 'fractions',
    score: 0.35,
    confidence: 0.6,
    evidence: [],
    updatedAt: 1,
  },
  {
    ownerId: 'o',
    learnerKey: 'k',
    conceptId: 'algebra',
    score: 0.65,
    confidence: 0.7,
    evidence: [],
    updatedAt: 1,
  },
];

describe('summarizeLearnerProfile', () => {
  it('renders stage, subject, goals and preferences', () => {
    const line = summarizeLearnerProfile(profile);
    expect(line).toContain('junior high school');
    expect(line).toContain('math');
    expect(line).toContain('finish unit 3');
    expect(line).toContain('likesDiagrams=true');
  });

  it('returns an empty string for a missing or empty profile', () => {
    expect(summarizeLearnerProfile(null)).toBe('');
    expect(
      summarizeLearnerProfile({ stage: null, subject: null, goals: [], preferences: {} }),
    ).toBe('');
  });
});

describe('summarizeConceptMastery', () => {
  it('lists weakest first and labels the bands', () => {
    const text = summarizeConceptMastery(mastery);
    const fractions = text.indexOf('fractions');
    const algebra = text.indexOf('algebra');
    const geometry = text.indexOf('geometry');
    expect(fractions).toBeGreaterThanOrEqual(0);
    expect(fractions).toBeLessThan(algebra);
    expect(algebra).toBeLessThan(geometry);
    expect(text).toContain('needs practice');
    expect(text).toContain('solid');
  });

  it('caps the number of named concepts and says how many were omitted', () => {
    const text = summarizeConceptMastery(mastery, { maxConcepts: 2 });
    expect(text).toContain('fractions');
    expect(text).toContain('algebra');
    expect(text).not.toContain('geometry');
    expect(text).toContain('1 more concept(s) not shown');
  });

  it('is empty without mastery rows', () => {
    expect(summarizeConceptMastery([])).toBe('');
  });
});

describe('summarizeRecentEvents', () => {
  it('counts events by kind, most frequent first', () => {
    const events = [
      { id: 1, kind: 'quiz_attempt' },
      { id: 2, kind: 'quiz_attempt' },
      { id: 3, kind: 'chat_turn' },
    ] as LearningEvent[];
    const text = summarizeRecentEvents(events);
    expect(text).toContain('quiz_attempt ×2');
    expect(text).toContain('chat_turn ×1');
    expect(text.indexOf('quiz_attempt')).toBeLessThan(text.indexOf('chat_turn'));
    expect(summarizeRecentEvents([])).toBe('');
  });
});

describe('buildLearnerContextSummary', () => {
  it('combines profile and mastery, and separates focus from strong concepts', () => {
    const summary = buildLearnerContextSummary({ profile, mastery });
    expect(summary.profileLine).toContain('junior high school');
    expect(summary.text).toContain('Learner profile');
    expect(summary.text).toContain('Concept mastery');
    expect(summary.focusConceptIds).toEqual(['fractions']);
    expect(summary.strongConceptIds).toEqual(['geometry']);
  });

  it('is empty when there is nothing to inject', () => {
    const summary = buildLearnerContextSummary({ profile: null, mastery: [] });
    expect(summary.text).toBe('');
    expect(renderLearnerContext({ profile: null, mastery: [] })).toBe('');
  });

  it('truncates to maxChars', () => {
    const text = renderLearnerContext({ profile, mastery, maxChars: 60 });
    expect(text.length).toBeLessThanOrEqual(60);
    expect(text.endsWith('…')).toBe(true);
    expect(renderLearnerContext({ profile, mastery }).length).toBeLessThanOrEqual(
      DEFAULT_MAX_CHARS,
    );
  });

  it('includes a recent-activity line when events are supplied', () => {
    const events = [{ id: 1, kind: 'quiz_attempt' }] as LearningEvent[];
    const summary = buildLearnerContextSummary({ profile, mastery, events });
    expect(summary.text).toContain('Recent activity');
  });
});
