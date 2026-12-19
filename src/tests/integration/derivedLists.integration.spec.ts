// Derived lists and list retirement, against a REAL Postgres — migration 0016
// (R3 of the design notes, gaps G8 and G9).
//
// A derived list (ČTS U16 = the U18 list filtered by age) used to be computed
// by the aggregator and discarded. It is now its own `ranking_lists` row,
// published in the same transaction as the edition it was filtered from.
//
// What is asserted here is a property of the database or of the transaction —
// that a refused collision leaves NOTHING behind (the source edition included),
// that the lineage trigger refuses a re-point, that an FK names the exact
// source revision. A mocked repository would pass with every one of them
// broken (architectural standard A11).

import { Pool } from 'pg';

import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { RankingListRepository } from '../../storage/RankingListRepository';
import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { SnapshotsService } from '../../modules/snapshots/snapshots.service';
import { createScratchDatabase, Scratch } from './harness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const U18 = [
  { rank: 1, personId: 'p-old', totalPoints: 300, countingResults: [], meetsMinimum: true },
  { rank: 2, personId: 'p-young', totalPoints: 200, countingResults: [], meetsMinimum: true },
];
// What the aggregator hands back for the U16 extract: the U18 entries a filter
// let through, re-ranked from 1.
const U16 = [{ rank: 1, personId: 'p-young', totalPoints: 200, countingResults: [], meetsMinimum: true }];

/**
 * The real service over real repositories, stubbing only policy resolution and
 * the factory aggregator — the two collaborators outside the database.
 */
function serviceOver(pool: Pool) {
  const state: { entries: any[]; derived: any[] } = { entries: U18, derived: [] };
  const policies: any = {
    resolvePolicy: vi.fn().mockResolvedValue({
      policyName: 'FED2',
      policyVersion: '2026',
      policyDefinitions: { rankingPoints: {} },
    }),
  };
  const aggregate: any = {
    aggregate: vi.fn(async () => ({ entries: state.entries, derived: state.derived, rollingPeriodDays: 365 })),
  };
  const service = new SnapshotsService(
    pool,
    policies,
    aggregate,
    new RankingSnapshotRepository(pool),
    new RankingEntryRepository(pool),
    new PointAwardRepository(pool),
    new RankingListRepository(pool),
    new CurrentRankingRepository(pool),
  );
  return { service, state };
}

const U18_LIST = { bodyId: 'FED2', ageCategoryCode: 'U18', gender: 'MALE' };

async function counts(pool: Pool): Promise<{ lists: number; snapshots: number; entries: number }> {
  const { rows } = await pool.query(
    `SELECT (SELECT count(*)::int FROM ranking_lists) AS lists,
            (SELECT count(*)::int FROM ranking_snapshots) AS snapshots,
            (SELECT count(*)::int FROM ranking_entries) AS entries`,
  );
  return rows[0];
}

