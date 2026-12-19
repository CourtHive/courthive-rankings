# courthive-rankings

Ranking pipeline for the CourtHive ecosystem. Ingests CODES tournament
records — CourtHive's competition data standard, a superset of the ITF's
TODS — computes per-participant point awards via `competition-factory`,
persists them durably in Postgres, and produces sliding-window ranking
snapshots on demand. NestJS 11 + Postgres.

Identity resolution is delegated to the sibling service
[`courthive-persons`](https://github.com/CourtHive/courthive-persons); rankings also runs
without it (`PERSONS_DISABLED=true`).

## Pipeline at a glance

```text
Sources             ─┐
  filesystem batch   │
  CFS publish event  ├─► /tournaments/ingest
  manual upload     ─┘        │
                              ▼
                       identity (HTTP → courthive-persons.resolve)
                              │
                              ▼
                       compute (scaleEngine.getTournamentPointAwards)
                              │
                              ▼
                       transactional write:
                         ingestion_runs + tournament_records + point_awards
                              │
                              ▼
                       aggregate on demand:
                         scaleEngine.generateRankingList + applyDerivedRankings
                              │
                              ▼
                       ranking_lists + ranking_snapshots + ranking_entries
                              │
                              ▼
                       read API (TMX, courthive-public)
```

Two durability boundaries: `point_awards` and `tournament_records`.
Once a tournament's awards are persisted, the upstream source (CFS,
federation export, filesystem) is free to delete its copy and the
pipeline remains operational.

## Layout

```text
migrations/        SQL migrations applied in order by scripts/migrate.cjs
scripts/
  husky/           Hook bodies copied into .husky/ on prepare
  install-husky-hooks.cjs
  migrate.cjs      Idempotent migration runner
src/
  main.ts          NestJS bootstrap
  app.module.ts
  config/          env loader, pg Pool factory
  storage/         Repositories: ingestion_runs, tournament_records,
                   point_awards, ranking_lists, ranking_snapshots,
                   ranking_entries, current_rankings
  modules/
    ingest/        POST /tournaments/ingest — orchestration heart
    identity/      Thin HTTP client over courthive-persons
    compute/       Factory wrapper for getTournamentPointAwards
    policies/      Tournament → ranking policy resolution (v1 stub)
    aggregate/     Factory wrapper for generateRankingList +
                   applyDerivedRankings
    snapshots/     POST /rankings/snapshots, GET endpoints
    awards/        GET /persons/:id/awards, /persons/:id/rankings
    merge-subscriber/  SSE consumer of courthive-persons /persons/events;
                   repairs point_awards + ranking_entries +
                   current_rankings in one transaction on personMerged
    bundle/        GET /rankings/bundle, /providers, /ingested
    health/        GET /health
```

## Scripts

```bash
pnpm install           # pnpm only — npm is blocked
pnpm build             # NestJS CLI compile to build/
pnpm start             # Production server (build/main.js)
pnpm watch             # Dev server with watch
pnpm lint              # ESLint — non-mutating, fails on any warning
pnpm lint:fix          # ESLint with auto-fix (rewrites source)
pnpm check-types       # tsc --noEmit
pnpm test              # Vitest — fast suite, no database required
pnpm test:watch        # Vitest watch mode
pnpm test:integration  # Vitest against a REAL Postgres (see below)
pnpm migrate           # Apply pending SQL migrations
```

### Integration tests

`src/tests/integration/*.integration.spec.ts` talk to a real Postgres. They are
excluded from `pnpm test` so local iteration needs no database, and CI runs them
against a `postgres:15-alpine` service container — 15 because
`NULLS NOT DISTINCT`, which migration 0010 depends on, arrived in exactly that
version.

Each spec creates and drops its own scratch database, migrated by
`scripts/migrate.cjs` — the same runner production uses — so the migration chain
is exercised end to end on every run. Point them at any cluster you do not mind
scratch databases appearing in:

```bash
TEST_DATABASE_URL=postgres://<user>@<host>:<port>/postgres pnpm test:integration
```

`TEST_DATABASE_URL` deliberately has no default: unset, the suite refuses to run
rather than guess a cluster — a harness that drops databases must not be one
forgotten export away from a cluster with data in it.

They exist because a mocked repository spec compares a query against the string
its own author just wrote; see `src/tests/integration/harness.ts`.

## Environment

Copy [`.env.example`](.env.example) to `.env` and fill in the values. All
variables are read through the typed loader in `src/config/env.ts` (and, for
identity, `src/modules/persons-client/persons-client.service.ts`).

