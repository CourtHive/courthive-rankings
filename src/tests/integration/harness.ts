// Integration-test harness — a REAL Postgres, a REAL migration chain.
//
// WHY THIS EXISTS. `courthive-rankings` is one of the repos architectural
// standard A11 names as issuing SQL with no database in CI: nine `.sql` files,
// nine files calling `.query(`, and not one test that ever opened a connection.
// A mocked repository spec compares a query against the string its own author
// just wrote, so it cannot fail for the reason you care about.
//
// The defect that forced this harness is the proof. `bulkInsert` spent one bind
// parameter per cell, and the Postgres wire protocol carries a Bind message's
// parameter count in an int16 — so a rank list over 9,362 entries did not raise
// "too many parameters", it wrapped the count and handed the server a corrupted
// message. That is a property of the PROTOCOL. No mock, no in-memory double and
// no assertion over SQL text can express it. Only a live Postgres disagrees.
//
// These specs are excluded from `pnpm test` (which stays dependency-free and
// fast) and run as `pnpm test:integration`, which CI executes against a
// `postgres` service container.
//
// Each spec gets its OWN scratch database, created and dropped per file, so
// specs cannot see each other's rows and need no ordering. The migration chain
// therefore also runs in full on every CI run, which is the first time it has
// been executed by anything but a developer's hand.
//
// The snapshot-identity work (T2, migration 0010) is the second defect class
// that lands here, and it makes the same argument from a different direction.
// Whether a UNIQUE index declared NULLS NOT DISTINCT collapses two
// category-less snapshots onto one row, whether ON CONFLICT can INFER such an
// index, whether a predicate on the far side of a join narrows anything, and
// whether an FK cascade fires — none of those are properties of the SQL string.
// A mock has no opinion about any of them and will pass either way. That work
// added `runMigrations`'s `through` option below so a spec can also stand up
// the schema a migration is REPLACING and show the defect happening, which a
// fresh chain cannot do.

import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { execFileSync } from 'child_process';
import { randomUUID } from 'crypto';
import * as path from 'path';
import { Pool } from 'pg';

import { requireTestDatabaseUrl } from './testDatabaseUrl';

// Where the scratch databases live. CI pointed this at the service container; a
// developer points it at a throwaway cluster
// (`TEST_DATABASE_URL=postgres://<user>@<host>:<port>/postgres`). It has NO
// default: unset, the harness throws here, at import, before any spec can open a
// connection. A harness that drops databases must never be one forgotten export
// away from a cluster with data in it (see ./testDatabaseUrl.ts).
const ADMIN_URL = requireTestDatabaseUrl();

const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');

function urlFor(database: string): string {
  const url = new URL(ADMIN_URL);
  url.pathname = `/${database}`;
  return url.toString();
}

export interface Scratch {
  pool: Pool;
  databaseName: string;
  /** Apply whatever an initial `through` stopped short of. */
  migrateRemaining: () => void;
  drop: () => Promise<void>;
}

/**
 * Runs the production migration runner against a named database.
 *
 * `through` stops the chain after the named file — the only way to build the
 * schema as it stood BEFORE a migration, which a fresh full run can never
 * reproduce. That matters for more than curiosity: a migration that deletes or
 * backfills rows can only fail on a populated database, and a constraint test
 * that shows a refusal cannot be told apart from one that refuses everything
 * unless a control demonstrates the old schema accepting what the new one
 * rejects (architectural standard A11). The runner records each file in
 * `schema_migrations`, so a later run resumes from where this one stopped.
 */
export function runMigrations(databaseName: string, opts: { through?: string } = {}): void {
  execFileSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'migrate.cjs')], {
    cwd: REPO_ROOT,
    // dotenv does not overwrite an already-set variable, so the repo's .env
    // cannot redirect this at the developer's real database.
    env: {
      ...process.env,
      DATABASE_URL: urlFor(databaseName),
      ...(opts.through ? { MIGRATE_THROUGH: opts.through } : {}),
    },
    stdio: 'pipe',
  });
}

/**
 * Creates a uniquely-named scratch database and applies the migration chain
 * through the SAME runner production uses (`scripts/migrate.cjs`) rather than a
 * reimplementation — otherwise the test proves something about the test's copy of
 * the schema, and drifts from the real one silently.
 */
export async function createScratchDatabase(label: string, opts: { through?: string } = {}): Promise<Scratch> {
  const databaseName = `rankings_it_${label}_${randomUUID().slice(0, 8)}`.toLowerCase();

  const admin = new Pool({ connectionString: urlFor('postgres') });
  try {
    await admin.query(`CREATE DATABASE ${databaseName}`);
  } finally {
    await admin.end();
  }

  runMigrations(databaseName, opts);

  const pool = new Pool({ connectionString: urlFor(databaseName) });

  return {
    pool,
    databaseName,
    migrateRemaining: () => runMigrations(databaseName),
    drop: async () => {
      await pool.end();
      const cleanup = new Pool({ connectionString: urlFor('postgres') });
      try {
        await cleanup.query(`DROP DATABASE IF EXISTS ${databaseName} WITH (FORCE)`);
      } finally {
        await cleanup.end();
      }
    },
  };
}

