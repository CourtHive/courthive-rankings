// A ranking LIST as an entity, against a REAL Postgres — migration 0012.
//
// A list is what a federation publishes repeatedly; a snapshot is one dated
// materialisation of it. Before 0012 only the snapshot existed, so "the same
// list, last week" was a six-column self-join over four nullable columns, and
// the grain of a per-person projection was that same tuple written out again at
// every call site.
//
// Everything asserted here is a property of the DATABASE — an ON CONFLICT
// inference against a NULLS NOT DISTINCT index, a backfill over rows that
// already exist, a trigger, an FK's delete behaviour, and what `=` does to a
// NULL. A mocked repository has no opinion about any of them and would pass
// with every one of them broken (architectural standard A11).

import { Pool } from 'pg';

import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { RankingListRepository } from '../../storage/RankingListRepository';
import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { SnapshotsService } from '../../modules/snapshots/snapshots.service';
import { createScratchDatabase, Scratch } from './harness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

// The last migration before this one. 0011 (T3's covering indexes) may or may
// not be in the chain depending on merge order; stopping at 0010 is the state
// 0012 actually migrates FROM either way, since 0011 adds no column.
const AT_0010 = '0010_snapshot_list_identity.sql';

/**
 * The real service over real repositories, stubbing only the two collaborators
 * that reach outside the database (CFS policy resolution, and the factory
 * aggregator). Generation is what resolves a list, so the list has to be
 * observed through it rather than around it.
 */
