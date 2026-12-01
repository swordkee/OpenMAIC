# Learner model contract (P0-1)

Status: implemented on `feat/learner-model` (base `b5c9f6c`). This document is
the alignment surface for the branches that build on top of it:

- **P0-2 mistake bank** — appends `quiz_attempt` events and lowers mastery.
- **P0-3 adaptive practice** — reads mastery to pick the next question.
- **P0-4 study loop** — writes profile, reads both, renders the loop.
- chat / PBL / generation — read the profile + mastery through `inject.ts`.

Nothing here depends on the agent runtime. Storage is the existing server
persistence provider (`pool` + `withTransaction`).

## Identity

Every row is partitioned by the compound key `(ownerId, learnerKey)`.

| value | source | who sets it |
|---|---|---|
| `ownerId` | `withRequestOwner(req, …)` → `principal.ownerId` | server only; never a request field |
| `learnerKey` | client runtime partition key (`lib/runtime/learner-key.ts`, e.g. `anon:<uuid>`) | client supplies it on every call; server validates it |

`learnerKey` is a single printable token, 1–200 chars, no whitespace or
control characters (`LEARNER_KEY_PATTERN`). A key is never normalized:
rewriting one would split a learner in two.

## Types (`lib/learner-model/types.ts`)

```ts
type LearnerStage =
  | 'preschool' | 'primary' | 'junior' | 'senior'
  | 'vocational' | 'undergraduate' | 'adult' | 'unknown';

type LearningEventKind =
  | 'scene_open' | 'quiz_attempt' | 'chat_turn'
  | 'pbl_observation' | 'mastery_observation' | 'profile_update'
  | 'note' | 'custom';

interface LearnerScope { ownerId: string; learnerKey: string }

interface LearnerProfile {
  ownerId: string; learnerKey: string;
  stage: LearnerStage | null;      // null = not stated
  subject: string | null;
  goals: string[];                 // always present
  preferences: Record<string, unknown>; // always present
  createdAt: number; updatedAt: number; // epoch millis
}

interface UpsertLearnerProfileInput {
  stage?: LearnerStage | null;     // omitted/null keeps stored value
  subject?: string | null;
  goals?: string[] | null;         // replaces when present
  preferences?: Record<string, unknown> | null;
}

interface MasteryEvidence {
  kind: 'quiz' | 'chat' | 'pbl' | 'self_report' | 'teacher' | 'custom';
  sourceId?: string; stageId?: string; sceneId?: string;
  weight?: number; note?: string; at?: number;
  meta?: Record<string, unknown>;
}

interface ConceptMastery {
  ownerId: string; learnerKey: string; conceptId: string;
  score: number;       // 0..1, how well
  confidence: number;  // 0..1, how sure
  evidence: MasteryEvidence[];
  updatedAt: number;
}

interface UpsertConceptMasteryInput {
  conceptId: string; score: number;
  confidence?: number;   // omitted: 0.5 on insert, keep stored on update
  evidence?: MasteryEvidence[]; // omitted: keep stored
}

interface LearningEvent {           // append-only, id assigned by the DB
  id: number; ownerId: string; learnerKey: string;
  kind: LearningEventKind;
  payload: Record<string, unknown>;
  stageId: string | null; sceneId: string | null;
  at: number;                       // epoch millis, defaults to Date.now()
}
```

Also exported: `LEARNER_STAGES`, `LEARNER_STAGE_LABELS`, `LEARNING_EVENT_KINDS`,
`MASTERY_EVIDENCE_KINDS`, `LEARNER_KEY_PATTERN`, `isLearnerStage`,
`isLearningEventKind`, `isValidLearnerKey`, `ListMasteryOptions`,
`ListLearningEventsOptions`, `RecordObservationInput`, `RecordObservationResult`.

## Storage (`lib/learner-model/store.ts`)

Tables (`learner_` prefix; created idempotently by
`ensureLearnerModelSchema`, which the store facade runs once per pool):

| table | key | notable columns |
|---|---|---|
| `learner_profiles` | `(owner_id, learner_key)` | `stage, subject, goals, preferences` (JSON text), `created_at, updated_at` |
| `learner_concepts` | `(owner_id, learner_key, concept_id)` | `score, confidence` (double), `evidence` (JSON text), `updated_at` |
| `learner_events` | `id BIGSERIAL` | `(owner_id, learner_key, id)` index, `kind, payload, stage_id, scene_id, at` |

