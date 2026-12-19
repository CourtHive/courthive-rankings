// Regeneration replaces the list body — defect B3.
//
// Drives the REAL `SnapshotsService.generate` against a REAL Postgres with the
// REAL repositories, stubbing only the two collaborators that reach outside the
// database (policy resolution, which talks to CFS, and the factory aggregator).
// The transaction, the header upsert, the delete and the bulk insert are all
// genuine, which is the only way to observe that a reader never sees the window
// between the delete and the insert.
//
// The defect: generate() upserted the header — reusing `snapshot_id` — then
// upserted the entries, and nothing deleted the previous ones. A player who
// dropped off the list stayed on it, while `entry_count` was overwritten with
// the new, smaller count. Header and body disagreed and neither said so.

import { Pool } from 'pg';

import { RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { SnapshotsService } from '../../modules/snapshots/snapshots.service';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { RankingListRepository } from '../../storage/RankingListRepository';
import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { createScratchDatabase, Scratch } from './harness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

function entry(personId: string, rank: number) {
  return {
    personId,
    rank,
    totalPoints: 1000 - rank,
    meetsMinimum: true,
    countingResults: [{ points: 500 }],
  };
}

/**
 * The service wired to real repositories over `pool`. `aggregatorEntries` is a
 * mutable handle so a test can change what the next generation produces —
 * which is exactly what a week of results does.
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

describe('SnapshotsService.generate — regeneration', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('regen');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    // ranking_lists is the parent of ranking_snapshots since migration 0012,
    // and CASCADE reaches down to the snapshots and their entries.
    await scratch.pool.query(`TRUNCATE ranking_lists CASCADE`);
  });

  it('drops the people who fell off the list instead of leaving them on it', async () => {
    const { service, state } = serviceOver(scratch.pool);
    const args = { asOfDate: '2026-09-01', ageCategoryCode: 'U16', gender: 'FEMALE' };

    state.entries = [entry('p-1', 1), entry('p-2', 2), entry('p-3', 3)];
    const first = await service.generate(args);
    expect(first.entryCount).toBe(3);

    // A week later p-2 and p-3 have aged out; a new player arrives.
    state.entries = [entry('p-1', 1), entry('p-4', 2)];
    const second = await service.generate(args);

    // Same list and same date, so this is a REVISION of the first — a new
    // snapshot_id, with the one it replaced retired rather than overwritten.
    //
    // This assertion used to read `toBe(first.snapshotId)`: B3's fix was to
    // delete the body before reinserting it under the reused id. Migration 0013
    // replaced that mechanism, and the defect it prevented is now structurally
    // impossible — the body lands on an id that did not exist a statement ago,
    // so there is nothing to union with.
    expect(second.snapshotId).not.toBe(first.snapshotId);
    expect(second.revision).toBe(2);
    expect(second.entryCount).toBe(2);

    // And what the first generation published is still there to be read, which
    // is what makes a movement computed against it reproducible.
    const superseded = await service.get(first.snapshotId);
    expect(superseded.snapshot.supersededAt).not.toBeNull();
    expect(superseded.entries.map((e) => e.personId).sort()).toEqual(['p-1', 'p-2', 'p-3']);
    expect(superseded.snapshot.entryCount).toBe(3);

    const { entries } = await service.get(second.snapshotId);
    expect(entries.map((e) => e.personId).sort()).toEqual(['p-1', 'p-4']);

    // The header's count and the body's length agree — the specific thing that
    // silently diverged.
    expect(entries).toHaveLength(second.entryCount);
  });

  it('rewrites rank and points for a person who stayed on the list', async () => {
    const { service, state } = serviceOver(scratch.pool);
    const args = { asOfDate: '2026-09-01' };

    state.entries = [entry('p-1', 1), entry('p-2', 2)];
    await service.generate(args);

    state.entries = [entry('p-2', 1), entry('p-1', 2)];
    const second = await service.generate(args);

    const { entries } = await service.get(second.snapshotId);
    const byPerson = Object.fromEntries(entries.map((e) => [e.personId, e.rank]));
    expect(byPerson).toEqual({ 'p-2': 1, 'p-1': 2 });
  });

  it('leaves the previous body intact when the new one fails to write', async () => {
    const { service, state } = serviceOver(scratch.pool);
    const args = { asOfDate: '2026-09-01' };

    state.entries = [entry('p-1', 1), entry('p-2', 2)];
    const first = await service.generate(args);

    // A NOT NULL violation on total_points: the delete has already run inside
    // the transaction when the insert dies.
    state.entries = [{ ...entry('p-9', 1), totalPoints: null }];
    await expect(service.generate(args)).rejects.toThrow();

    // Delete and insert are one transaction, so the rollback puts the old body
    // back rather than leaving the list empty.
    const { entries } = await service.get(first.snapshotId);
    expect(entries.map((e) => e.personId).sort()).toEqual(['p-1', 'p-2']);
  });

  it('regenerating one body does not touch another body at the same key', async () => {
    const { service, state } = serviceOver(scratch.pool);
    const common = { asOfDate: '2026-09-01', ageCategoryCode: 'U16', gender: 'FEMALE' };

    state.entries = [entry('p-1', 1), entry('p-2', 2)];
    const national = await service.generate({ ...common, bodyId: 'FED' });

    state.entries = [entry('p-3', 1)];
    const southern = await service.generate({ ...common, bodyId: 'FED-SOUTH' });

    expect(southern.snapshotId).not.toBe(national.snapshotId);

    const nationalBody = await service.get(national.snapshotId);
    expect(nationalBody.entries.map((e) => e.personId).sort()).toEqual(['p-1', 'p-2']);
    expect(nationalBody.snapshot.entryCount).toBe(2);

    const southernBody = await service.get(southern.snapshotId);
    expect(southernBody.entries.map((e) => e.personId)).toEqual(['p-3']);
  });

  it('deleting a snapshot header takes its entries with it', async () => {
    const { service, state } = serviceOver(scratch.pool);
    state.entries = [entry('p-1', 1)];
    const snapshot = await service.generate({ asOfDate: '2026-09-01' });

    await scratch.pool.query(`DELETE FROM ranking_snapshots WHERE snapshot_id = $1`, [snapshot.snapshotId]);

    const { rows } = await scratch.pool.query(`SELECT count(*)::int AS n FROM ranking_entries`);
    expect(rows[0].n).toBe(0);
  });
});
