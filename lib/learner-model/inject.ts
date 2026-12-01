/**
 * Read-side projection: turn a learner's profile + mastery into text a
 * generation or chat prompt can include.
 *
 * Pure by construction — no storage, no runtime, no React, no network. Callers
 * pass the objects they already read from `./store.ts`; other branches
 * (mistake bank, adaptive practice, the study loop) reuse this without
 * importing anything heavy.
 *
 * The output is advisory context, not an instruction to gate content: it says
 * who the learner is and which concepts are weak, and leaves the prompting
 * decision to the caller. Numbers are rendered with two decimals so the text
 * is stable enough to snapshot in tests.
 */
import {
  LEARNER_STAGE_LABELS,
  type ConceptMastery,
  type LearnerProfile,
  type LearningEvent,
} from './types';

/** The profile fields the projection reads. Accepts a full `LearnerProfile`. */
export type LearnerProfileView = Pick<
  LearnerProfile,
  'stage' | 'subject' | 'goals' | 'preferences'
>;

export interface LearnerContextInput {
  profile: LearnerProfileView | null;
  mastery: readonly ConceptMastery[];
  /** Optional recent events, summarised as counts by kind. */
  events?: readonly LearningEvent[];
  /** How many concepts to name. Defaults to 6. */
  maxConcepts?: number;
  /** Score at or below which a concept is `needs practice`. Defaults to 0.6. */
  weakThreshold?: number;
  /** Score at or above which a concept is `strong`. Defaults to 0.8. */
  strongThreshold?: number;
  /** Hard cap on the rendered text. Defaults to {@link DEFAULT_MAX_CHARS}. */
  maxChars?: number;
}

export interface LearnerContextSummary {
  /** The text to prepend to a system prompt; `''` when there is nothing to say. */
  text: string;
  /** Weakest concepts first: the best practice targets. */
  focusConceptIds: string[];
  /** Concepts the learner is already solid on. */
  strongConceptIds: string[];
  /** One line describing the profile (may be `''`). */
  profileLine: string;
}

export const DEFAULT_MAX_CONCEPTS = 6;
export const DEFAULT_WEAK_THRESHOLD = 0.6;
export const DEFAULT_STRONG_THRESHOLD = 0.8;
export const DEFAULT_MAX_CHARS = 1200;

const MASTERY_SECTIONS = {
  weak: 'needs practice',
  developing: 'developing',
  strong: 'solid',
} as const;

function formatScore(value: number): string {
  return Number.isFinite(value) ? value.toFixed(2) : '0.00';
}

function preferenceSummary(preferences: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(preferences)) {
    if (value === null || value === undefined || value === '') continue;
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      parts.push(`${key}=${String(value)}`);
    }
    if (parts.length >= 6) break;
  }
  return parts.join(', ');
}

/** One line: stage, subject, goals, preferences. `''` for a missing profile. */
export function summarizeLearnerProfile(profile: LearnerProfileView | null): string {
  if (!profile) return '';
  const parts: string[] = [];
  if (profile.stage) {
    parts.push(`stage: ${LEARNER_STAGE_LABELS[profile.stage] ?? profile.stage}`);
  }
  if (profile.subject) parts.push(`current subject: ${profile.subject}`);
  const goals = profile.goals.filter((goal) => typeof goal === 'string' && goal.trim() !== '');
  if (goals.length > 0) parts.push(`goals: ${goals.slice(0, 4).join('; ')}`);
  const preferences = preferenceSummary(profile.preferences ?? {});
  if (preferences) parts.push(`preferences: ${preferences}`);
  return parts.length === 0 ? '' : `Learner profile — ${parts.join(' | ')}.`;
}

/**
 * Mastery lines, weakest first. Concepts without any real evidence
 * (`confidence` below 0.25 and score below 0.5) are still named — they are
 * diagnosis targets — but a scope with no rows yields `''`.
 */
export function summarizeConceptMastery(
  mastery: readonly ConceptMastery[],
  options: {
    maxConcepts?: number;
    weakThreshold?: number;
    strongThreshold?: number;
  } = {},
): string {
  if (mastery.length === 0) return '';
  const maxConcepts = Math.max(1, options.maxConcepts ?? DEFAULT_MAX_CONCEPTS);
  const weak = options.weakThreshold ?? DEFAULT_WEAK_THRESHOLD;
  const strong = options.strongThreshold ?? DEFAULT_STRONG_THRESHOLD;
  const ordered = [...mastery].sort(
    (a, b) => a.score - b.score || a.conceptId.localeCompare(b.conceptId),
  );
  const lines = ordered.slice(0, maxConcepts).map((concept) => {
    const band =
      concept.score >= strong
        ? MASTERY_SECTIONS.strong
        : concept.score <= weak
          ? MASTERY_SECTIONS.weak
          : MASTERY_SECTIONS.developing;
    return `- ${concept.conceptId}: score ${formatScore(concept.score)}, confidence ${formatScore(
      concept.confidence,
    )} (${band})`;
  });
  const omitted = ordered.length - lines.length;
  if (omitted > 0) lines.push(`- (${omitted} more concept(s) not shown)`);
  return `Concept mastery (weakest first):\n${lines.join('\n')}`;
}

/** A compact count of recent activity, e.g. `Recent activity: quiz_attempt ×3`. */
export function summarizeRecentEvents(events: readonly LearningEvent[]): string {
  if (events.length === 0) return '';
  const counts = new Map<string, number>();
  for (const event of events) {
    counts.set(event.kind, (counts.get(event.kind) ?? 0) + 1);
  }
  const ordered = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return `Recent activity: ${ordered
    .slice(0, 5)
    .map(([kind, count]) => `${kind} ×${count}`)
    .join(', ')}.`;
}

function truncate(text: string, maxChars: number): string {
  if (maxChars <= 0) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

/**
 * The injectable summary: profile line, mastery lines and (when provided) a
 * recent-activity line, truncated to `maxChars`. `text` is `''` when there is
 * no profile and no mastery, so a caller can append it unconditionally.
 */
export function buildLearnerContextSummary(input: LearnerContextInput): LearnerContextSummary {
  const profileLine = summarizeLearnerProfile(input.profile);
  const masteryText = summarizeConceptMastery(input.mastery, {
    maxConcepts: input.maxConcepts,
    weakThreshold: input.weakThreshold,
    strongThreshold: input.strongThreshold,
  });
  const eventsText = summarizeRecentEvents(input.events ?? []);
  const sections = [profileLine, masteryText, eventsText].filter(
    (section) => section.trim() !== '',
  );
  const raw = sections.join('\n\n');
  const text = truncate(raw, input.maxChars ?? DEFAULT_MAX_CHARS);

  const weakThreshold = input.weakThreshold ?? DEFAULT_WEAK_THRESHOLD;
  const strongThreshold = input.strongThreshold ?? DEFAULT_STRONG_THRESHOLD;
  const ordered = [...input.mastery].sort((a, b) => a.score - b.score);
  return {
    text,
    focusConceptIds: ordered
      .filter((concept) => concept.score <= weakThreshold)
      .slice(0, input.maxConcepts ?? DEFAULT_MAX_CONCEPTS)
      .map((concept) => concept.conceptId),
    strongConceptIds: ordered
      .filter((concept) => concept.score >= strongThreshold)
      .map((concept) => concept.conceptId),
    profileLine,
  };
}

/** Convenience: just the text a prompt builder appends (may be `''`). */
export function renderLearnerContext(input: LearnerContextInput): string {
  return buildLearnerContextSummary(input).text;
}