describe('derived lists — published beside their source', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('derived_lists');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    await scratch.pool.query(`TRUNCATE ranking_lists CASCADE`);
  });

  it('publishes the derived edition as its own list, linked to the exact source edition', async () => {
    const { service, state } = serviceOver(scratch.pool);
    state.derived = [{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: U16 }];

    const source = await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });

    expect(source.derived).toHaveLength(1);
    const derived = source.derived![0];
    expect(derived.listId).not.toBe(source.listId);
    expect(derived).toMatchObject({
      ageCategoryCode: 'U16',
      bodyId: 'FED2',
      gender: 'MALE',
      asOfDate: '2026-09-01',
      entryCount: 1,
      derivedFromSnapshotId: source.snapshotId,
    });

    const { rows } = await scratch.pool.query(
      `SELECT list_id, age_category_code, derived_from_list_id FROM ranking_lists ORDER BY age_category_code`,
    );
    expect(rows).toEqual([
      { list_id: derived.listId, age_category_code: 'U16', derived_from_list_id: source.listId },
      { list_id: source.listId, age_category_code: 'U18', derived_from_list_id: null },
    ]);

    const body = await scratch.pool.query(
      `SELECT person_id, rank FROM ranking_entries WHERE snapshot_id = $1 ORDER BY rank`,
      [derived.snapshotId],
    );
    expect(body.rows).toEqual([{ person_id: 'p-young', rank: 1 }]);
  });

  it('gives a derived list the same revision, movement and projection semantics as its source', async () => {
    const { service, state } = serviceOver(scratch.pool);
    state.derived = [{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: U16 }];

    const week1 = await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });
    const week2 = await service.generate({ ...U18_LIST, asOfDate: '2026-09-08' });
    const rerun = await service.generate({ ...U18_LIST, asOfDate: '2026-09-08' });

    const [d1, d2, d2b] = [week1, week2, rerun].map((s) => s.derived![0]);
    expect(d2.listId).toBe(d1.listId);
    // Movement against the derived list's OWN previous edition.
    expect(d2.priorSnapshotId).toBe(d1.snapshotId);
    // A regeneration supersedes both editions, and the new derived revision
    // points at the new source revision, not the superseded one.
    expect(d2b.revision).toBe(2);
    expect(d2b.derivedFromSnapshotId).toBe(rerun.snapshotId);
    const live = await scratch.pool.query(
      `SELECT count(*)::int AS n FROM ranking_snapshots WHERE as_of_date = '2026-09-08' AND superseded_at IS NULL`,
    );
    expect(live.rows[0].n).toBe(2);

    const standing = await scratch.pool.query(
      `SELECT rank, snapshot_id FROM current_rankings WHERE list_id = $1 AND person_id = 'p-young'`,
      [d1.listId],
    );
    expect(standing.rows).toEqual([{ rank: 1, snapshot_id: d2b.snapshotId }]);
  });

  it('publishes an empty derived edition beside an empty source', async () => {
    const { service, state } = serviceOver(scratch.pool);
    state.entries = [];
    state.derived = [{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: [] }];

    const source = await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });

    expect(source.derived![0]).toMatchObject({ entryCount: 0, derivedFromSnapshotId: source.snapshotId });
  });

  it('refuses a NATIVE generation of a derived list, and writes nothing', async () => {
    const { service, state } = serviceOver(scratch.pool);
    state.derived = [{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: U16 }];
    await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });
    const before = await counts(scratch.pool);

    state.derived = [];
    await expect(
      service.generate({ bodyId: 'FED2', ageCategoryCode: 'U16', gender: 'MALE', asOfDate: '2026-09-08' }),
    ).rejects.toThrow(/derived from list .*generate its source instead/);

    expect(await counts(scratch.pool)).toEqual(before);
  });

  it('refuses to derive onto a list computed from awards — and rolls the SOURCE edition back with it', async () => {
    const { service, state } = serviceOver(scratch.pool);
    await service.generate({ bodyId: 'FED2', ageCategoryCode: 'U16', gender: 'MALE', asOfDate: '2026-09-01' });
    const before = await counts(scratch.pool);

    state.derived = [{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: U16 }];
    await expect(service.generate({ ...U18_LIST, asOfDate: '2026-09-01' })).rejects.toThrow(
      /computed from awards, and the policy also derives it \(U16-from-U18\)/,
    );

    // Nothing half-published: no U18 list, no U18 edition, no entries.
    expect(await counts(scratch.pool)).toEqual(before);
  });

  it('refuses to re-point a list to another source; its metadata stays editable', async () => {
    const { service, state } = serviceOver(scratch.pool);
    state.derived = [{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: U16 }];
    const source = await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });
    const derivedListId = source.derived![0].listId;

    await expect(
      scratch.pool.query(`UPDATE ranking_lists SET derived_from_list_id = NULL WHERE list_id = $1`, [derivedListId]),
    ).rejects.toThrow(/lineage is immutable/);

    // Control: the trigger is not refusing every update to the row.
    await scratch.pool.query(`UPDATE ranking_lists SET display_name = 'ČTS ml. dorost' WHERE list_id = $1`, [
      derivedListId,
    ]);
  });

  it('refuses a list derived from itself', async () => {
    // The row's own FK is satisfied by the row itself, so only the CHECK stands
    // between a self-loop and the table.
    const { rows } = await scratch.pool.query(
      `INSERT INTO ranking_lists (policy_name, body_id, age_category_code) VALUES ('FED2', 'FED2', 'U18') RETURNING list_id`,
    );
    // Control: derived from ANOTHER list is accepted.
    await scratch.pool.query(
      `INSERT INTO ranking_lists (policy_name, body_id, age_category_code, derived_from_list_id)
       VALUES ('FED2', 'FED2', 'U16', $1)`,
      [rows[0].list_id],
    );

    await expect(
      scratch.pool.query(
        `WITH id AS (SELECT gen_random_uuid() AS u)
         INSERT INTO ranking_lists (list_id, policy_name, body_id, age_category_code, derived_from_list_id)
         SELECT u, 'FED2', 'FED2', 'U14', u FROM id`,
      ),
    ).rejects.toThrow(/ranking_lists_not_derived_from_self/);
  });
});

