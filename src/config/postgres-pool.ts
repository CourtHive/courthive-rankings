// Single pg Pool shared by every repository. Pool lifecycle is owned by
// the NestJS DI container — created on module init, drained on shutdown.

import { Pool, types } from 'pg';

import { attachPoolErrorHandler } from './pool-error-handler';
import { loadEnv } from './env';

export const POSTGRES_POOL = 'POSTGRES_POOL';

/** `date` in the Postgres type catalogue. `timestamptz` is 1184 and is NOT touched. */
const PG_OID_DATE = 1082;

/**
 * A `date` column is a CALENDAR DATE. Hand it back as the `YYYY-MM-DD` string
 * Postgres actually sent, and never as a JS `Date`.
 *
 * node-postgres's default parser builds a Date at the PROCESS'S LOCAL midnight.
 * Reading UTC components off that — `toISOString().slice(0, 10)`, the tempting
 * one-liner — then moves the day for any process east of UTC. Measured against
 * a real Postgres 18.6 on `'2005-03-14'::date`:
 *
 *   TZ                  default parser + toISOString()   this parser
 *   UTC                 2005-03-14                       "2005-03-14"
 *   America/New_York    2005-03-14                       "2005-03-14"
 *   Europe/Berlin       2005-03-13   <- wrong            "2005-03-14"
 *   Pacific/Auckland    2005-03-13   <- wrong            "2005-03-14"
 *
 * Only zones EAST of UTC break, which is why this survived every green board:
 * the developer machines run UTC-4 and the CI runner runs UTC, and both of
 * those round-trip to the correct day. courthive-ams found it the hard way, on
 * a FERPA-protected date of birth (ams #153).
 *
 * Fixing it HERE rather than at each call site makes the defect unrepresentable
 * instead of merely guarded against: there is no Date to read UTC components
 * off. A `date` column is not an instant and has no timezone, so a string is
 * also the honest representation — and it is what `Temporal.PlainDate.from()`
 * takes, whenever this ecosystem gets Temporal.
 *
 * Registered at MODULE LOAD, not inside `createPostgresPool`, because
 * `setTypeParser` is global to the `pg` module rather than per-Pool: any pool
 * built before it runs would decode differently from one built after. Importing
 * this module is enough, which is what the integration harness relies on.
 */
types.setTypeParser(PG_OID_DATE, (value: string) => value);

export function createPostgresPool(): Pool {
  const env = loadEnv();
  if (!env.databaseUrl) {
    // Bootstrapping in test mode without a real DB. Returning an
    // unconfigured pool would let buggy code reach Postgres in tests.
    // Throw early so the test author sees the wiring mistake.
    throw new Error('createPostgresPool: DATABASE_URL is empty');
  }
  // attachPoolErrorHandler, not a bare `new Pool(...)`: an idle client that fails
  // (restart, failover, pg_terminate_backend) emits 'error' on the pool, and with
  // no listener Node throws and the service exits. See its header.
  return attachPoolErrorHandler(
    new Pool({
      connectionString: env.databaseUrl,
      max: 10,
      idleTimeoutMillis: 30_000,
    }),
    'core-db',
  );
}
