# Local WSL setup (embedded PostgreSQL via PGlite)

This is a single-user local installation on WSL Rocky10. It needs **no PostgreSQL
server**: `DATABASE_URL` points at a directory and the app runs PostgreSQL in
WASM (PGlite) in-process, persisting to that directory.

## Why not a literal SQLite port

The persistence layer has 180 query sites across 29 files plus 78 app/lib files
that depend on a `pg`-shaped provider. It uses 63 `::text[]` casts, 36 `::jsonb`
casts, 34 `ANY()` predicates, 63 `FOR UPDATE` clauses, 17 advisory-lock calls,
`pg_notify`/`LISTEN`, two PL/pgSQL trigger functions and 16 versioned migrations.
SQLite has no equivalent for several of these (advisory locks, row locks,
NOTIFY/LISTEN), so a literal port would be a large rewrite with degraded
concurrency semantics. PGlite accepts the existing SQL, types and migrations
unchanged — only a thin `pg.Pool`-shaped adapter is added.

## Prerequisites

- WSL distro with Node >= 22.19 and pnpm >= 10 (checked: Rocky10 has both).
- Clone/fork at `E:\work\OpenMAIC`; run all commands from WSL via `/mnt/e/work/OpenMAIC`.
- Network access to npm and to the three model endpoints below.

## Install

```bash
cd /mnt/e/work/OpenMAIC
npm install -g pnpm@10.28.0     # once
pnpm install                    # postinstall builds the workspace packages
```

## Configure

```bash
cp openmaic.wsl.yml openmaic.yml
```

Create `.env.local` (gitignored). Keys are read from your local opencode setup;
never commit them:

```dotenv
DATABASE_URL=file:/mnt/e/work/OpenMAIC-git/.data/pglite
OPENMAIC_PGLITE_SOCKET_PORT=5433
OPENMAIC_AGENT_RUNTIME_ENABLED=false

OPENCODE_GO_API_KEY=<key from opencode-go integration>
BAILIAN_API_KEY=<key from alibaba-token-plan-cn integration>
OPEN_DESIGN_API_KEY=<key from open-design provider>
```

The data directory lives in the Windows fork checkout (`E:\work\OpenMAIC-git\.data\pglite`),
not inside the WSL home. It is excluded from git via `.git/info/exclude`.

### Local proxy (chat / image / speech)

- opencode-go's OpenAI-compatible endpoint rejects requests without an
  `x-opencode-session` header.
- Token Plan image (`qwen-image-3.0-pro`, `wan2.7-image*`) and speech
  (`qwen-audio-3.0-tts-plus`) models live on native, non-OpenAI endpoints.
The included loopback proxy adapts all three:

```bash
set -a; source .env.local; set +a
node scripts/openmaic-local-proxy.mjs
# listens on http://127.0.0.1:4141/v1
```

`openmaic.wsl.yml` declares every model from the three providers plus the two
media providers through this proxy. `bailian` chat and `open-design` are direct.

### Browse the database with dbx / DBeaver

PGlite itself has no TCP port. With `OPENMAIC_PGLITE_SOCKET_PORT=5433` the app
exposes a PostgreSQL wire endpoint to the **same in-process instance**. In dbx:

- Connection type: **PostgreSQL** (not RQLite / SQLite)
- Host `127.0.0.1`, Port **5433**, Database `postgres`
- User/password: any non-empty value (the local endpoint does not authenticate)

Do not start a second PGlite process against the same data directory — that
corrupts the file handle. Always browse through this endpoint.

## Run

```bash
pnpm dev
# open http://localhost:3000
```

First start creates the PGlite data directory and applies all schema migrations.
Data persists in `.data/pglite`; back it up together with `data/instance-secret.key`.

## Verified on this machine (2026-12-01)

- `pnpm install` rc=0; `openmaic.yml` passes `validateModelConfiguration()`.
- `pnpm dev` boots; `GET /api/health` and `GET /` both return HTTP 200.
- Persistence provider boots on PGlite: 49 tables created, 53 migration records,
  `SELECT 1` and an explicit `BEGIN`/query/`COMMIT` both succeed.
- opencode-go loopback proxy returns a 200 chat completion from
  `deepseek-v4.1-flash`.

## Limits

- Single-user, loopback-only. Do not expose to a network without `ACCESS_CODE`.
- The workbench agent is off (`slots.agent: null`, `OPENMAIC_AGENT_RUNTIME_ENABLED=false`):
  its change bus uses PostgreSQL `LISTEN/NOTIFY` over a TCP client, which an
  embedded instance does not provide.
- PGlite serializes statements, so a transaction opened by one request can
  overlap another request's statement. Fine for one user; not for concurrency.
- Schema/row semantics are PostgreSQL's, not SQLite's — this is deliberate.
