// Regression cover for the write-path parameter ceiling on `ranking_entries`
// (RANKING_LISTS_SCALE_AND_IDENTITY.md defect B1).
//
// The old `bulkInsert` emitted one bind parameter per CELL. The Postgres wire
// protocol carries a Bind message's parameter count in an int16, so past 65,535
// the count WRAPS and the server reads a corrupted message — measured against a
// real Postgres, 9,363 entries reports "bind message has 5 parameter formats but
// 0 parameters" and 10,000 reports 4,464 (= 70,000 − 65,536).
//
// Every assertion here is therefore against rows in a real table, never against
// SQL text. A mock cannot express a protocol overflow: it would happily accept
// 70,000 parameters and report green (architectural standard A11).

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { RankingEntryInsert, RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { createScratchDatabase, Scratch, seedSnapshot } from './harness';

// `ranking_entries` has seven columns, so the old form spent 7 parameters per row.
const PARAMETERS_PER_ROW = 7;
const WIRE_PROTOCOL_PARAMETER_LIMIT = 65535;

// The exact boundary, measured 2026-09-06 against Postgres 17.
// 9,362 x 7 = 65,534 — the last row count the old code could write.
const LAST_WORKING_ROW_COUNT = 9362;
// 9,363 x 7 = 65,541 — the first that overflowed.
const FIRST_OVERFLOWING_ROW_COUNT = 9363;
// The scale that actually matters: national lists routinely exceed 10,000 players.
const NATIONAL_SCALE_ROW_COUNT = 10000;

/**
 * Read a whole snapshot body through the PAGED read.
 *
 * These assertions used to call `findAllInSnapshot`, an unbounded `SELECT *`
 * that no production code has called since T3 (#90) added the keyset read, and
 * which was deleted for that reason — a repository whose every other read is
 * bounded should not keep one that is not, on a service whose read surface is
 * anonymously reachable (architectural standard A7).
 *
 * A test wanting a whole body is exactly the caller the paged form is for: it
 * knows the size it wrote. The limit is asserted to cover the count rather than
 * assumed, so a short page fails here instead of silently shrinking what the
 * value assertions below actually check.
 */
async function readWholeBody(repository: RankingEntryRepository, snapshotId: string, expectedCount: number) {
  const rows = await repository.findPageInSnapshot(snapshotId, { limit: expectedCount + 1 });
  expect(rows).toHaveLength(expectedCount);
  return rows;
}

function buildEntries(snapshotId: string, count: number, pointsOffset = 0): RankingEntryInsert[] {
  return Array.from({ length: count }, (_unused, index) => ({
    snapshotId,
    rank: index + 1,
    // Deliberately not a bare integer: person_id is `text` (migration 0008)
    // because federations mint their own id formats, and the quote/comma/
    // backslash exercise the array-literal escaping the unnest form now relies
    // on for every value it sends.
    personId: `person"${index},x\\y`,
    totalPoints: 10000 - index + pointsOffset,
    countingResults: (index % 6) + 1,
    // A third of the list carries no buckets, so NULL and jsonb both travel.
    bucketTotals: index % 3 === 0 ? undefined : { 'main,"quoted': 1200 + index, consolation: 80 },
    meetsMinimum: index % 2 === 0,
  }));
}

describe('RankingEntryRepository.bulkInsert — parameter ceiling', () => {
  let scratch: Scratch;
  let pool: Pool;
  let repository: RankingEntryRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase('entries');
    pool = scratch.pool;
    repository = new RankingEntryRepository(pool);
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  }, 60000);

  // The control. This row count is BELOW the ceiling, so it passed before the
  // fix too — without it, a suite that only shows the large cases succeeding
  // cannot be told apart from one whose harness accepts anything.
  it(`writes ${LAST_WORKING_ROW_COUNT} entries (the last count the old form could bind)`, async () => {
    const snapshotId = await seedSnapshot(pool);
    const inserted = await repository.bulkInsert(pool, buildEntries(snapshotId, LAST_WORKING_ROW_COUNT));

    expect(inserted).toBe(LAST_WORKING_ROW_COUNT);
    expect(LAST_WORKING_ROW_COUNT * PARAMETERS_PER_ROW).toBeLessThanOrEqual(WIRE_PROTOCOL_PARAMETER_LIMIT);
  }, 60000);

  it(`writes ${FIRST_OVERFLOWING_ROW_COUNT} entries — one past where the parameter count wrapped`, async () => {
    const snapshotId = await seedSnapshot(pool);
    const entries = buildEntries(snapshotId, FIRST_OVERFLOWING_ROW_COUNT);

    // The number this regression exists for: the old form would have bound this
    // many parameters, and the protocol cannot carry it.
    expect(FIRST_OVERFLOWING_ROW_COUNT * PARAMETERS_PER_ROW).toBeGreaterThan(WIRE_PROTOCOL_PARAMETER_LIMIT);

    const inserted = await repository.bulkInsert(pool, entries);
    expect(inserted).toBe(FIRST_OVERFLOWING_ROW_COUNT);

    const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ranking_entries WHERE snapshot_id = $1`, [
      snapshotId,
    ]);
    expect(rows[0].n).toBe(FIRST_OVERFLOWING_ROW_COUNT);
  }, 60000);

  it(`writes ${NATIONAL_SCALE_ROW_COUNT} entries and stores the VALUES, not just the count`, async () => {
    const snapshotId = await seedSnapshot(pool);
    const entries = buildEntries(snapshotId, NATIONAL_SCALE_ROW_COUNT);

    const inserted = await repository.bulkInsert(pool, entries);
    expect(inserted).toBe(NATIONAL_SCALE_ROW_COUNT);

    const stored = await readWholeBody(repository, snapshotId, NATIONAL_SCALE_ROW_COUNT);

    // A count is not evidence the payload survived. Sample across the whole
    // list — first, last, and the rows either side of the old ceiling, which is
    // exactly where a chunking bug would land.
    for (const index of [0, 1, 2, LAST_WORKING_ROW_COUNT - 1, FIRST_OVERFLOWING_ROW_COUNT - 1, NATIONAL_SCALE_ROW_COUNT - 1]) {
      const expected = entries[index];
      const actual = stored[index];
      expect(actual.rank).toBe(expected.rank);
      expect(actual.personId).toBe(expected.personId);
      expect(actual.totalPoints).toBe(expected.totalPoints);
      expect(actual.countingResults).toBe(expected.countingResults);
      expect(actual.meetsMinimum).toBe(expected.meetsMinimum);
      expect(actual.bucketTotals).toEqual(expected.bucketTotals ?? null);
    }

    // NULL vs {} is a distinction this column lost once already (#83); the
    // unnest form serialises jsonb by hand, so re-assert it at scale.
    const { rows } = await pool.query(
      `SELECT count(*)::int AS total, count(bucket_totals)::int AS with_buckets
         FROM ranking_entries WHERE snapshot_id = $1`,
      [snapshotId],
    );
    expect(rows[0].total).toBe(NATIONAL_SCALE_ROW_COUNT);
    expect(rows[0].with_buckets).toBe(NATIONAL_SCALE_ROW_COUNT - Math.ceil(NATIONAL_SCALE_ROW_COUNT / 3));
  }, 60000);

  it('binds one parameter per COLUMN, not per cell — the count no longer tracks row count', async () => {
    const snapshotId = await seedSnapshot(pool);
    const bound: number[] = [];

    // Wraps the real pool rather than replacing it: the statement still executes
    // against Postgres, so this cannot pass on SQL that the server would reject.
    const recordingExecutor = {
      query: (sql: string, params: unknown[]) => {
        bound.push(params.length);
        return pool.query(sql, params);
      },
    } as any;

    await repository.bulkInsert(recordingExecutor, buildEntries(snapshotId, NATIONAL_SCALE_ROW_COUNT));

    expect(bound).toEqual([PARAMETERS_PER_ROW]);
    expect(bound[0]).toBeLessThan(WIRE_PROTOCOL_PARAMETER_LIMIT);
  }, 60000);

  it('keeps ON CONFLICT DO UPDATE at a row count the old form could not reach', async () => {
    const snapshotId = await seedSnapshot(pool);
    await repository.bulkInsert(pool, buildEntries(snapshotId, NATIONAL_SCALE_ROW_COUNT));

    // Same (snapshot_id, person_id) keys, different points — the upsert path.
    const revised = buildEntries(snapshotId, NATIONAL_SCALE_ROW_COUNT, 500);
    const inserted = await repository.bulkInsert(pool, revised);
    expect(inserted).toBe(NATIONAL_SCALE_ROW_COUNT);

    const stored = await readWholeBody(repository, snapshotId, NATIONAL_SCALE_ROW_COUNT);
    expect(stored[0].totalPoints).toBe(revised[0].totalPoints);
    expect(stored[NATIONAL_SCALE_ROW_COUNT - 1].totalPoints).toBe(revised[NATIONAL_SCALE_ROW_COUNT - 1].totalPoints);
  }, 60000);
});
