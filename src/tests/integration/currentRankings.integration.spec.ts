// The per-person current-rankings projection — migration 0014 (T5).
//
// Drives the REAL `SnapshotsService.generate` against a REAL Postgres with the
// REAL repositories, stubbing only policy resolution and the factory
// aggregator. The transaction, the supersession, the body write, the movement
// UPDATE and the projection refresh are all genuine — which is the only way to
// observe that the projection cannot drift from the table it summarises,
// because "cannot drift" is a claim about them sharing one transaction.
//
// WHY NONE OF THIS CAN BE A MOCK (architectural standard A11):
//
//   * The drift test compares the projection against `ranking_entries` with
//     EXCEPT, in the database. A mock would compare two values this file just
//     wrote.
//   * `rank_delta` is GENERATED in both tables. That the copy agrees with the
//     original is arithmetic Postgres performs twice, not a value copied.
//   * The backdating guard is a NOT EXISTS over `superseded_at IS NULL`. Its
//     whole job is to be false in a state a mock has no opinion about.
//   * The EXPLAIN comparison is the deliverable, and a plan is not a thing a
//     double has.

import { Pool } from 'pg';

import { RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { SnapshotsService } from '../../modules/snapshots/snapshots.service';
import { RankingListRepository } from '../../storage/RankingListRepository';
import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { AwardsService } from '../../modules/awards/awards.service';
import { createScratchDatabase, Scratch } from './harness';
import { utcDay } from '../../common/calendarDate';

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

function entry(personId: string, rank: number) {
  return {
    personId,
    rank,
    totalPoints: 1000 - rank,
    meetsMinimum: true,
    countingResults: [{ points: 500 }],
  };
}

function serviceOver(pool: Pool) {
  const state = { entries: [] as any[], policyVersion: '1.0.0' };
  const policies: any = {
    resolvePolicy: vi.fn(async () => ({
      policyName: 'FED',
      policyVersion: state.policyVersion,
      policyDefinitions: { rankingPoints: {} },
    })),
  };
  const aggregate: any = {
    aggregate: vi.fn(async () => ({ entries: state.entries, derived: [], rollingPeriodDays: 365 })),
  };
  const entries = new RankingEntryRepository(pool);
  const service = new SnapshotsService(
    pool,
    policies,
    aggregate,
    new RankingSnapshotRepository(pool),
    entries,
    new PointAwardRepository(pool),
    new RankingListRepository(pool),
    new CurrentRankingRepository(pool),
  );
  return { service, state, entries, current: new CurrentRankingRepository(pool), awards: new AwardsService(new PointAwardRepository(pool), entries) };
}

/**
 * Rows the projection holds that `ranking_entries` cannot reproduce, and rows
 * it is missing — computed IN THE DATABASE, symmetrically, so neither direction
 * of disagreement can hide.
 *
 * "The projection matches ranking_entries" is otherwise the kind of claim that
 * passes because both sides were derived from the same variable in the test.
 *
 * It expresses THE PROJECTION'S definition: for each list, the newest live
 * snapshot, then everyone in it. Not "each person's newest entry on each list",
 * which is the OLD query's definition and differs for exactly the population
 * this table exists to drop — somebody who has fallen off a list still has a
 * newest entry on it. Getting that wrong here reported 118 phantom missing rows
 * and would have made migration 0014 abort on any real database.
 */
const DRIFT_SQL = `
  WITH live AS (
    SELECT DISTINCT ON (s.list_id) s.snapshot_id, s.list_id
      FROM ranking_snapshots s
     WHERE s.superseded_at IS NULL
     ORDER BY s.list_id, s.as_of_date DESC, s.snapshot_id
  ),
  newest AS (
    SELECT e.person_id, l.list_id, l.snapshot_id, e.rank, e.prior_rank
      FROM live l
      JOIN ranking_entries e ON e.snapshot_id = l.snapshot_id
  ),
  projected AS (
    SELECT person_id, list_id, snapshot_id, rank, prior_rank FROM current_rankings
  )
  SELECT
    (SELECT count(*) FROM (SELECT * FROM projected EXCEPT SELECT * FROM newest) a)::int AS extra,
    (SELECT count(*) FROM (SELECT * FROM newest EXCEPT SELECT * FROM projected) b)::int AS missing`;

async function drift(pool: Pool): Promise<{ extra: number; missing: number }> {
  const { rows } = await pool.query(DRIFT_SQL);
  return { extra: rows[0].extra, missing: rows[0].missing };
}

describe('current_rankings — the per-person projection (migration 0014)', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('current');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    await scratch.pool.query(`TRUNCATE ranking_lists CASCADE`);
  });

  it('cannot drift: a regeneration with different membership drops the person who fell off', async () => {
    const run = serviceOver(scratch.pool);
    const args = { asOfDate: '2026-09-01', bodyId: 'FED', cadenceDays: 7 };

    run.state.entries = [entry('p-stays', 1), entry('p-falls-off', 2), entry('p-also-stays', 3)];
    await run.service.generate(args);
    expect(await drift(scratch.pool)).toEqual({ extra: 0, missing: 0 });

    // The re-issue: p-falls-off is gone, p-arrives is new.
    run.state.entries = [entry('p-stays', 1), entry('p-also-stays', 2), entry('p-arrives', 3)];
    const reissued = await run.service.generate(args);

    // The projection agrees with ranking_entries in BOTH directions.
    expect(await drift(scratch.pool)).toEqual({ extra: 0, missing: 0 });

    const held = await scratch.pool.query(`SELECT person_id, rank FROM current_rankings ORDER BY rank`);
    expect(held.rows).toEqual([
      { person_id: 'p-stays', rank: 1 },
      { person_id: 'p-also-stays', rank: 2 },
      { person_id: 'p-arrives', rank: 3 },
    ]);

    // THE ASSERTION THIS TEST EXISTS FOR. Leaving p-falls-off at their last
    // known rank is defect B3's shape on the table a profile page reads: they
    // are not on the list, so they must not be presented as ranked on it.
    expect(await run.awards.listCurrent('p-falls-off')).toEqual([]);

    // And every surviving row now cites the NEW revision, not the retired one.
    const snapshots = await scratch.pool.query(`SELECT DISTINCT snapshot_id FROM current_rankings`);
    expect(snapshots.rows.map((r) => r.snapshot_id)).toEqual([reissued.snapshotId]);
  });

  it('gives a person on two bodies two rows, not one', async () => {
    // The control the drift test needs: a projection that collapsed everything
    // to one row per person would satisfy every "no stale rows" assertion above
    // and be a far worse defect.
    const run = serviceOver(scratch.pool);
    const common = { asOfDate: '2026-09-01', ageCategoryCode: 'U16', gender: 'FEMALE', cadenceDays: 7 };

    run.state.entries = [entry('p-1', 12)];
    await run.service.generate({ ...common, bodyId: 'FED' });
    run.state.entries = [entry('p-1', 2)];
    await run.service.generate({ ...common, bodyId: 'FED-SOUTH' });

    const current = await run.awards.listCurrent('p-1');
    expect(current).toHaveLength(2);
    expect(current.map((r) => r.snapshot.bodyId).sort()).toEqual(['FED', 'FED-SOUTH']);
    expect(current.map((r) => r.entry.rank).sort((a, b) => a - b)).toEqual([2, 12]);
    expect(await drift(scratch.pool)).toEqual({ extra: 0, missing: 0 });
  });

  it('carries movement, so a profile renders "up 4" without reading the history', async () => {
    const run = serviceOver(scratch.pool);
    const args = { bodyId: 'FED', cadenceDays: 7 };

    run.state.entries = [entry('p-up', 7), entry('p-new-next-week', 99)];
    await run.service.generate({ ...args, asOfDate: '2026-09-01' });
    run.state.entries = [entry('p-up', 3), entry('p-brand-new', 8)];
    await run.service.generate({ ...args, asOfDate: '2026-09-08' });

    const held = await run.current.findByPerson('p-up');
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ rank: 3, priorRank: 7, rankDelta: 4, entryCount: 2 });

    // A person new to the list carries the null, not a zero — "arrived" and
    // "did not move" are different facts.
    const arrival = await run.current.findByPerson('p-brand-new');
    expect(arrival[0]).toMatchObject({ rank: 8, priorRank: null, rankDelta: null });
  });

  it('leaves the current standing alone when an OLDER date is regenerated', async () => {
    // A late correction to last month's list must not move anybody's current
    // rank backwards. The guard is in SQL, so it protects every writer.
    const run = serviceOver(scratch.pool);
    const args = { bodyId: 'FED', cadenceDays: 7 };

    run.state.entries = [entry('p-1', 9)];
    await run.service.generate({ ...args, asOfDate: '2026-09-01' });
    run.state.entries = [entry('p-1', 2)];
    const newest = await run.service.generate({ ...args, asOfDate: '2026-09-08' });

    // Re-issue the OLDER date with a wildly different body.
    run.state.entries = [entry('p-1', 400), entry('p-backdated', 1)];
    await run.service.generate({ ...args, asOfDate: '2026-09-01' });

    const held = await run.current.findByPerson('p-1');
    expect(held).toHaveLength(1);
    expect(held[0]).toMatchObject({ rank: 2, snapshotId: newest.snapshotId, asOfDate: '2026-09-08' });

    // And somebody who appears ONLY in the backdated list is not now "current".
    expect(await run.current.findByPerson('p-backdated')).toEqual([]);
  });

  it('CONTROL: the guard is not simply refusing every refresh', async () => {
    // Without this, the backdating test above passes against a repository that
    // never writes anything at all.
    const run = serviceOver(scratch.pool);
    const args = { bodyId: 'FED-FORWARD', cadenceDays: 7 };

    run.state.entries = [entry('p-1', 9)];
    await run.service.generate({ ...args, asOfDate: '2026-09-01' });
    expect((await run.current.findByPerson('p-1'))[0]).toMatchObject({ rank: 9 });

    run.state.entries = [entry('p-1', 4)];
    await run.service.generate({ ...args, asOfDate: '2026-09-08' });
    expect((await run.current.findByPerson('p-1'))[0]).toMatchObject({ rank: 4, asOfDate: '2026-09-08' });
  });

  it('refuses to refresh from a snapshot that does not exist', async () => {
    // The alternative is a silent no-op, which would look exactly like a
    // correctly-skipped backdated generation — and the two need telling apart:
    // one is normal, the other means a caller is holding an id the database
    // never had.
    const run = serviceOver(scratch.pool);
    await expect(
      run.current.applyForSnapshot(scratch.pool, '00000000-0000-0000-0000-000000000000'),
    ).rejects.toThrow(/no such snapshot/);
  });

  it('removes the standings when the list they belong to is deleted', async () => {
    const run = serviceOver(scratch.pool);
    run.state.entries = [entry('p-1', 1)];
    const snapshot = await run.service.generate({ asOfDate: '2026-09-01', bodyId: 'FED' });

    expect(await run.current.findByPerson('p-1')).toHaveLength(1);

    // ranking_snapshots -> ranking_lists is ON DELETE RESTRICT, so removing a
    // list means removing its snapshots first; both cascades reach this table.
    await scratch.pool.query(`DELETE FROM ranking_snapshots WHERE snapshot_id = $1`, [snapshot.snapshotId]);
    expect(await run.current.findByPerson('p-1')).toEqual([]);
  });

  describe('the read it replaces', () => {
    it('turns O(history) into O(lists) — EXPLAIN before and after', async () => {
      // 60 weekly publications across two lists for one person: 120 history
      // rows to answer a question whose answer is 2 rows. That ratio is the
      // whole argument, and it only grows.
      const run = serviceOver(scratch.pool);
      const person = 'p-explain';
      let week = new Date(Date.UTC(2025, 0, 6));
      for (let i = 0; i < 60; i++) {
        const asOfDate = utcDay(week);
        for (const bodyId of ['FED-EXPLAIN', 'FED-EXPLAIN-SOUTH']) {
          run.state.entries = [entry(person, (i % 40) + 1), entry(`filler-${i}`, 41)];
          await run.service.generate({ asOfDate, bodyId, cadenceDays: 7 });
        }
        week = new Date(week.getTime() + 7 * 24 * 3600 * 1000);
      }

      const history = await scratch.pool.query(
        `SELECT count(*)::int AS n FROM ranking_entries WHERE person_id = $1`,
        [person],
      );
      expect(history.rows[0].n).toBe(120);
      expect(await drift(scratch.pool)).toEqual({ extra: 0, missing: 0 });

      await scratch.pool.query('ANALYZE');

      // BEFORE — the DISTINCT ON over the person's whole history, verbatim from
      // RankingEntryRepository as it stood at e7fb13f. Reproduced rather than
      // imported because the point of a control is to run the OLD statement;
      // the current repository can no longer emit it.
      const before = await explain(
        scratch.pool,
        `SELECT DISTINCT ON (rs.list_id) re.*
           FROM ranking_entries re
           JOIN ranking_snapshots rs ON rs.snapshot_id = re.snapshot_id
          WHERE re.person_id = $1
            AND rs.superseded_at IS NULL
          ORDER BY rs.list_id, rs.as_of_date DESC, rs.snapshot_id`,
        [person],
      );

      // AFTER — what findCurrentByPerson issues now.
      const after = await explain(
        scratch.pool,
        `SELECT re.*, rs.as_of_date
           FROM current_rankings cr
           JOIN ranking_entries re ON re.snapshot_id = cr.snapshot_id AND re.person_id = cr.person_id
           JOIN ranking_snapshots rs ON rs.snapshot_id = cr.snapshot_id
          WHERE cr.person_id = $1
          ORDER BY cr.rank, cr.list_id`,
        [person],
      );

      // The deliverable is the plan itself; it goes in the PR body.
      console.log(`\n--- BEFORE (DISTINCT ON over history) ---\n${before.text}\n--- AFTER (projection) ---\n${after.text}\n`);

      // THE CLAIM, stated precisely: the number of `ranking_entries` rows the
      // plan touches stops being a function of history.
      //
      // Asserted per RELATION and on ACTUAL rows, not on the shape of the plan
      // text — a plan string is brittle, and "how many rows of the table that
      // grows did it read" is the claim being made anyway.
      //
      // `ranking_snapshots` is deliberately NOT asserted on. At this fixture
      // size (120 snapshots) the planner hash-joins the whole table rather than
      // doing two primary-key lookups, which is the correct choice for 120 rows
      // and stops being it long before the sizes this design is for. It is also
      // a different scaling question — snapshots grow with lists x dates, not
      // with one person's history — and the one this table addresses is
      // ranking_entries at ~160M rows/year.
      expect(before.rowsFrom('ranking_entries')).toBe(120);
      expect(after.rowsFrom('ranking_entries')).toBe(2);
      expect(after.rowsFrom('current_rankings')).toBe(2);

      // The Sort the old plan needed for DISTINCT ON is gone: it sorted every
      // history row to pick two.
      expect(before.text).toMatch(/Sort/);
      expect(before.text).toMatch(/Seq Scan on ranking_entries/);
      expect(after.text).toMatch(/Index Scan using ranking_entries_pkey/);
    });
  });
});