| Variable           | Required?                            | Purpose                                                                                                                                        | Example                                                  |
| ------------------ | ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- |
| `DATABASE_URL`     | Yes (except `NODE_ENV=test`)         | Postgres connection string. Boot fails loud if missing outside tests.                                                                          | `postgres://user:pass@localhost:5432/courthive_rankings` |
| `PORT`             | No (default `3110`)                  | HTTP listen port. Boot fails if not a positive number.                                                                                         | `3110`                                                   |
| `NODE_ENV`         | No (default `development`)           | `development` \| `production` \| `test`. In `test`, `DATABASE_URL` is not required (repositories mocked).                                      | `development`                                            |
| `PERSONS_BASE_URL` | No (default `http://localhost:3100`) | Base URL of courthive-persons. Used to resolve `personId`s during ingest AND as the `personMerged` SSE source. `disabled` opts out, like `PERSONS_DISABLED=true`. | `http://localhost:3100`                                  |
| `PERSONS_DISABLED` | No (default off)                     | `true` disables the persons client AND the merge subscriber. **Person merges are then not applied to rankings at all** — logged at WARN on boot and visible as `personMerges.enabled: false` on `GET /health`. | `false`                                                  |
| `PERSONS_ID_PROVIDER_RULES` | Yes, unless `PERSONS_DISABLED=true` | How each source person ID is tagged when it is sent to persons as an alias (`personOtherIds[].provider`). A JSON array of `{ "pattern"?, "provider" }`, first match wins, a rule without a pattern matches everything; `[]` tags every ID with the tournament's organisation. persons matches aliases by that tag, so **never change a deployment's rules once it has resolved people**. Boot refuses to start without it, and on malformed rules. | `[]` |
| `PERSONS_SERVICE_TOKEN` | No (omitted when unset)         | Shared secret sent to persons as `X-Service-Token`, on both the HTTP calls and the SSE stream. Read at call time so it can be rotated without a restart.                                  | —                                                        |
| `RANKINGS_SERVICE_TOKEN` | Yes, unless `RANKINGS_AUTH_DISABLED=true` | Shared secret required as `X-Service-Token` on every write route; GETs stay public. **Boot refuses to start without it** (fail-closed). CFS (`rankings-webhook`) and `bin/ingest-dir.mjs` send it. | — |
| `RANKINGS_AUTH_DISABLED` | No (default off) | `true` (exactly) runs the write routes open — local development only. Logged at WARN on boot, reported as `serviceAuth: "disabled"` on `GET /health`. | `true` |
| `AMS_BASE_URL`     | No (engine default without it)       | AMS instance that hosts policies. A tournament is scored by its provider's own ranking-points policy, resolved at `/policies/resolved`. When unset, every tournament is scored by the engine default. | `http://localhost:3130`                                  |
| `AMS_SERVICE_TOKEN` | With `AMS_BASE_URL`                  | The secret AMS expects in `x-service-token`. Without it a provider's policy cannot be read, and ingest fails rather than score with the engine default. |                                                          |