Portability rules the SQL follows: `$n` placeholders only, no PostgreSQL array
types, no `jsonb` (JSON is TEXT), timestamps are epoch-millisecond doubles.
The tests run the same statements on embedded PGlite and on the in-memory
queryable.

Plain functions (caller ensures the schema once):

```ts
ensureLearnerModelSchema(queryable)
getLearnerProfile(queryable, scope)
upsertLearnerProfile(queryable, scope, input)
getConceptMastery(queryable, scope, conceptId)
listConceptMastery(queryable, scope, { conceptIds?, limit? })   // weakest first
upsertConceptMastery(queryable, scope, input)
appendLearningEvent(queryable, scope, input)
listLearningEvents(queryable, scope, { afterId?, kinds?, limit? }) // oldest first
```

Provider-bound facade (used by the routes; `ensureSchema` is memoised per
queryable object):

```ts
const store = createLearnerModelStore({ queryable: provider.pool, withTransaction });
await store.recordObservation(scope, {
  mastery: { conceptId, score, confidence, evidence },
  event:   { kind: 'quiz_attempt', payload, stageId, sceneId },
}); // both writes in one transaction when withTransaction is supplied
```

`recordObservation` is the write the quiz / chat / PBL hooks should use: the
ledger entry and the mastery update land together or not at all.

Limits: mastery list defaults to 200 (max 1000), events to 100 (max 500).
Unknown or out-of-range input throws `LearnerModelInputError` (the routes map
it to 400 with `errorCode: INVALID_REQUEST`).

## Injection (`lib/learner-model/inject.ts`)

Pure functions; no storage/runtime imports. Feed them objects you already
read:

```ts
buildLearnerContextSummary({ profile, mastery, events?, maxConcepts?, weakThreshold?, strongThreshold?, maxChars? })
// → { text, focusConceptIds, strongConceptIds, profileLine }
renderLearnerContext(input) // → text ('' when nothing to say)
summarizeLearnerProfile(profile)
summarizeConceptMastery(mastery, options)
summarizeRecentEvents(events)
```

Defaults: `maxConcepts` 6, weak ≤ 0.6, strong ≥ 0.8, `maxChars` 1200. The
text lists concepts weakest first and is truncated with `…`. Callers append it
to a system prompt; it is advisory, not a gate.

## HTTP API

All routes: `runtime = 'nodejs'`, owner from `withRequestOwner`, `learnerKey`
required. Without `DATABASE_URL` the whole surface answers `404` (the same
gate as `/api/folders`). Errors use the repo envelope
`{ success: false, errorCode, error, details? }`; unknown resources/malformed
input never produce a stack trace or a bare 500.

### `GET/POST /api/learner/profile`

- `GET ?learnerKey=` → `200 { profile: LearnerProfile | null }`
- `POST { learnerKey, stage?, subject?, goals?, preferences? }` →
  `200 { profile: LearnerProfile }`. Omitted fields keep their stored value.

### `GET/POST /api/learner/mastery`

- `GET ?learnerKey=&conceptId=` → `200 { mastery: ConceptMastery | null }`
- `GET ?learnerKey=&limit=` → `200 { mastery: ConceptMastery[] }` (weakest first)
- `POST { learnerKey, conceptId, score, confidence?, evidence? }` →
  `200 { mastery: ConceptMastery }`. `score`/`confidence` must be 0..1.

### `GET/POST /api/learner/events`

- `GET ?learnerKey=&limit=&afterId=&kinds=a,b` →
  `200 { events: LearningEvent[] }` (oldest first; keyset paging on `afterId`)
- `POST { learnerKey, kind, payload?, stageId?, sceneId?, at? }` →
  `201 { event: LearningEvent }`. Payload ≤ 64 KiB serialized. There is no
  update or delete endpoint: the ledger is append-only.

Status codes: `200`/`201` success, `400 INVALID_REQUEST` bad input,
`404` persistence off, `500 INTERNAL_ERROR` store failure (with the owner
cookies still attached).

## Integration rules for other branches

1. Never accept `ownerId` from a body — resolve it with `withRequestOwner`.
2. Write mastery only through `recordObservation` (transactional with its
   event) or `upsertConceptMastery`; append events instead of mutating state.
3. Treat unknown `LearningEventKind` values as ignorable: the enum grows
   additively and old readers must not fail.
4. Use the compound scope for every read; there is no "all learners" query.
5. Chat/generation: call `renderLearnerContext` and append the text to the
   system prompt only when non-empty.