/**
 * Resolves (or creates) the `ranking_lists` row for an identity and returns its
 * id. Migration 0012 made a snapshot a dated materialisation OF a list, so
 * every snapshot needs one -- `ranking_snapshots.list_id` is NOT NULL, carries
 * an FK, and a trigger refuses a snapshot whose identity columns disagree with
 * the list it names.
 *
 * ON CONFLICT is inferred against `ranking_lists_identity`, which is NULLS NOT
 * DISTINCT, so a category-less identity resolves to the same list twice rather
 * than minting a second one.
 */
export async function seedList(pool: Pool, identity: Record<string, unknown> = {}): Promise<string> {
  const { rows } = await pool.query(
    `INSERT INTO ranking_lists
       (policy_name, body_id, discipline, level_code, age_category_code, gender, display_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (policy_name, body_id, discipline, level_code, age_category_code, gender)
     DO UPDATE SET display_name = COALESCE(EXCLUDED.display_name, ranking_lists.display_name)
     RETURNING list_id`,
    [
      identity.policyName ?? 'HARNESS',
      identity.bodyId ?? `HARNESS-${randomUUID().slice(0, 8)}`,
      identity.discipline ?? null,
      identity.levelCode ?? null,
      identity.ageCategoryCode ?? 'U18',
      identity.gender ?? 'MALE',
      identity.displayName ?? null,
    ],
  );
  return rows[0].list_id;
}

/**
 * Inserts a `ranking_snapshots` header and returns its id. `ranking_entries`
 * carries an FK to it, so the entry specs cannot write a row without one.
 *
 * The list is resolved from the SAME overrides the snapshot is written with, so
 * the two can never disagree -- which is what migration 0012's trigger enforces
 * on every other writer.
 */
export async function seedSnapshot(pool: Pool, overrides: Record<string, unknown> = {}): Promise<string> {
  const snapshotId = randomUUID();
  // Resolved once and reused for both rows: the default bodyId is randomised
  // per call, so evaluating it twice would build a list and a snapshot with two
  // different bodies.
  const identity = {
    policyName: overrides.policyName ?? 'HARNESS',
    bodyId: overrides.bodyId ?? `HARNESS-${randomUUID().slice(0, 8)}`,
    discipline: overrides.discipline ?? null,
    levelCode: overrides.levelCode ?? null,
    ageCategoryCode: overrides.ageCategoryCode ?? 'U18',
    gender: overrides.gender ?? 'MALE',
  };
  const listId = (overrides.listId as string) ?? (await seedList(pool, identity));
  await pool.query(
    `INSERT INTO ranking_snapshots
       (snapshot_id, policy_name, policy_version, as_of_date, body_id, discipline, level_code,
        age_category_code, gender, entry_count, rolling_period_days, list_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
    [
      snapshotId,
      identity.policyName,
      overrides.policyVersion ?? '1.0.0',
      overrides.asOfDate ?? '2026-09-06',
      // Distinctness moved from `policy_name` to `body_id` when migration 0010
      // landed. It used to sit on the policy because the identity key was
      // UNIQUE (policy_name, policy_version, as_of_date, age_category_code,
      // gender) and nothing else in it could separate two seeds — that
      // collapse was defect B2. Now that the body is part of the key, a
      // harness snapshot is distinguished by the thing that actually
      // distinguishes real lists, and the policy can stay stable. Since 0012
      // that distinctness reaches the LIST: two seeds are two lists.
      identity.bodyId,
      identity.discipline,
      identity.levelCode,
      identity.ageCategoryCode,
      identity.gender,
      overrides.entryCount ?? 0,
      overrides.rollingPeriodDays ?? 365,
      listId,
    ],
  );
  return snapshotId;
}

/**
 * Inserts an `ingestion_runs` row and returns its id. `point_awards` carries an
 * FK to it.
 */
export async function seedIngestionRun(
  pool: Pool,
  args: {
    providerId?: string | null;
    providerName?: string | null;
    tournamentId?: string;
    policyName?: string;
    policyVersion?: string;
  } = {},
): Promise<string> {
  const ingestionRunId = randomUUID();
  await pool.query(
    `INSERT INTO ingestion_runs (
       ingestion_run_id, tournament_id, source, policy_name, policy_version, provider_id, provider_name
     ) VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [
      ingestionRunId,
      args.tournamentId ?? 'T-HARNESS',
      'harness',
      args.policyName ?? 'HARNESS',
      args.policyVersion ?? '1.0.0',
      // Provider ownership is what scopes a section's award pool (migration
      // 0009); left NULL unless a spec is exercising that scope.
      args.providerId ?? null,
      args.providerName ?? null,
    ],
  );
  return ingestionRunId;
}

/**
 * Refresh `current_rankings` from one snapshot's body, the way
 * `SnapshotsService.generate` does (migration 0014).
 *
 * Calls the PRODUCTION repository rather than reimplementing the two
 * statements, for the same reason `runMigrations` shells out to
 * `scripts/migrate.cjs`: a test that reimplements the thing it is testing
 * proves something about the reimplementation and drifts from the real one
 * silently.
 *
 * A spec that seeds `ranking_entries` directly must call this afterwards, or
 * the projection stays empty and every "current" read answers with nothing —
 * which is exactly what production would do if `generate` skipped the refresh,
 * so the coupling is real rather than a testing artefact.
 */
export async function refreshCurrentRankings(pool: Pool, snapshotId: string): Promise<void> {
  await new CurrentRankingRepository(pool).applyForSnapshot(pool, snapshotId);
}