function serviceOver(pool: Pool) {
  const state: { entries: any[] } = { entries: [] };
  const policies: any = {
    resolvePolicy: vi.fn().mockResolvedValue({
      policyName: 'FED',
      policyVersion: '1.0.0',
      policyDefinitions: { rankingPoints: {} },
    }),
  };
  const aggregate: any = {
    aggregate: vi.fn(async () => ({ entries: state.entries, derived: [], rollingPeriodDays: 365 })),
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

async function listIdOf(pool: Pool, snapshotId: string): Promise<string> {
  const { rows } = await pool.query(`SELECT list_id FROM ranking_snapshots WHERE snapshot_id = $1`, [snapshotId]);
  return rows[0].list_id;
}

async function countLists(pool: Pool): Promise<number> {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ranking_lists`);
  return rows[0].n;
}

describe('ranking_lists — resolution through generate()', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('list_entity');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    // ranking_lists is the parent of ranking_snapshots; CASCADE reaches the
    // snapshots and their entries.
    await scratch.pool.query(`TRUNCATE ranking_lists CASCADE`);
  });

  it('resolves two governing bodies at the same age/gender/date to two DIFFERENT lists', async () => {
    const { service } = serviceOver(scratch.pool);
    const week = { asOfDate: '2026-09-01', ageCategoryCode: 'U16', gender: 'FEMALE' };

    const national = await service.generate({ ...week, bodyId: 'FED' });
    const southern = await service.generate({ ...week, bodyId: 'FED-SOUTH' });

    expect(national.listId).not.toBe(southern.listId);
    expect(await countLists(scratch.pool)).toBe(2);
    // And the snapshot carries the list it was resolved onto, not some other.
    expect(await listIdOf(scratch.pool, national.snapshotId)).toBe(national.listId);
    expect(await listIdOf(scratch.pool, southern.snapshotId)).toBe(southern.listId);
  });

  it('resolves the same list across weeks — a list is not minted per date', async () => {
    const { service } = serviceOver(scratch.pool);
    const list = { bodyId: 'FED-SOUTH', ageCategoryCode: 'U16', gender: 'FEMALE' };

    const week1 = await service.generate({ ...list, asOfDate: '2026-09-01' });
    const week2 = await service.generate({ ...list, asOfDate: '2026-09-08' });

    expect(week2.listId).toBe(week1.listId);
    expect(week2.snapshotId).not.toBe(week1.snapshotId);
    expect(await countLists(scratch.pool)).toBe(1);
  });

  it('resolves a category-less list to ONE list, not one per run', async () => {
    // Every nullable identity column is NULL here. Under the default NULLS
    // DISTINCT the ON CONFLICT could never fire and each run would mint a list.
    const { service } = serviceOver(scratch.pool);

    const first = await service.generate({ asOfDate: '2026-09-01', bodyId: 'FED' });
    const second = await service.generate({ asOfDate: '2026-09-08', bodyId: 'FED' });

    expect(second.listId).toBe(first.listId);
    expect(await countLists(scratch.pool)).toBe(1);
  });

  it('does NOT fork a list when the display name changes', async () => {
    const { service } = serviceOver(scratch.pool);
    const list = { bodyId: 'FED-SOUTH', ageCategoryCode: 'U16', gender: 'FEMALE' };

    const before = await service.generate({ ...list, asOfDate: '2026-09-01', displayName: 'Southern G16s' });
    const after = await service.generate({
      ...list,
      asOfDate: '2026-09-08',
      displayName: 'Federation South - Girls 16s',
    });

    expect(after.listId).toBe(before.listId);
    expect(await countLists(scratch.pool)).toBe(1);

    const stored = await new RankingListRepository(scratch.pool).find(before.listId);
    expect(stored?.displayName).toBe('Federation South - Girls 16s');
  });

  it('keeps a stored display name when a later generation omits one', async () => {
    const { service } = serviceOver(scratch.pool);
    const list = { bodyId: 'FED', ageCategoryCode: 'U18', gender: 'MALE' };

    const named = await service.generate({ ...list, asOfDate: '2026-09-01', displayName: 'Federation Boys 18s' });
    await service.generate({ ...list, asOfDate: '2026-09-08' });

    const stored = await new RankingListRepository(scratch.pool).find(named.listId);
    // A cron that never passes a label must not erase the one an admin set.
    expect(stored?.displayName).toBe('Federation Boys 18s');
  });

  it('reopens a retired list rather than publishing under a closed one', async () => {
    const { service } = serviceOver(scratch.pool);
    const lists = new RankingListRepository(scratch.pool);
    const list = { bodyId: 'FED', ageCategoryCode: 'U18', gender: 'MALE' };

    const first = await service.generate({ ...list, asOfDate: '2026-09-01' });
    const ended = await lists.end(scratch.pool, first.listId);
    expect(ended?.endedAt).not.toBeNull();

    const after = await service.generate({ ...list, asOfDate: '2026-09-08' });

    expect(after.listId).toBe(first.listId);
    expect((await lists.find(first.listId))?.endedAt).toBeNull();
    expect(await countLists(scratch.pool)).toBe(1);
  });

  it('excludes ended lists from a browse unless asked for them', async () => {
    const { service } = serviceOver(scratch.pool);
    const lists = new RankingListRepository(scratch.pool);

    const live = await service.generate({ asOfDate: '2026-09-01', bodyId: 'FED', ageCategoryCode: 'U18' });
    const retired = await service.generate({ asOfDate: '2026-09-01', bodyId: 'FED', ageCategoryCode: 'U14' });
    await lists.end(scratch.pool, retired.listId);

    const active = await lists.list({ bodyId: 'FED' });
    expect(active.map((l) => l.listId)).toEqual([live.listId]);
    // Control: the filter is not simply returning one row for everything.
    expect((await lists.list({ bodyId: 'FED', includeEnded: true })).length).toBe(2);
  });

  it('keeps the first ending when a list is ended twice', async () => {
    const { service } = serviceOver(scratch.pool);
    const lists = new RankingListRepository(scratch.pool);
    const snapshot = await service.generate({ asOfDate: '2026-09-01', bodyId: 'FED' });

    const first = await lists.end(scratch.pool, snapshot.listId, '2026-08-01T00:00:00Z');
    const second = await lists.end(scratch.pool, snapshot.listId, '2026-09-01T00:00:00Z');

    // The date a list was retired is not re-written by a second admin click.
    expect(second?.endedAt).toEqual(first?.endedAt);
  });

  it('bounds a list browse rather than returning a federation catalogue', async () => {
    const lists = new RankingListRepository(scratch.pool);
    for (let n = 0; n < 5; n++) {
      await lists.resolve(scratch.pool, { policyName: 'FED', bodyId: `FED-${n}` });
    }

    expect(await lists.list({ limit: 2 })).toHaveLength(2);
    expect(await lists.list({ limit: 2, offset: 4 })).toHaveLength(1);
    // A2/A7: an out-of-range limit is clamped, not honoured and not refused.
    expect(await lists.list({ limit: 10_000 })).toHaveLength(5);
  });
});

describe('ranking_lists — the identity the schema now enforces', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('list_identity_rules');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    await scratch.pool.query(`TRUNCATE ranking_lists CASCADE`);
  });

  it('refuses a snapshot whose identity columns disagree with its list', async () => {
    const lists = new RankingListRepository(scratch.pool);
    const snapshots = new RankingSnapshotRepository(scratch.pool);
    const list = await lists.resolve(scratch.pool, {
      policyName: 'FED',
      bodyId: 'FED-SOUTH',
      ageCategoryCode: 'U16',
      gender: 'FEMALE',
    });

    const header = {
      listId: list.listId,
      policyName: 'FED',
      policyVersion: '1.0.0',
      asOfDate: '2026-09-01',
      bodyId: 'FED-SOUTH',
      ageCategoryCode: 'U16',
      gender: 'FEMALE',
      entryCount: 10,
      rollingPeriodDays: 365,
    };

    // The national list's body, filed against the SECTION's list row. A
    // composite FK cannot catch this: four of the six identity columns are
    // nullable and a NULL anywhere in a MATCH SIMPLE key switches the
    // constraint off entirely — measured, and written up in migration 0012.
    await expect(snapshots.insert(scratch.pool, { ...header, bodyId: 'FED' })).rejects.toThrow(/disagrees with list/);
    await expect(snapshots.insert(scratch.pool, { ...header, gender: 'MALE' })).rejects.toThrow(/disagrees with list/);

    // Control: the trigger is not refusing everything.
    await expect(snapshots.insert(scratch.pool, header)).resolves.toBeDefined();
  });

  it('refuses to move an existing snapshot onto a disagreeing identity', async () => {
    const lists = new RankingListRepository(scratch.pool);
    const snapshots = new RankingSnapshotRepository(scratch.pool);
    const list = await lists.resolve(scratch.pool, { policyName: 'FED', bodyId: 'FED' });
    const snapshot = await snapshots.insert(scratch.pool, {
      listId: list.listId,
      policyName: 'FED',
      policyVersion: '1.0.0',
      asOfDate: '2026-09-01',
      bodyId: 'FED',
      entryCount: 1,
      rollingPeriodDays: 365,
    });

    // The trigger covers UPDATE, not only INSERT: an ALTER-by-hand that
    // rewrites a body would otherwise leave the header saying one thing and
    // the list another, with nothing to detect it.
    await expect(
      scratch.pool.query(`UPDATE ranking_snapshots SET body_id = 'FED-SOUTH' WHERE snapshot_id = $1`, [
        snapshot.snapshotId,
      ]),
    ).rejects.toThrow(/disagrees with list/);

    // Control: a NON-identity column still updates.
    await expect(
      scratch.pool.query(`UPDATE ranking_snapshots SET entry_count = 2 WHERE snapshot_id = $1`, [snapshot.snapshotId]),
    ).resolves.toBeDefined();
  });

  it('refuses an in-place identity change on a list, and allows a rename', async () => {
    const lists = new RankingListRepository(scratch.pool);
    const list = await lists.resolve(scratch.pool, {
      policyName: 'FED',
      bodyId: 'FED-SOUTH',
      ageCategoryCode: 'U16',
    });

    // An identity change is a NEW list. Allowing the UPDATE would silently
    // re-file every snapshot ever published under the old body.
    await expect(
      scratch.pool.query(`UPDATE ranking_lists SET body_id = 'FED' WHERE list_id = $1`, [list.listId]),
    ).rejects.toThrow(/identity is immutable/);
    await expect(
      scratch.pool.query(`UPDATE ranking_lists SET age_category_code = NULL WHERE list_id = $1`, [list.listId]),
    ).rejects.toThrow(/identity is immutable/);

    // Control: the label and the ending are not identity.
    const renamed = await lists.rename(scratch.pool, list.listId, 'Federation South - Girls 16s');
    expect(renamed?.listId).toBe(list.listId);
    expect(renamed?.displayName).toBe('Federation South - Girls 16s');
  });

  it('refuses to delete a list that still has snapshots', async () => {
    const { service } = serviceOver(scratch.pool);
    const snapshot = await service.generate({ asOfDate: '2026-09-01', bodyId: 'FED' });

    // ON DELETE RESTRICT: retiring a list is ended_at, not a DELETE that takes
    // a decade of published lists with it.
    await expect(
      scratch.pool.query(`DELETE FROM ranking_lists WHERE list_id = $1`, [snapshot.listId]),
    ).rejects.toThrow(/ranking_snapshots_list_fk/);
  });

  it('supersedes the dated snapshot when the policy version changes, and keeps what it said', async () => {
    // policy_version left the snapshot KEY with 0012: a federation revising its
    // rules does not make a second list, and two generations of one dated list
    // are two generations of one thing.
    //
    // 0012 expressed that by overwriting the row in place. This assertion has
    // been rewritten for 0013, which expresses it as revisions: still ONE live
    // snapshot for the date, but the generation it replaced survives with its
    // own numbers, because a movement published against them has to stay
    // reproducible after a recompute.
    const lists = new RankingListRepository(scratch.pool);
    const snapshots = new RankingSnapshotRepository(scratch.pool);
    const list = await lists.resolve(scratch.pool, { policyName: 'FED', bodyId: 'FED' });
    const header = {
      listId: list.listId,
      policyName: 'FED',
      asOfDate: '2026-09-01',
      bodyId: 'FED',
      entryCount: 10,
      rollingPeriodDays: 365,
    };

    const v1 = await snapshots.insert(scratch.pool, { ...header, policyVersion: '1.0.0' });
    const replaced = await snapshots.supersedeCurrent(scratch.pool, list.listId, '2026-09-01');
    const v2 = await snapshots.insert(scratch.pool, {
      ...header,
      policyVersion: '2.0.0',
      entryCount: 11,
      revision: (replaced?.revision ?? 0) + 1,
    });

    expect(replaced?.snapshotId).toBe(v1.snapshotId);
    expect(v2.snapshotId).not.toBe(v1.snapshotId);
    expect(v2.revision).toBe(2);
    expect(v2.policyVersion).toBe('2.0.0');
    expect(v2.entryCount).toBe(11);

    // One live snapshot for the date — the guarantee 0012 made, unchanged.
    const live = await snapshots.list({ listId: list.listId, asOfDate: '2026-09-01' });
    expect(live).toHaveLength(1);
    expect(live[0].snapshotId).toBe(v2.snapshotId);

    // Two rows behind it, and the retired one still says 1.0.0 / 10 entries.
    const { rows } = await scratch.pool.query(`SELECT count(*)::int AS n FROM ranking_snapshots`);
    expect(rows[0].n).toBe(2);
    const retired = await snapshots.find(v1.snapshotId);
    expect(retired?.policyVersion).toBe('1.0.0');
    expect(retired?.entryCount).toBe(10);
    expect(retired?.supersededAt).not.toBeNull();
  });

  it('CONTROL: matching a list by its six columns with = finds nothing when one is NULL', async () => {
    // This is what every call site had to write before the entity existed, and
    // why "the previous snapshot of the same list" is not a self-join. The two
    // snapshots below ARE the same list; the tuple-equality query says they are
    // not, and says so silently.
    const { service } = serviceOver(scratch.pool);
    const week1 = await service.generate({ asOfDate: '2026-09-01', bodyId: 'FED' });
    const week2 = await service.generate({ asOfDate: '2026-09-08', bodyId: 'FED' });

    const byEquality = await scratch.pool.query(
      `SELECT prev.snapshot_id
         FROM ranking_snapshots cur
         JOIN ranking_snapshots prev
           ON prev.policy_name = cur.policy_name
          AND prev.body_id = cur.body_id
          AND prev.discipline = cur.discipline
          AND prev.level_code = cur.level_code
          AND prev.age_category_code = cur.age_category_code
          AND prev.gender = cur.gender
          AND prev.as_of_date < cur.as_of_date
        WHERE cur.snapshot_id = $1`,
      [week2.snapshotId],
    );
    expect(byEquality.rowCount).toBe(0);

    const byListId = await scratch.pool.query(
      `SELECT snapshot_id FROM ranking_snapshots
        WHERE list_id = $1 AND as_of_date < $2
        ORDER BY as_of_date DESC LIMIT 1`,
      [week2.listId, '2026-09-08'],
    );
    expect(byListId.rows[0].snapshot_id).toBe(week1.snapshotId);
  });
});

describe('0012 against a populated database', () => {
  let scratch: Scratch;

  // The state 0012 migrates FROM: snapshots that already exist, with an
  // identity spread across six columns and no list anywhere. A fresh chain
  // cannot reproduce it, and a deploy is the first populated database the
  // backfill will ever meet.
  const INSERT_V0010 = `
    INSERT INTO ranking_snapshots (
      snapshot_id, policy_name, policy_version, as_of_date, body_id, discipline,
      level_code, age_category_code, gender, entry_count, rolling_period_days, generated_at
    ) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7, $8, $9, 365, $10)
    RETURNING snapshot_id`;

  beforeEach(async () => {
    scratch = await createScratchDatabase('list_backfill', { through: AT_0010 });
  });

  afterEach(async () => {
    await scratch?.drop();
  });

  it('leaves no snapshot without a list, and mints one list per identity', async () => {
    // Three dates of ONE list, plus two other lists. Five snapshots, three
    // lists — the count is the assertion: one list per identity, not per row.
    for (const date of ['2026-08-18', '2026-08-25', '2026-09-01']) {
      await scratch.pool.query(INSERT_V0010, [
        'FED',
        '1.0.0',
        date,
        'FED-SOUTH',
        'SINGLES',
        null,
        'U16',
        'FEMALE',
        40,
        `${date}T00:00:00Z`,
      ]);
    }
    await scratch.pool.query(INSERT_V0010, [
      'FED',
      '1.0.0',
      '2026-09-01',
      'FED',
      'SINGLES',
      null,
      'U16',
      'FEMALE',
      4000,
      '2026-09-01T00:00:00Z',
    ]);
    // A category-less list: every nullable identity column NULL. GROUP BY
    // treats those NULLs as equal where a UNIQUE constraint would not, which is
    // the whole reason the backfill can group at all.
    await scratch.pool.query(INSERT_V0010, [
      'ACME',
      '1.0.0',
      '2026-09-01',
      'ACME',
      null,
      null,
      null,
      null,
      7,
      '2026-09-01T00:00:00Z',
    ]);

    scratch.migrateRemaining();

    const orphans = await scratch.pool.query(`SELECT count(*)::int AS n FROM ranking_snapshots WHERE list_id IS NULL`);
    expect(orphans.rows[0].n).toBe(0);

    const counts = await scratch.pool.query(
      `SELECT count(*)::int AS snapshots, count(DISTINCT list_id)::int AS lists FROM ranking_snapshots`,
    );
    expect(counts.rows[0]).toEqual({ snapshots: 5, lists: 3 });

    // The three weeks of the Southern list landed on ONE list...
    const southern = await scratch.pool.query(
      `SELECT count(DISTINCT rs.list_id)::int AS n
         FROM ranking_snapshots rs JOIN ranking_lists l ON l.list_id = rs.list_id
        WHERE l.body_id = 'FED-SOUTH'`,
    );
    expect(southern.rows[0].n).toBe(1);
    // ...and every list carries the identity of the snapshots on it.
    const mismatched = await scratch.pool.query(
      `SELECT count(*)::int AS n
         FROM ranking_snapshots rs JOIN ranking_lists l ON l.list_id = rs.list_id
        WHERE rs.policy_name IS DISTINCT FROM l.policy_name
           OR rs.body_id IS DISTINCT FROM l.body_id
           OR rs.discipline IS DISTINCT FROM l.discipline
           OR rs.level_code IS DISTINCT FROM l.level_code
           OR rs.age_category_code IS DISTINCT FROM l.age_category_code
           OR rs.gender IS DISTINCT FROM l.gender`,
    );
    expect(mismatched.rows[0].n).toBe(0);
  });

  it('dates a backfilled list from its first snapshot, not from the deploy', async () => {
    await scratch.pool.query(INSERT_V0010, [
      'FED',
      '1.0.0',
      '2026-08-18',
      'FED',
      null,
      null,
      'U16',
      'FEMALE',
      10,
      '2026-08-18T09:00:00Z',
    ]);
    await scratch.pool.query(INSERT_V0010, [
      'FED',
      '1.0.0',
      '2026-09-01',
      'FED',
      null,
      null,
      'U16',
      'FEMALE',
      12,
      '2026-09-01T09:00:00Z',
    ]);

    scratch.migrateRemaining();

    const { rows } = await scratch.pool.query(`SELECT created_at FROM ranking_lists`);
    expect(rows).toHaveLength(1);
    // A list that has published since August did not come into existence at
    // migration time.
    expect(new Date(rows[0].created_at).toISOString()).toBe('2026-08-18T09:00:00.000Z');
  });

  it('collapses rows that differ only by policy_version, keeping the newest', async () => {
    // Legal before 0012 (policy_version was in the key) and impossible after
    // it, so the migration has to resolve them or the new index cannot build.
    const v1 = await scratch.pool.query(INSERT_V0010, [
      'FED',
      '1.0.0',
      '2026-09-01',
      'FED',
      null,
      null,
      'U16',
      'FEMALE',
      10,
      '2026-09-01T09:00:00Z',
    ]);
    const v2 = await scratch.pool.query(INSERT_V0010, [
      'FED',
      '2.0.0',
      '2026-09-01',
      'FED',
      null,
      null,
      'U16',
      'FEMALE',
      11,
      '2026-09-02T09:00:00Z',
    ]);
    // An entry on the doomed row, to prove the delete cascades rather than
    // failing on the FK.
    await scratch.pool.query(
      `INSERT INTO ranking_entries (snapshot_id, rank, person_id, total_points, counting_results, meets_minimum)
       VALUES ($1, 1, 'p-1', 500, 1, true)`,
      [v1.rows[0].snapshot_id],
    );
    // A control that must SURVIVE: same list, different date.
    await scratch.pool.query(INSERT_V0010, [
      'FED',
      '1.0.0',
      '2026-09-08',
      'FED',
      null,
      null,
      'U16',
      'FEMALE',
      12,
      '2026-09-08T09:00:00Z',
    ]);

    scratch.migrateRemaining();

    const { rows } = await scratch.pool.query(`SELECT snapshot_id, policy_version FROM ranking_snapshots`);
    expect(rows).toHaveLength(2);
    expect(rows.map((r: any) => r.snapshot_id)).toContain(v2.rows[0].snapshot_id);
    expect(rows.map((r: any) => r.snapshot_id)).not.toContain(v1.rows[0].snapshot_id);

    const entries = await scratch.pool.query(`SELECT count(*)::int AS n FROM ranking_entries`);
    expect(entries.rows[0].n).toBe(0);
  });

  it('does not merge lists that only LOOK alike', async () => {
    // The control for the backfill's GROUP BY: it must partition on the whole
    // identity, not collapse everything it can reach. Same everything except
    // one axis each time.
    const rowsIn: [string, string | null, string | null, string | null][] = [
      ['FED', 'SINGLES', 'U16', 'FEMALE'],
      ['FED', 'DOUBLES', 'U16', 'FEMALE'],
      ['FED', 'SINGLES', 'U18', 'FEMALE'],
      ['FED', 'SINGLES', 'U16', 'MALE'],
      ['FED-SOUTH', 'SINGLES', 'U16', 'FEMALE'],
      ['FED', null, null, null],
    ];
    for (const [bodyId, discipline, age, gender] of rowsIn) {
      await scratch.pool.query(INSERT_V0010, [
        'FED',
        '1.0.0',
        '2026-09-01',
        bodyId,
        discipline,
        null,
        age,
        gender,
        1,
        '2026-09-01T09:00:00Z',
      ]);
    }

    scratch.migrateRemaining();

    expect(await countLists(scratch.pool)).toBe(rowsIn.length);
  });

  it('is re-runnable — the chain applies 0012 once', async () => {
    await scratch.pool.query(INSERT_V0010, [
      'FED',
      '1.0.0',
      '2026-09-01',
      'FED',
      null,
      null,
      'U16',
      'FEMALE',
      10,
      '2026-09-01T09:00:00Z',
    ]);

    scratch.migrateRemaining();
    const before = await countLists(scratch.pool);
    scratch.migrateRemaining();

    expect(await countLists(scratch.pool)).toBe(before);
    expect(before).toBe(1);
  });
});
