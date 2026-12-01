/**
 * POST /api/adaptive/next — rank candidate quiz/concept items for a learner.
 *
 * Owner-fenced. The selector itself is a pure function of the request body:
 * this route holds no store and reads no other owner's data, so a caller can
 * only ever score candidates it supplied itself.
 */
import type { NextRequest } from 'next/server';
import { NextResponse } from 'next/server';

import { withRequestOwner } from '@/lib/server/identity/with-owner';
import {
  selectNext,
  type CandidateItem,
  type ConceptMastery,
  type MistakeRecord,
  type Prerequisite,
  type SelectionInput,
} from '@/lib/adaptive-learning/selector';
import type { Tier } from '@/lib/adaptive-learning/proficiency';

export const runtime = 'nodejs';

const MAX_CANDIDATES = 500;
const MAX_CONCEPTS = 500;
const TIERS = new Set<Tier>(['beginner', 'intermediate', 'advanced']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function finiteOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Defensive parse: never throws, so a malformed body is a 400, not a 500. */
function parseSelectionInput(body: unknown): { ok: true; value: SelectionInput } | { ok: false; error: string } {
  if (!isRecord(body)) return { ok: false, error: 'body must be an object' };
  const mastery = body.mastery;
  if (!isRecord(mastery)) return { ok: false, error: 'mastery must be an object' };
  if (typeof mastery.tier !== 'string' || !TIERS.has(mastery.tier as Tier)) {
    return { ok: false, error: 'mastery.tier must be beginner | intermediate | advanced' };
  }
  const score = finiteOrNull(mastery.score);
  const confidence = finiteOrNull(mastery.confidence);
  if (score === null || confidence === null) {
    return { ok: false, error: 'mastery.score and mastery.confidence must be finite numbers' };
  }
  if (!Array.isArray(body.candidates)) return { ok: false, error: 'candidates must be an array' };
  if (body.candidates.length > MAX_CANDIDATES) {
    return { ok: false, error: `candidates exceeds ${MAX_CANDIDATES}` };
  }

  const candidates: CandidateItem[] = [];
  for (const raw of body.candidates) {
    if (!isRecord(raw) || typeof raw.id !== 'string') {
      return { ok: false, error: 'each candidate needs a string id' };
    }
    candidates.push({
      id: raw.id,
      kind: typeof raw.kind === 'string' ? raw.kind : 'quiz',
      difficulty: finiteOrNull(raw.difficulty) ?? 0,
      conceptIds: Array.isArray(raw.conceptIds)
        ? raw.conceptIds.filter((id): id is string => typeof id === 'string')
        : [],
    });
  }

  const conceptMastery: ConceptMastery[] = [];
  if (body.conceptMastery !== undefined) {
    if (!Array.isArray(body.conceptMastery) || body.conceptMastery.length > MAX_CONCEPTS) {
      return { ok: false, error: 'conceptMastery must be an array within the size limit' };
    }
    for (const raw of body.conceptMastery) {
      if (!isRecord(raw) || typeof raw.conceptId !== 'string') {
        return { ok: false, error: 'each conceptMastery needs a string conceptId' };
      }
      conceptMastery.push({
        conceptId: raw.conceptId,
        score: finiteOrNull(raw.score) ?? 0,
        confidence: finiteOrNull(raw.confidence) ?? 0,
      });
    }
  }

  const mistakes: MistakeRecord[] = [];
  if (body.mistakes !== undefined) {
    if (!Array.isArray(body.mistakes)) return { ok: false, error: 'mistakes must be an array' };
    for (const raw of body.mistakes) {
      if (!isRecord(raw)) return { ok: false, error: 'each mistake must be an object' };
      mistakes.push({
        conceptIds: Array.isArray(raw.conceptIds)
          ? raw.conceptIds.filter((id): id is string => typeof id === 'string')
          : [],
        count: finiteOrNull(raw.count) ?? 0,
      });
    }
  }

  const prerequisites: Prerequisite[] = [];
  if (body.prerequisites !== undefined) {
    if (!Array.isArray(body.prerequisites)) {
      return { ok: false, error: 'prerequisites must be an array' };
    }
    for (const raw of body.prerequisites) {
      if (!isRecord(raw) || typeof raw.conceptId !== 'string') {
        return { ok: false, error: 'each prerequisite needs a string conceptId' };
      }
      prerequisites.push({
        conceptId: raw.conceptId,
        requires: Array.isArray(raw.requires)
          ? raw.requires.filter((id): id is string => typeof id === 'string')
          : [],
      });
    }
  }

  return {
    ok: true,
    value: { mastery: { tier: mastery.tier as Tier, score, confidence }, candidates, conceptMastery, mistakes, prerequisites },
  };
}

export async function POST(req: NextRequest) {
  return withRequestOwner(req, async ({ ownerId }, responseHeaders) => {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return NextResponse.json(
        { error: 'invalid-json', message: 'Request body must be valid JSON.' },
        { status: 400, headers: responseHeaders },
      );
    }
    const parsed = parseSelectionInput(body);
    if (!parsed.ok) {
      return NextResponse.json(
        { error: 'invalid-input', message: parsed.error },
        { status: 400, headers: responseHeaders },
      );
    }
    // Echo only the caller's own owner id — this route holds no shared state.
    return NextResponse.json({ ownerId, ...selectNext(parsed.value) }, { headers: responseHeaders });
  });
}
