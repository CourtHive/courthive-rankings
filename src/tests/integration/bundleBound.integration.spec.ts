// The public ranking bundle, against a REAL Postgres.
//
// `GET /rankings/bundle` is reachable anonymously from courthive-public through
// CFS's rankings proxy (`rankings-proxy.controller.ts` is `@All('*splat')` +
// `@Public()`). Until this spec's fix, `BundleService.fetchAccumulators` ran
// `WHERE ir.superseded_by IS NULL` over `point_awards` with no date window and
// no LIMIT — architectural standard A7's exact shape, on a surface serving live
// traffic (measured 2026-09-07: https://courthive.net/api/rankings/bundle
// returns 200, 18 tournaments, 1,805 contributing results).
//
// WHY A DATABASE AND NOT A MOCK (architectural standard A11). The unit spec can
// assert that the emitted SQL contains `pa.end_date >= $1`. It cannot answer the
// question that matters — whether Postgres, given a row outside the window,
// leaves it out of the answer. That is a property of the data and the date
// comparison, not of the string. Every assertion below is against rows in a real
// table, and each windowing claim carries a CONTROL: the same rows, read by the
// unbounded query this replaced, showing the row IS there and the window is what
// excludes it. Without the control an empty seed and a working filter look
// identical.
//
// Running these statements at all is also the only evidence that `LIMIT $n` with
// a bound integer parameter is valid where the service puts it — a mock accepts
// any SQL, including SQL the server would reject.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';

import { createScratchDatabase, Scratch, seedIngestionRun } from './harness';
import { BundleService } from '../../modules/bundle/bundle.service';
import { utcDay } from '../../common/calendarDate';

const PROVIDER = 'BOUNDCO';
const POLICY_NAME = 'BOUNDED';
const POLICY_VERSION = '1.0';

/** A day offset from today, as the `YYYY-MM-DD` a `date` column takes. */
function daysAgo(days: number): string {
  return utcDay(new Date(Date.now() - days * 86_400_000));
}

// Inside the default 365-day window, and far enough from either edge that a
// test run straddling midnight cannot flip it.
const INSIDE_WINDOW = daysAgo(30);
// Outside 365 days, inside 1,095 — so the same row proves both that the default
// window excludes it and that a policy declaring a longer period includes it.
const OUTSIDE_WINDOW = daysAgo(800);

