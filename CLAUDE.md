# CLAUDE.md

Guidance for Claude Code (claude.ai/code) working in this repository.

## Branching — cut from `dev`, not `main`

`dev` is the integration branch. **Branch from `origin/dev` and open PRs against `dev`.** `main` advances only at
checkpoints, by merging `dev` into it with a **merge commit, never a squash**, so release-please's changelog keeps
every conventional commit. A checkpoint refreshes release-please's PR on `main`; merging that release PR is the
separate, deliberate act that releases. After a release, merge `main` back into `dev` (again a merge commit) so `dev`
carries the version bump. Renovate targets `dev`.

**Run the full gate before merging into `dev`:** lint, check-types, test, test:integration (with
`TEST_DATABASE_URL`) and build. `.husky/pre-push` runs lint and check-types on every push, and the full gate on a push
to `main`.

## What this service is

The **ranking pipeline** for CourtHive. NestJS 11 + Postgres. It ingests CODES tournament
records, computes per-participant point awards through `competition-factory`, persists them,
and produces sliding-window ranking snapshots on demand.

`README.md` carries the full pipeline diagram; read it before changing the flow.

```
ingest -> identity (courthive-persons) -> compute (scaleEngine) -> transactional write
       -> aggregate on demand -> ranking_lists / snapshots / entries -> read API
```

## The two durability boundaries — the point of the design

`point_awards` and `tournament_records` are durable. **Once a tournament's awards are persisted, the
upstream source is free to delete its copy and the pipeline keeps working.** Anything that makes the
pipeline re-depend on an upstream source at aggregate time breaks that guarantee, which is the
property the whole service exists to provide.

## Running it locally

Needs **Postgres** and, for identity resolution, **`courthive-persons`** (optional: `PERSONS_DISABLED=true`). Copy `.env.example` and
fill it:

| variable | what it is |
|---|---|
| `DATABASE_URL` | Postgres connection |
| `PORT`, `NODE_ENV` | service basics |
| `PERSONS_BASE_URL`, `PERSONS_SERVICE_TOKEN` | the identity service this calls to resolve people |
| `PERSONS_ID_PROVIDER_RULES` | how source person IDs are tagged as persons aliases; required while persons is in use (`[]` = the tournament's organisation). Never change it under a deployment that has resolved people |
| `RANKINGS_SERVICE_TOKEN` / `RANKINGS_AUTH_DISABLED` | the secret this service requires on its write routes (fail-closed: boot refuses without one unless disabled is exactly `true`) |
| `AMS_BASE_URL` | courthive-ams, which hosts policies. A tournament is scored by its provider's own ranking-points policy, resolved at `/policies/resolved`; unset, every tournament is scored by the engine default |
| `AMS_SERVICE_TOKEN` | the secret AMS expects in `x-service-token` (its `AMS_SERVICE_TOKEN`). Required with `AMS_BASE_URL`: without it a provider's policy cannot be read and ingest fails |

```bash
pnpm install
pnpm migrate         # node scripts/migrate.cjs — run before first start
pnpm watch           # dev server (nest start --watch)
pnpm start:prod      # node build/main

pnpm build
pnpm check-types
pnpm lint            # eslint src --cache --max-warnings 0
pnpm test            # vitest run
pnpm test:integration # separate config; needs a live database
pnpm ingest-dir      # bin/ingest-dir.mjs — ingest a directory of CODES records
```

`pnpm test` and `pnpm test:integration` are **different suites with different configs**. The
integration suite needs a database; a green unit run says nothing about it.

## Layout

`src/modules/` — `ingest`, `aggregate`, `snapshots`, `bundle`, `policies`, `persons-client`,
`health`. `src/storage/` is the persistence layer, `src/config/` configuration, `src/common/`
shared pieces.

## A note on dates

Postgres `DATE` comes back through node-postgres as a JS `Date` at **local midnight**, so
`toISOString()` reports the *previous* day anywhere east of UTC. Cast to text in the `SELECT` rather
than converting in JS.

## Dependencies

Use **pnpm** only; `npm install` corrupts the pnpm-managed store. CourtHive's own sibling checkouts may be linked
through `overrides:` in `pnpm-workspace.yaml`; CI strips them so the published packages resolve.

## Related repositories

- [`competition-factory`](https://github.com/CourtHive/competition-factory) — computes the point awards
- [`courthive-persons`](https://github.com/CourtHive/courthive-persons) — the identity service this resolves against
- `@courthive/ingest-core` (npm) — a source-agnostic toolkit for producing the CODES records this consumes