describe('ending a list — POST /rankings/lists/:listId/end', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('end_list');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    await scratch.pool.query(`TRUNCATE ranking_lists CASCADE`);
  });

  it('ends a source list and every list derived from it, at the same moment, touching no snapshot', async () => {
    const { service, state } = serviceOver(scratch.pool);
    state.derived = [{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: U16 }];
    const source = await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });
    const before = await counts(scratch.pool);

    const ended = await service.endList(source.listId, '2026-12-31T23:00:00Z');

    expect(ended.list.endedAt).not.toBeNull();
    expect(ended.derived.map((d) => d.listId)).toEqual([source.derived![0].listId]);
    const { rows } = await scratch.pool.query(`SELECT DISTINCT ended_at::text AS e FROM ranking_lists`);
    expect(rows).toHaveLength(1);
    expect(new Date(rows[0].e).toISOString()).toBe('2026-12-31T23:00:00.000Z');
    expect(await counts(scratch.pool)).toEqual(before);
  });

  it('keeps the FIRST ending when asked again', async () => {
    const { service } = serviceOver(scratch.pool);
    const source = await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });

    const first = await service.endList(source.listId, '2026-10-01T00:00:00Z');
    const second = await service.endList(source.listId, '2026-11-01T00:00:00Z');

    expect(second.list.endedAt).toEqual(first.list.endedAt);
  });

  it('refuses to end a derived list on its own — the next source generation would reopen it', async () => {
    const { service, state } = serviceOver(scratch.pool);
    state.derived = [{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: U16 }];
    const source = await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });

    await expect(service.endList(source.derived![0].listId)).rejects.toThrow(/end the source list/);
    const { rows } = await scratch.pool.query(
      `SELECT count(*)::int AS n FROM ranking_lists WHERE ended_at IS NOT NULL`,
    );
    expect(rows[0].n).toBe(0);
  });

  it('404s an unknown list and 400s a timestamp that is not one', async () => {
    const { service } = serviceOver(scratch.pool);
    const source = await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });

    await expect(service.endList('00000000-0000-4000-8000-000000000000')).rejects.toThrow(/not found/);
    await expect(service.endList(source.listId, 'next tuesday')).rejects.toThrow(/not a timestamp/);
  });

  it('a later source generation reopens the source AND its derived lists', async () => {
    const { service, state } = serviceOver(scratch.pool);
    state.derived = [{ name: 'U16-from-U18', ageCategoryCode: 'U16', entries: U16 }];
    const source = await service.generate({ ...U18_LIST, asOfDate: '2026-09-01' });
    await service.endList(source.listId);

    await service.generate({ ...U18_LIST, asOfDate: '2026-09-08' });

    const { rows } = await scratch.pool.query(
      `SELECT count(*)::int AS n FROM ranking_lists WHERE ended_at IS NOT NULL`,
    );
    expect(rows[0].n).toBe(0);
  });
});
