// Every `date` column reads back as the calendar day it was written as — in
// EVERY timezone.
//
// WHY THIS FILE EXISTS, AND WHY IT IS NOT A UNIT TEST. node-postgres's default
// parser turns a `date` column into a JS Date at the PROCESS'S LOCAL midnight.
// Reading UTC components off that (`toISOString().slice(0, 10)`) then moves the
// day for any process EAST of UTC. It is a property of the DRIVER and the
// PROCESS TIMEZONE together; no mock has an opinion about either.
//
// THE GAP THIS CLOSES IS A GAP IN THE TESTS, NOT ONLY IN THE CODE. Measured
// 2026-09-07: with the `date` type parser deliberately removed and the whole
// integration suite run under `TZ=Pacific/Auckland`, all 83 tests still PASSED.
// The suite had no assertion that read a `date` column's value, so a timezone
// CI leg added on its own would have been a vacuous gate — green whether or not
// the defect was present. That is the shape this ecosystem calls "clean is not
// evidence until the check can report dirty".
//
// So: assert the VALUE of every `date`-typed column in the schema, through the
// repository that reads it. There are four, from three migrations —
// `tournament_records.end_date` (0002), `point_awards.start_date` / `end_date`
// (0003), `persons_observed.birth_date` (0006) — plus
// `ranking_snapshots.as_of_date` and `prior_as_of_date`, which already had
// cover through `rowToSnapshot`.
//
// RUN THIS UNDER A ZONE EAST OF UTC or it proves nothing: at UTC and at the
// developer machines' UTC-4, a local-midnight Date round-trips to the CORRECT
// day. `.github/workflows/ci.yml` runs the suite a second time under
// `TZ=Pacific/Auckland` for exactly this reason.

import { Pool } from 'pg';

import { createScratchDatabase, Scratch, seedIngestionRun, seedList } from './harness';
import { TournamentRecordRepository } from '../../storage/TournamentRecordRepository';
import { RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { ObservedPersonRepository } from '../../storage/ObservedPersonRepository';
import { PointAwardRepository } from '../../storage/PointAwardRepository';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * A date whose day differs between UTC and the local zone for the widest band
 * of offsets: local midnight on the 14th is the 13th in UTC for anything east
 * of UTC, and the 14th for anything west. Any wrong reading lands on the 13th.
 */
const DAY = '2005-03-14';
const OTHER_DAY = '2005-03-15';

describe('every `date` column reads back as the day it was written', () => {
  let scratch: Scratch;
  let pool: Pool;

  beforeAll(async () => {
    scratch = await createScratchDatabase('calendar');
    pool = scratch.pool;
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('reports the timezone it is running under', () => {
    // Not an assertion about the value — a record in the output, so a green run
    // can be told apart from a green run that proved nothing. A reader seeing
    // `UTC` here knows this file did not exercise the defect.
    console.log(`calendarDate spec running under TZ=${process.env.TZ ?? Intl.DateTimeFormat().resolvedOptions().timeZone}`);
    expect(true).toBe(true);
  });

  it('tournament_records.end_date', async () => {
    const repo = new TournamentRecordRepository(pool);
    const ingestionRunId = await seedIngestionRun(pool, { tournamentId: 'T-CAL' });
    // Written through the repository, not raw SQL: the write path is where the
    // date is bound, so a round trip exercises both directions.
    const written = await repo.insertSnapshot(pool, {
      ingestionRunId,
      tournamentId: 'T-CAL',
      endDate: DAY,
      record: { tournamentId: 'T-CAL' },
    } as any);
    expect(written.endDate).toBe(DAY);

    const found = await repo.latestForTournament('T-CAL');
    expect(found?.endDate).toBe(DAY);
  });

  it('point_awards.start_date and end_date', async () => {
    const ingestionRunId = await seedIngestionRun(pool, { tournamentId: 'T-CAL-AWARD' });
    const repo = new PointAwardRepository(pool);
    await repo.bulkInsert(pool, [
      {
        ingestionRunId,
        tournamentId: 'T-CAL-AWARD',
        drawId: 'D-CAL',
        eventType: 'SINGLES',
        rangeAccessor: 'main',
        personId: 'person-calendar',
        points: 100,
        policyName: 'HARNESS',
        policyVersion: '1.0.0',
        startDate: DAY,
        endDate: OTHER_DAY,
      } as any,
    ]);

    const awards = await repo.findByPersonId('person-calendar');
    expect(awards).toHaveLength(1);
    expect(awards[0].startDate).toBe(DAY);
    expect(awards[0].endDate).toBe(OTHER_DAY);
  });

  it('persons_observed.birth_date', async () => {
    // The exact column courthive-ams found this on (#153), and the reason it is
    // not a cosmetic defect: a date of birth decides age eligibility, so a day
    // early can move a player into the wrong category.
    const repo = new ObservedPersonRepository(pool);
    const personId = '00000000-0000-0000-0000-0000000000ca';
    await pool.query(
      `INSERT INTO persons_observed (person_id, birth_date, sex, last_source_tournament_id)
       VALUES ($1, $2, 'MALE', 'T-CAL')
       ON CONFLICT (person_id) DO UPDATE SET birth_date = EXCLUDED.birth_date`,
      [personId, DAY],
    );
    // Both readers, because they are different code paths: `birthDatesFor`
    // has its own inline conversion, `findById` goes through the row mapper.
    const birthDates = await repo.birthDatesFor([personId]);
    expect(birthDates.get(personId)).toBe(DAY);
    const row = await repo.findById(personId);
    expect(row?.birthDate).toBe(DAY);
  });

  it('ranking_snapshots.as_of_date and prior_as_of_date', async () => {
    const snapshots = new RankingSnapshotRepository(pool);
    const listId = await seedList(pool, { bodyId: 'CAL', policyName: 'HARNESS' });
    const header = {
      listId,
      policyName: 'HARNESS',
      policyVersion: '1.0.0',
      bodyId: 'CAL',
      ageCategoryCode: 'U18',
      gender: 'MALE',
      entryCount: 0,
      rollingPeriodDays: 365,
    };
    const first = await snapshots.insert(pool, { ...header, asOfDate: DAY });
    expect(first.asOfDate).toBe(DAY);

    const second = await snapshots.insert(pool, {
      ...header,
      asOfDate: OTHER_DAY,
      priorSnapshotId: first.snapshotId,
      priorAsOfDate: DAY,
      priorPolicyVersion: '1.0.0',
    });
    expect(second.asOfDate).toBe(OTHER_DAY);
    expect(second.priorAsOfDate).toBe(DAY);
    // The interval is computed by the DATABASE from the two dates, so it is the
    // independent check that neither was shifted on the way in.
    expect(second.movementIntervalDays).toBe(1);
  });

  it('a `date` column arrives as a string, never as a Date', async () => {
    // The invariant the type parser establishes, asserted directly rather than
    // only through its consequences. If this fails, every mapper above is one
    // refactor away from reintroducing the bug — a Date is the raw material the
    // defect is made of.
    const { rows } = await pool.query(`SELECT '2005-03-14'::date AS d, now() AS t`);
    expect(typeof rows[0].d).toBe('string');
    expect(rows[0].d).toBe(DAY);
    // CONTROL: timestamptz is an INSTANT and must still arrive as a Date. A
    // parser change that flattened both would pass every assertion above and be
    // a different bug.
    expect(rows[0].t).toBeInstanceOf(Date);
  });
});