describe('BundleService — the public bundle cannot scan an unbounded table (A7)', () => {
  let scratch: Scratch;
  let pool: Pool;
  let service: BundleService;

  beforeAll(async () => {
    scratch = await createScratchDatabase('bundlebound');
    pool = scratch.pool;
    // The window is the one the ingestion run recorded (migration 0020), read
    // by the real query: which window a run resolves to is half of what this
    // spec asserts.
    service = new BundleService(pool);

    const runId = await seedIngestionRun(pool, {
      providerId: PROVIDER,
      providerName: 'Bounded Co',
      tournamentId: 'T-RECENT',
      policyName: POLICY_NAME,
      policyVersion: POLICY_VERSION,
    });
    const oldRunId = await seedIngestionRun(pool, {
      providerId: PROVIDER,
      providerName: 'Bounded Co',
      tournamentId: 'T-ANCIENT',
      policyName: POLICY_NAME,
      policyVersion: POLICY_VERSION,
    });

    await seedTournamentRecord(pool, runId, 'T-RECENT', INSIDE_WINDOW, 'Recent Open');
    await seedTournamentRecord(pool, oldRunId, 'T-ANCIENT', OUTSIDE_WINDOW, 'Ancient Open');

    await seedObservedPerson(pool, 'person-current', 'Current', 'Cara', 'FEMALE');
    await seedObservedPerson(pool, 'person-lapsed', 'Lapsed', 'Liam', 'MALE');

    // Cara has one result in each era; Liam has only the ancient one. So the
    // window has to change a TOTAL and remove a PERSON, which are different
    // failures and would be caught by different assertions.
    await seedAward(pool, {
      runId,
      personId: 'person-current',
      tournamentId: 'T-RECENT',
      points: 100,
      endDate: INSIDE_WINDOW,
    });
    await seedAward(pool, {
      runId: oldRunId,
      personId: 'person-current',
      tournamentId: 'T-ANCIENT',
      points: 900,
      endDate: OUTSIDE_WINDOW,
    });
    await seedAward(pool, {
      runId: oldRunId,
      personId: 'person-lapsed',
      tournamentId: 'T-ANCIENT',
      points: 500,
      endDate: OUTSIDE_WINDOW,
    });
  }, 60000);

  afterEach(async () => {
    // A window recorded by one test must not decide another test's.
    await pool.query('UPDATE ingestion_runs SET rolling_period_days = NULL WHERE provider_id = $1', [PROVIDER]);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('CONTROL — the unbounded query this replaced returns every award ever recorded', async () => {
    // Verbatim the predicate `fetchAccumulators` carried before the fix. If this
    // returns 3, the seed is real and the exclusions below are the window doing
    // its job rather than an empty table.
    const { rows } = await pool.query(
      `SELECT pa.person_id, pa.points
         FROM point_awards pa
         JOIN ingestion_runs ir ON ir.ingestion_run_id = pa.ingestion_run_id
        WHERE ir.superseded_by IS NULL
          AND ir.provider_id = $1`,
      [PROVIDER],
    );
    expect(rows).toHaveLength(3);
  }, 60000);

  it('excludes awards outside the policy rolling window — a total, and a whole person', async () => {
    const bundle = await service.build(PROVIDER);

    // Cara keeps the recent 100 and loses the 900 that fell out of the window.
    const cara = bundle.rankings.women.entries.find((e) => e.personId === 'person-current');
    expect(cara).toBeDefined();
    expect(cara?.totalPoints).toBe(100);
    expect(cara?.contributingResults).toBe(1);
    expect(cara?.tournaments.map((t) => t.tournamentId)).toEqual(['T-RECENT']);

    // Liam has nothing inside the window, so he is not ranked at all — the
    // window removes people, not just points, and a bundle that still listed him
    // would be publishing a standing he does not hold.
    expect(bundle.rankings.men.entries).toHaveLength(0);
  }, 60000);

  it('publishes the window it used, ending at the bundle as-of date', async () => {
    const bundle = await service.build(PROVIDER);

    expect(bundle.window.rollingPeriodDays).toBe(365);
    expect(bundle.window.to).toBe(bundle.asOfDate);
    expect(bundle.window.from).toBe(daysAgo(365));
    // The stated window has to be the one the rows were actually filtered by,
    // or it is decoration: the excluded award sits outside it.
    expect(OUTSIDE_WINDOW < bundle.window.from).toBe(true);
    expect(INSIDE_WINDOW >= bundle.window.from).toBe(true);
  }, 60000);

  it('honours a policy that declares a LONGER rolling period', async () => {
    // Recorded on the provider's runs, as ingest records the window the scoring
    // policy declared. The bundle reads it from the run, never from a registry.
    await pool.query('UPDATE ingestion_runs SET rolling_period_days = 1095 WHERE provider_id = $1', [PROVIDER]);

    const bundle = await service.build(PROVIDER);

    expect(bundle.window.rollingPeriodDays).toBe(1095);
    // Same rows, wider window: both of Cara's results now count, and Liam is
    // ranked. The bound is the POLICY's, not a constant in the bundle.
    const cara = bundle.rankings.women.entries.find((e) => e.personId === 'person-current');
    expect(cara?.totalPoints).toBe(1000);
    expect(cara?.contributingResults).toBe(2);
    expect(bundle.rankings.men.entries.map((e) => e.personId)).toEqual(['person-lapsed']);
  }, 60000);

  it('excludes an award dated after the as-of date', async () => {
    // Upper bound. A result that has not happened yet cannot contribute to
    // today's ranking, and counting it would publish a total the player cannot
    // reconcile against their own results.
    const futureRun = await seedIngestionRun(pool, {
      providerId: PROVIDER,
      providerName: 'Bounded Co',
      tournamentId: 'T-FUTURE',
      policyName: POLICY_NAME,
      policyVersion: POLICY_VERSION,
    });
    const future = daysAgo(-30);
    await seedTournamentRecord(pool, futureRun, 'T-FUTURE', future, 'Future Open');
    await seedAward(pool, {
      runId: futureRun,
      personId: 'person-current',
      tournamentId: 'T-FUTURE',
      points: 7000,
      endDate: future,
    });

    try {
      const bundle = await service.build(PROVIDER);
      const cara = bundle.rankings.women.entries.find((e) => e.personId === 'person-current');
      expect(cara?.totalPoints).toBe(100);
    } finally {
      // Dropping the run cascades to its award and tournament record, leaving
      // the shared fixture as the other tests expect to find it.
      await pool.query(`DELETE FROM ingestion_runs WHERE ingestion_run_id = $1`, [futureRun]);
    }
  }, 60000);
});

async function seedTournamentRecord(
  pool: Pool,
  ingestionRunId: string,
  tournamentId: string,
  endDate: string,
  name: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO tournament_records (ingestion_run_id, tournament_id, end_date, record)
     VALUES ($1, $2, $3, $4)`,
    [ingestionRunId, tournamentId, endDate, JSON.stringify({ tournamentId, tournamentName: name, endDate })],
  );
}

async function seedObservedPerson(
  pool: Pool,
  personId: string,
  family: string,
  given: string,
  sex: string,
): Promise<void> {
  await pool.query(
    `INSERT INTO persons_observed (person_id, sex, standard_family_name, standard_given_name)
     VALUES ($1, $2, $3, $4)`,
    [personId, sex, family, given],
  );
}

async function seedAward(
  pool: Pool,
  args: { runId: string; personId: string; tournamentId: string; points: number; endDate: string },
): Promise<void> {
  await pool.query(
    `INSERT INTO point_awards (
       award_id, ingestion_run_id, person_id, tournament_id, draw_id, event_type,
       points, range_accessor, end_date, policy_name, policy_version
     ) VALUES ($1, $2, $3, $4, 'D-1', 'SINGLES', $5, 'winner', $6, $7, $8)`,
    [
      randomUUID(),
      args.runId,
      args.personId,
      args.tournamentId,
      args.points,
      args.endDate,
      POLICY_NAME,
      POLICY_VERSION,
    ],
  );
}
