// Regression cover for the read path and public surface
// (RANKING_LISTS_SCALE_AND_IDENTITY.md defect B4, task T3).
//
// THE HEADLINE DEFECT IS A ROUND-TRIP COUNT, SO THAT IS WHAT IS ASSERTED.
// `AwardsService.listRankings` fetched a person's entries with a query that
// ALREADY joined `ranking_snapshots` — purely to `ORDER BY as_of_date` — threw
// every column of that join away, and then re-fetched each snapshot header one
// at a time in a loop. The cost is linear in a person's history: four weekly
// lists over three years is ~624 sequential round trips to render one profile
// panel.
//
// A unit test with a mocked repository cannot see this. The mock returns
// whatever it was told to return, in one call, whether the implementation loops
// or not. So the pool is wrapped in a counter and the assertion is on the
// number of statements a real Postgres is asked to run — which is the property
// that was actually wrong.
//
// The remaining specs cover the other three halves of B4: unbounded reads on a
// @Public() route, order stability under paging (an unstable ORDER BY makes
// OFFSET silently skip and repeat rows), and that migration 0011's indexes
// exist so paging is an index scan rather than a full sort per page.

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Pool } from 'pg';

import { RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { createScratchDatabase, refreshCurrentRankings, Scratch, seedSnapshot } from './harness';
import { AwardsService } from '../../modules/awards/awards.service';

/**
 * Counts statements without changing behaviour. `Pool` is passed to the
 * repositories by DI, so a counting wrapper is enough — no interception of pg
 * internals, and every query still runs for real.
 */
function countingPool(pool: Pool): { pool: Pool; count: () => number; reset: () => void } {
  let queries = 0;
  const proxy = new Proxy(pool, {
    get(target, prop, receiver) {
      if (prop === 'query') {
        return (...args: unknown[]) => {
          queries += 1;
          return (target as any).query(...args);
        };
      }
      return Reflect.get(target, prop, receiver);
    },
  });
  return { pool: proxy as Pool, count: () => queries, reset: () => (queries = 0) };
}

const PERSON = 'fed-1000000001';

describe('read path — person ranking history', () => {
  let scratch: Scratch;
  let pool: Pool;
  let counter: ReturnType<typeof countingPool>;
  let service: AwardsService;

  beforeAll(async () => {
    scratch = await createScratchDatabase('readpath');
    pool = scratch.pool;
    counter = countingPool(pool);
    service = new AwardsService(new PointAwardRepository(counter.pool), new RankingEntryRepository(counter.pool));
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  beforeEach(() => counter.reset());

  /** One dated instance of one list, with this person on it at `rank`. */
  async function seedHistoryRow(args: { bodyId: string; asOfDate: string; rank: number; ageCategoryCode?: string }) {
    const snapshotId = await seedSnapshot(pool, {
      bodyId: args.bodyId,
      asOfDate: args.asOfDate,
      ageCategoryCode: args.ageCategoryCode ?? 'U18',
      entryCount: 1,
    });
    await pool.query(
      `INSERT INTO ranking_entries (snapshot_id, rank, person_id, total_points, counting_results, meets_minimum)
       VALUES ($1, $2, $3, $4, $5, true)`,
      [snapshotId, args.rank, PERSON, 10000 - args.rank, 6],
    );
    // What `generate` does in the same transaction (0014). The refresh
    // self-guards on backdating, so seeding dates in order leaves the newest as
    // the current standing without the helper having to know the order.
    await refreshCurrentRankings(pool, snapshotId);
    return snapshotId;
  }

  it('costs a constant number of round trips regardless of history length', async () => {
    // 30 weekly publications across two lists = 60 history rows. The old code
    // ran 1 + 60 = 61 statements; a year of four lists ran 209.
    const weeks = Array.from({ length: 30 }, (_unused, i) => `2026-0${1 + Math.floor(i / 28)}-${String((i % 28) + 1).padStart(2, '0')}`);
    for (const asOfDate of weeks) {
      await seedHistoryRow({ bodyId: 'FED', asOfDate, rank: 47 });
      await seedHistoryRow({ bodyId: 'FED-SOUTH', asOfDate, rank: 3 });
    }

    counter.reset();
    const page = await service.listRankings(PERSON, { limit: 200 });

    expect(page.pagination.total).toBe(60);
    expect(page.data).toHaveLength(60);

    // Two statements: the page, and the count for the envelope. Not 1 + n.
    expect(counter.count()).toBe(2);
  });

  it('attaches the snapshot header to every row, so a caller can name and link the list', async () => {
    const row = (await service.listRankings(PERSON, { limit: 1 })).data[0];

    // The "when"
    expect(row.snapshot.asOfDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    // The "which list"
    expect(row.snapshot.bodyId).toMatch(/^FED/);
    expect(row.snapshot.ageCategoryCode).toBe('U18');
    // The position held
    expect([3, 47]).toContain(row.entry.rank);
    // The link — this id addresses GET /rankings/snapshots/:snapshotId
    expect(row.snapshot.snapshotId).toEqual(row.entry.snapshotId);
    expect(row.snapshot.snapshotId).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('orders newest first and pages without skipping or repeating a row', async () => {
    // Both lists publish on the same date, so `as_of_date` alone is not a total
    // order — this is the normal case for a federation, not a corner one.
    const seen: string[] = [];
    for (let offset = 0; offset < 60; offset += 7) {
      const page = await service.listRankings(PERSON, { limit: 7, offset });
      for (const row of page.data) seen.push(`${row.snapshot.snapshotId}`);
    }

    expect(seen).toHaveLength(60);
    expect(new Set(seen).size).toBe(60);

    const dates = (await service.listRankings(PERSON, { limit: 200 })).data.map((r) => r.snapshot.asOfDate);
    expect([...dates]).toEqual([...dates].sort().reverse());
  });

  it('clamps a caller who asks for more than the maximum page', async () => {
    const page = await service.listRankings(PERSON, { limit: 999999 as any });
    expect(page.pagination.limit).toBe(1000);
  });

  it('listCurrent returns one row per list — the newest — not the whole history', async () => {
    counter.reset();
    const current = await service.listCurrent(PERSON);
    // Captured immediately: the assertions below make further calls of their own.
    const queriesForCurrent = counter.count();

    // Two distinct lists seeded, 30 dates each.
    expect(current).toHaveLength(2);
    expect(current.map((r) => r.snapshot.bodyId).sort()).toEqual(['FED', 'FED-SOUTH']);

    // Newest instance of each, not an arbitrary one.
    const newest = (await service.listRankings(PERSON, { limit: 1 })).data[0].snapshot.asOfDate;
    for (const row of current) expect(row.snapshot.asOfDate).toBe(newest);

    // And it is one statement, not one per list.
    expect(queriesForCurrent).toBe(1);
  });

  it('treats a policy revision as ONE list, not two current rankings', async () => {
    // A federation revising its rules annually does not create a second list —
    // migration 0012 took `policy_version` out of list identity for exactly
    // that reason, and left it as a recorded column on the snapshot.
    //
    // This grouped on the seven identity columns INCLUDING policy_version,
    // which was right before 0012 and wrong after it: the player's pre-revision
    // rank came back alongside the post-revision one, both labelled current, on
    // a route the CFS proxy publishes with @Public().
    const person = 'person-policy-revision';
    const list = { bodyId: 'FED-REVISED', ageCategoryCode: 'U18', gender: 'MALE' as const };

    const before = await seedSnapshot(pool, { ...list, policyVersion: '1.0.0', asOfDate: '2026-08-01', entryCount: 1 });
    const after = await seedSnapshot(pool, { ...list, policyVersion: '2.0.0', asOfDate: '2026-09-01', entryCount: 1 });
    for (const [snapshotId, rank] of [
      [before, 7],
      [after, 3],
    ] as const) {
      await pool.query(
        `INSERT INTO ranking_entries (snapshot_id, rank, person_id, total_points, counting_results, meets_minimum)
         VALUES ($1, $2, $3, 500, 3, true)`,
        [snapshotId, rank, person],
      );
    }
    // Oldest first, so the projection ends up holding the newer one — the same
    // order `generate` produces week by week.
    await refreshCurrentRankings(pool, before);
    await refreshCurrentRankings(pool, after);

    // Both snapshots resolve to one `ranking_lists` row, because the version is
    // not part of the identity the list is keyed on.
    const { rows } = await pool.query(
      `SELECT count(DISTINCT list_id)::int AS lists FROM ranking_snapshots WHERE snapshot_id = ANY($1)`,
      [[before, after]],
    );
    expect(rows[0].lists).toBe(1);

    const current = await service.listCurrent(person);
    expect(current).toHaveLength(1);
    expect(current[0].entry.rank).toBe(3);
    expect(current[0].snapshot.asOfDate).toBe('2026-09-01');
    expect(current[0].snapshot.policyVersion).toBe('2.0.0');
  });

  it('CONTROL: two different lists still give the same person two current rankings', async () => {
    // Without this, the assertion above is satisfied by a query that collapses
    // everything to one row — which would be a worse defect than the one fixed.
    const person = 'person-two-bodies';
    for (const bodyId of ['FED2-NATIONAL', 'FED2-SECTION']) {
      const snapshotId = await seedSnapshot(pool, {
        bodyId,
        ageCategoryCode: 'U16',
        gender: 'FEMALE',
        asOfDate: '2026-09-01',
        entryCount: 1,
      });
      await pool.query(
        `INSERT INTO ranking_entries (snapshot_id, rank, person_id, total_points, counting_results, meets_minimum)
         VALUES ($1, 1, $2, 500, 3, true)`,
        [snapshotId, person],
      );
      await refreshCurrentRankings(pool, snapshotId);
    }

    const current = await service.listCurrent(person);
    expect(current).toHaveLength(2);
    expect(current.map((r) => r.snapshot.bodyId).sort()).toEqual(['FED2-NATIONAL', 'FED2-SECTION']);
  });

  it('groups a category-less list as one list rather than one per row', async () => {
    // A list that is not split by category is still ONE list. Since the query
    // groups on `list_id` this holds because the three snapshots resolve to one
    // `ranking_lists` row — no longer because DISTINCT ON compares NULLs equal,
    // which is what the seven-column form depended on.
    const nullCategoryPerson = 'person-null-category';
    for (const asOfDate of ['2026-08-05', '2026-08-12', '2026-08-19']) {
      const snapshotId = await seedSnapshot(pool, {
        bodyId: 'FED2',
        asOfDate,
        ageCategoryCode: null,
        gender: null,
        entryCount: 1,
      });
      await pool.query(
        `INSERT INTO ranking_entries (snapshot_id, rank, person_id, total_points, counting_results, meets_minimum)
         VALUES ($1, 1, $2, 500, 3, true)`,
        [snapshotId, nullCategoryPerson],
      );
      await refreshCurrentRankings(pool, snapshotId);
    }

    const current = await service.listCurrent(nullCategoryPerson);
    expect(current).toHaveLength(1);
    expect(current[0].snapshot.asOfDate).toBe('2026-08-19');
  });
});

describe('read path — list body and header paging', () => {
  let scratch: Scratch;
  let pool: Pool;
  let entries: RankingEntryRepository;
  let snapshots: RankingSnapshotRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase('readpathlist');
    pool = scratch.pool;
    entries = new RankingEntryRepository(pool);
    snapshots = new RankingSnapshotRepository(pool);
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('serves a list body one page at a time, in rank order', async () => {
    const snapshotId = await seedSnapshot(pool, { bodyId: 'FED-PAGED', entryCount: 250 });
    await entries.bulkInsert(
      pool,
      Array.from({ length: 250 }, (_unused, i) => ({
        snapshotId,
        rank: i + 1,
        personId: `p-${i}`,
        totalPoints: 10000 - i,
        countingResults: 6,
        meetsMinimum: true,
      })),
    );

    const first = await entries.findPageInSnapshot(snapshotId, { limit: 100, offset: 0 });
    const second = await entries.findPageInSnapshot(snapshotId, { limit: 100, offset: 100 });

    expect(first).toHaveLength(100);
    expect(first[0].rank).toBe(1);
    expect(first[first.length - 1].rank).toBe(100);
    expect(second[0].rank).toBe(101);
    expect(new Set([...first, ...second].map((e) => e.personId)).size).toBe(200);
  });

  it('caps a header listing whose filters are all optional', async () => {
    for (let i = 0; i < 12; i += 1) {
      await seedSnapshot(pool, { bodyId: `BODY-${i}`, asOfDate: '2026-07-01' });
    }

    const capped = await snapshots.list({ limit: 5 });
    expect(capped).toHaveLength(5);

    // The count describes the same predicate the page came from.
    const total = await snapshots.countList({ asOfDate: '2026-07-01' });
    const page = await snapshots.list({ asOfDate: '2026-07-01', limit: 5 });
    expect(total).toBeGreaterThanOrEqual(12);
    expect(page).toHaveLength(5);
  });
});

describe('migration 0011 — read path indexes', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('readpathidx');
  }, 60000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('creates the covering indexes and drops the prefixes they supersede', async () => {
    const { rows } = await scratch.pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`);
    const names = rows.map((r: any) => r.indexname);

    expect(names).toContain('ranking_entries_snapshot_rank');
    expect(names).toContain('ranking_entries_person_covering');
    expect(names).toContain('ranking_snapshots_as_of_generated');

    // Strict prefixes of the above — kept only cost writes.
    expect(names).not.toContain('ranking_entries_person');
    expect(names).not.toContain('ranking_snapshots_as_of_date');
  });

  it('reads one list page by index scan rather than sorting the whole body', async () => {
    const snapshotId = await seedSnapshot(scratch.pool, { bodyId: 'FED-PLAN', entryCount: 2000 });
    const repository = new RankingEntryRepository(scratch.pool);
    await repository.bulkInsert(
      scratch.pool,
      Array.from({ length: 2000 }, (_unused, i) => ({
        snapshotId,
        rank: i + 1,
        personId: `pp-${i}`,
        totalPoints: 10000 - i,
        countingResults: 6,
        meetsMinimum: true,
      })),
    );
    await scratch.pool.query('ANALYZE ranking_entries');

    const { rows } = await scratch.pool.query(
      `EXPLAIN (FORMAT JSON)
       SELECT * FROM ranking_entries WHERE snapshot_id = $1 ORDER BY rank ASC, person_id LIMIT 500 OFFSET 1000`,
      [snapshotId],
    );
    const plan = JSON.stringify(rows[0]['QUERY PLAN']);

    // The point of 0011: without (snapshot_id, rank) this plan sorts all 2,000
    // rows to return 500 of them, and does it again on every page.
    expect(plan).toContain('ranking_entries_snapshot_rank');
    expect(plan).not.toContain('"Node Type":"Sort"');
  });
});
