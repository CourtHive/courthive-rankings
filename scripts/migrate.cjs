/* global console, process, require, __dirname */
/**
 * Idempotent migrations runner.
 *
 * Reads migrations/*.sql in lexical order and applies any that have not
 * already been recorded in the `schema_migrations` tracking table.
 * Designed to be safe to re-run; each migration runs inside a transaction
 * and is recorded only on success.
 *
 * Env:
 *   DATABASE_URL    (postgres://...) — required
 *   MIGRATE_THROUGH (filename)       — optional. Stop after applying this
 *                                      migration; later files are left pending
 *                                      and a subsequent run picks them up from
 *                                      the tracking table.
 *
 * MIGRATE_THROUGH exists so the integration harness can build the schema as it
 * stood BEFORE a given migration and show what that migration is fixing — a
 * fresh full run can never reproduce the state a migration migrates FROM, and
 * a constraint test that only shows a refusal cannot be told apart from one
 * that refuses everything (architectural standard A11). It is equally the
 * staged-deploy lever for splitting a long chain across a maintenance window.
 *
 * Usage:
 *   pnpm migrate
 *   node scripts/migrate.cjs
 *   MIGRATE_THROUGH=0009_add_provider_scoping.sql node scripts/migrate.cjs
 */
const fs = require('fs');
const path = require('path');
const { Client } = require('pg');

require('dotenv').config();

const MIGRATIONS_DIR = path.join(__dirname, '..', 'migrations');
const TRACKING_TABLE = 'schema_migrations';

async function ensureTrackingTable(client) {
  await client.query(`
    CREATE TABLE IF NOT EXISTS ${TRACKING_TABLE} (
      filename text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function getApplied(client) {
  const { rows } = await client.query(`SELECT filename FROM ${TRACKING_TABLE}`);
  return new Set(rows.map((r) => r.filename));
}

function listMigrations() {
  if (!fs.existsSync(MIGRATIONS_DIR)) return [];
  return fs
    .readdirSync(MIGRATIONS_DIR)
    .filter((f) => f.endsWith('.sql'))
    .sort();
}

async function apply(client, filename) {
  const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, filename), 'utf8');
  console.log(`> applying ${filename}`);
  await client.query('BEGIN');
  try {
    await client.query(sql);
    await client.query(`INSERT INTO ${TRACKING_TABLE} (filename) VALUES ($1)`, [filename]);
    await client.query('COMMIT');
    console.log(`  ok ${filename}`);
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(`  FAIL ${filename}: ${err.message}`);
    throw err;
  }
}

async function main() {
  const connectionString = process.env.DATABASE_URL;
  if (!connectionString) {
    console.error('migrate: DATABASE_URL is required');
    process.exit(1);
  }

  const client = new Client({ connectionString });
  await client.connect();
  try {
    await ensureTrackingTable(client);
    const applied = await getApplied(client);
    const migrations = listMigrations();

    const through = process.env.MIGRATE_THROUGH;
    if (through && !migrations.includes(through)) {
      // Fail loudly: a typo'd filename that silently applied the whole chain
      // would make an integration spec pass against the schema it was written
      // to prove is broken.
      console.error(`migrate: MIGRATE_THROUGH=${through} matches no file in migrations/`);
      process.exit(1);
    }

    let count = 0;
    for (const filename of migrations) {
      if (applied.has(filename)) continue;
      await apply(client, filename);
      count++;
      if (through && filename === through) {
        console.log(`migrate: stopping after ${through} (MIGRATE_THROUGH)`);
        break;
      }
    }
    if (count === 0) {
      console.log('migrate: no pending migrations');
    } else {
      console.log(`migrate: applied ${count} migration(s)`);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