/**
 * `EXPLAIN (ANALYZE, BUFFERS)` for the PR, plus the actual rows each RELATION's
 * scan produced — the number the before/after comparison is actually about.
 *
 * Rows are multiplied by loop count, so a nested-loop inner side that runs
 * twice returning one row each reports 2, which is what it really read.
 */
async function explain(
  pool: Pool,
  sql: string,
  params: any[],
): Promise<{ text: string; rowsFrom: (relation: string) => number }> {
  const { rows } = await pool.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
  const perRelation = new Map<string, number>();
  const walk = (node: any) => {
    const relation = node['Relation Name'];
    if (relation) {
      const read = (node['Actual Rows'] ?? 0) * (node['Actual Loops'] ?? 1);
      perRelation.set(relation, (perRelation.get(relation) ?? 0) + read);
    }
    for (const child of node['Plans'] ?? []) walk(child);
  };
  walk(rows[0]['QUERY PLAN'][0].Plan);

  const textResult = await pool.query(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`, params);
  return {
    text: textResult.rows.map((r: any) => r['QUERY PLAN']).join('\n'),
    // Throws rather than returning 0 for a relation the plan never touched: a
    // silent 0 would make "it read nothing" indistinguishable from "the name
    // was wrong", and both directions of this assertion depend on the
    // difference.
    rowsFrom: (relation: string) => {
      if (!perRelation.has(relation)) {
        throw new Error(`plan touched no relation named ${relation} (saw: ${[...perRelation.keys()].join(', ')})`);
      }
      return perRelation.get(relation) as number;
    },
  };
}