Local Postgres typically uses TCP + password auth
(`postgres://user:pass@localhost:5432/courthive_rankings`). Production uses
peer auth over a Unix socket — see [Deployment](#deployment).

## Deployment

The service is meant to run beside the server that publishes tournaments, with no
external ingress of its own: the server reaches it on `localhost` and proxies its
public `GET`s. Any process manager works; `ecosystem.config.js` is a PM2 example.
A blue-green layout fits it well — a `releases/` directory per version and a
`shared/.env` symlinked into each — with migrations run before the new process
starts.

### Postgres

Any Postgres 15 or later. On a single host, **peer authentication over a Unix
socket** keeps credentials out of the URL — Postgres trusts the OS user the
service runs as:

```bash
DATABASE_URL=postgres:///courthive_rankings?host=/var/run/postgresql
```

A production `.env` then carries something like:

```bash
NODE_ENV=production
PORT=3110
DATABASE_URL=postgres:///courthive_rankings?host=/var/run/postgresql
AMS_BASE_URL=http://localhost:3130
RANKINGS_SERVICE_TOKEN=<shared secret, the same value the publishing server sends>
PERSONS_ID_PROVIDER_RULES=[]
```

**Order matters when introducing the token:** give it to the publishing server
first (an unguarded rankings ignores the header), and only then to rankings. The
reverse order refuses every publish.

### Migrations

SQL migrations in `migrations/` are applied in lexical order by
`scripts/migrate.cjs`, which tracks applied files in a `schema_migrations`
table and is safe to re-run (each migration runs in its own transaction).
Run locally with `pnpm migrate`. During a deploy, migrations run against
`courthive_rankings` via `node scripts/migrate.cjs` (invoked directly, not
through pnpm) before the new process starts.

`MIGRATE_THROUGH=<filename>` stops the chain after the named file, leaving the
rest pending for a later run. It is what lets an integration spec build the
schema as it stood _before_ a migration — the state a fresh chain can never
reproduce — and equally the lever for splitting a long chain across a
maintenance window.

### Dependencies

- **courthive-persons** — identity resolution during ingest, and the
  `personMerged` stream (`PERSONS_BASE_URL`). The stream is a standing
  subscription to `GET /persons/events`, resumed with
  `?since=<last occurredAt>` so a reconnect fills the gap rather than replaying
  history. On each merge, `point_awards`, `ranking_entries` and
  `current_rankings` are rewritten onto the survivor in ONE transaction — see
  `modules/merge-subscriber/`. Without it, standings stay filed under an id
  courthive-persons has deprecated and no read ever says so.
- **AMS** — hosts policies (`AMS_BASE_URL`, `AMS_SERVICE_TOKEN`). Each tournament is scored by its provider's own
  ranking-points policy, resolved at `/policies/resolved`; a provider that owns none, and every tournament when
  `AMS_BASE_URL` is unset, is scored by the engine default. An AMS that cannot answer fails the ingest.

Liveness and dependency health are exposed at `GET /health` on `PORT`, including
`dependencies.personMerges` — whether the merge subscription is enabled and
connected, when it last saw an event, and how many repairs have failed. That
chain fails silently (an unsubscribed service answers every read normally), so
its state is reported rather than inferred.

## Key endpoints (Phase 2)

**Auth.** Every `GET` is public (CFS proxies them to the internet at `/api/rankings/*`). Every other route requires
the `X-Service-Token` header, enforced by a global guard in `src/auth/` — a new route is guarded unless it opts out
with `@Public()`, and `src/auth/route-surface.spec.ts` fails if a write is opened or a read is closed.

| Method | Path                                                | Purpose                                                          |
| ------ | --------------------------------------------------- | ---------------------------------------------------------------- |
| `POST` | `/tournaments/ingest`                               | Push a CODES tournament record; returns `ingestionRunId`         |
| `POST` | `/tournaments/:tournamentId/reprocess`              | Re-run against the latest stored record (admin)                  |
| `GET`  | `/tournaments/:tournamentId/runs`                   | List ingestion runs, active and superseded                       |
| `POST` | `/rankings/snapshots`                               | Generate snapshot for `(policy, asOfDate, categoryCode, gender)` |
| `GET`  | `/rankings/snapshots`                               | Filterable list                                                  |
| `GET`  | `/rankings/snapshots/:snapshotId`                   | Full snapshot + entries                                          |
| `GET`  | `/rankings/snapshots/:snapshotId/entries/:personId` | Single person row with `tournamentResults[]`                     |
| `POST` | `/rankings/lists/:listId/end`                       | Retire a list and the lists derived from it (`{ endedAt? }`)     |
| `GET`  | `/persons/:personId/awards`                         | All awards for a person                                          |
| `GET`  | `/persons/:personId/rankings`                       | Current ranks across all active snapshots                        |
| `GET`  | `/health`                                           | Liveness + dependency health                                     |

## Design decisions

- **pointPoolModel**: both (per-category and shared-pool both supported;
  passed through from policy → `generateRankingList`).
- **Mint policy**: liberal — enforced server-side in courthive-persons.
- **DTB rules**: deferred; not enforced.
- **Quality-win back-fill**: ~~skipped on initial ingest; the first weekly
  snapshot picks up the bonuses~~ — never built, and superseded by R4
  (2026-10-21). See *Quality wins* below.

## Idempotency

Re-ingesting the same `tournamentId` for the same `(policy_name,
policy_version)` creates a new run and supersedes the prior one
(`superseded_by` field). The aggregator filters by
`superseded_by IS NULL`. Re-processing is safe to repeat.

### Ranking lists, snapshot identity and regeneration

A **ranking list** is what a governing body publishes repeatedly — "Federation
South, Girls 16s, singles". A **snapshot** is one dated materialisation of a
list. `ranking_lists` holds the list, with a surrogate `list_id` and an identity
of `(policy_name, body_id, discipline, level_code, age_category_code, gender)`
under the `ranking_lists_identity` unique index. `ranking_snapshots.list_id`
points at it, and a snapshot is keyed `(list_id, as_of_date)`.

`body_id` is the governing body publishing the list — `FED`, `FED-SOUTH`,
`FED-SOUTH-D1` — and is what keeps a section list from overwriting the
national one: `policy_name` resolves per _organisation_, so it is the same value
for every list a federation publishes.

`discipline` and `level_code` are NULL for a list that is not split on that
axis, as are `age_category_code` and `gender`. The list index is **`NULLS NOT
DISTINCT`** because Postgres otherwise treats two NULLs as different values, and
a category-less list would be minted afresh on every run instead of resolving to
itself.

**`policy_version` is not part of list identity.** Federations revise their
rules annually and a player still regards "the 18s national list" as one list,
so the version is recorded on each snapshot instead. A consequence: regenerating
a dated list under a revised policy _replaces_ that snapshot and records the new
version, rather than standing a second row beside it.

**A display name is not identity either.** `display_name` on `ranking_lists` is
mutable metadata; renaming a list never forks it.

The snapshot also stores its identity columns, denormalised, because every read
path selects them. A trigger refuses any snapshot whose columns disagree with
its list, and a second trigger refuses an in-place identity change on a list —
an identity change is a _new_ list, not an edit that silently re-files a decade
of published history. A composite foreign key cannot enforce either: under
`MATCH SIMPLE` a NULL anywhere in the key switches the constraint off, and
`MATCH FULL` rejects the normal shape of a junior list (body and age set,
discipline and level NULL).

`ended_at` retires a list. It is written **explicitly**, by an admin through
`POST /rankings/lists/:listId/end`, and by nothing else: a federation skipping a
publication week is not the same event as a list being retired, so "no snapshot
for N cadence periods" stays a query over `ranking_snapshots`, never an
automatic write. A snapshot landing on a retired list reopens it and logs a
warning rather than publishing under a list the schema says is closed. Ending a
list keeps the first ending if repeated, and ends every list derived from it.

### Quality wins

The factory computes a quality-win bonus from the rank the opponent held,
which it reads from a `SCALE.RANKING.<eventType>.<rankingScaleName>` timeItem on
the participant inside the record. When the policy declares
`qualityWinProfiles`, ingest stamps those ranks first, from our own lists
(decision D1): for each singles event, the **national** list (`body_id` = the
policy name) for its age division and gender — discipline `SINGLES`, else the
list not split by discipline — in the newest current snapshot dated **on or
before the tournament's `startDate`**. People that edition does not rank get no
stamp, and the profile's `unrankedOpponentBehavior` applies.

A record that **arrives with ranks** for the policy's scale is the input for
that run and is never modified: a federation's official list reaches a run that
way. A division in which any participant carries such a rank is computed exactly
as supplied, and ours fill only the divisions that came with none — whole
divisions, because an official list leaves some players unranked on purpose.

Our ranks go onto an in-memory **copy**; `tournament_records` stores the record
as received. A player entered in two singles divisions needs a different rank
(or none) in each, so that tournament is computed per division. `ingestion_runs.quality_rank_snapshot_ids` (migration 0017) records
which snapshots supplied the ranks.

Back-fill is a **chronological replay**: `pnpm replay <dir> --lists lists.json`
(`bin/replay.mjs`) ingests the records that ended in each publication window and
then generates the lists for that date, so every tournament reads the editions
published before it began. It stops at the first failure and resumes with
`--from <date>`.

Doubles earns no quality wins: a doubles draw is scored through the pair, which
has no single rank.

### Head-to-head

`match_results` (migration 0018) records who beat whom: one row per singles
match decided on court (completed or retired — not walkovers or defaults, and
not doubles, whose results are between pairs), written in the ingest
transaction under canonical person ids and owned by the run, like the awards. A
re-ingest supersedes it with the run.

When a policy's `aggregationRules.tiebreakCriteria` includes `headToHead`, the
aggregator reads the win counts per pair over the same pool as the awards
(window, provider scope, active runs of the policy and version) and passes
`generateRankingList` a comparator. The engine applies it only to a tie of
exactly two. A player merge moves both sides of each result onto the survivor,
and drops the matches the two merged ids played each other.

### Derived lists

A policy's `rankingPoints.derivedRankings` declares lists filtered from another
list rather than computed from awards — ČTS U16 is the U18 list restricted to
players aged 16 or under. Generating the **source** list (U18) publishes each
derived list whose `derivedFrom` names it, as its own `ranking_lists` row
(identity: the source's, with the target `ageCategoryCode`), in the **same
transaction** as the source edition. Migration 0016 records the lineage:
`ranking_lists.derived_from_list_id` (immutable; a trigger refuses a re-point)
and `ranking_snapshots.derived_from_snapshot_id`, the exact source revision an
edition was filtered from. Movement and `current_rankings` work on a derived
list exactly as on its source.

One list has one source of entries. A native generation of a derived list, or a
policy deriving onto a list already computed from awards, is refused with a 409
and the whole generation rolls back. A derived list cannot be ended on its own
(the next source generation would reopen it): end its source, or remove the
spec from the policy.

Regenerating a list **replaces** its body: `generate()` deletes the snapshot's
existing entries and inserts the new ones inside one transaction, so a person
who drops off the list is gone rather than stranded on it while `entry_count`
silently disagrees.

## License

MIT
