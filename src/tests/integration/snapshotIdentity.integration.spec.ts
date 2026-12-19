// Snapshot list identity against a REAL Postgres — defect B2.
//
// Each `it` here pairs the fixed behaviour with a CONTROL that builds the
// schema as it stood at migration 0009 and shows the defect happening. Without
// the control, "two rows came back" is indistinguishable from a database that
// would return two rows for anything, and "one row came back" from one that
// refuses everything.
//
// The controls are why these specs cannot be satisfied by mocks: they assert
// what Postgres does with a UNIQUE constraint over nullable columns, and with
// ON CONFLICT inference against a NULLS NOT DISTINCT index.

import { Pool } from 'pg';

import { RankingListRepository } from '../../storage/RankingListRepository';
import { RankingSnapshotInsert, RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { createScratchDatabase, Scratch } from './harness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const AT_0009 = '0009_add_provider_scoping.sql';

function repoFor(pool: Pool): RankingSnapshotRepository {
  return new RankingSnapshotRepository(pool);
}

/**
 * Insert a snapshot the way the generator does: resolve the LIST for its
 * identity first (migration 0012), retire the live revision of that dated list
 * if there is one, then write the successor against that list_id (0013).
 *
 * `listId` is not optional on a snapshot any more and the identity columns it
 * carries must agree with the list's, or a trigger refuses the row. Superseding
 * before inserting is likewise not optional: `ranking_snapshots_list_as_of_current`
 * admits one live row per (list, date).
 */
async function insertVia(pool: Pool, input: Omit<RankingSnapshotInsert, 'listId'>) {
  const repo = repoFor(pool);
  const list = await new RankingListRepository(pool).resolve(pool, {
    policyName: input.policyName,
    bodyId: input.bodyId,
    discipline: input.discipline,
    levelCode: input.levelCode,
    ageCategoryCode: input.ageCategoryCode,
    gender: input.gender,
  });
  const replaced = await repo.supersedeCurrent(pool, list.listId, input.asOfDate);
  return repo.insert(pool, { ...input, listId: list.listId, revision: (replaced?.revision ?? 0) + 1 });
}

// The B16 girls' list for a date — everything except the body is held equal, so
// the body is the only thing that can separate two snapshots.
function b16(overrides: Partial<RankingSnapshotInsert> = {}): Omit<RankingSnapshotInsert, 'listId'> {
  return {
    policyName: 'FED',
    policyVersion: '1.0.0',
    asOfDate: '2026-09-01',
    bodyId: 'FED',
    ageCategoryCode: 'U16',
    gender: 'FEMALE',
    entryCount: 3,
    rollingPeriodDays: 365,
    ...overrides,
  };
}

// The pre-0010 upsert, verbatim from RankingSnapshotRepository before this
// change. Reproduced rather than imported because the point of the control is
// to run the OLD statement against the OLD schema; the current repository can
// no longer emit it.
async function insertAtV0009(pool: Pool, input: Omit<RankingSnapshotInsert, 'listId'>): Promise<void> {
  await pool.query(
    `INSERT INTO ranking_snapshots (
       snapshot_id, policy_name, policy_version, as_of_date,
       age_category_code, gender, entry_count, rolling_period_days
     ) VALUES (gen_random_uuid(), $1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (policy_name, policy_version, as_of_date, age_category_code, gender)
     DO UPDATE SET
       entry_count = EXCLUDED.entry_count,
       rolling_period_days = EXCLUDED.rolling_period_days,
       generated_at = now()`,
    [
      input.policyName,
      input.policyVersion,
      input.asOfDate,
      input.ageCategoryCode ?? null,
      input.gender ?? null,
      input.entryCount,
      input.rollingPeriodDays,
    ],
  );
}

async function countSnapshots(pool: Pool): Promise<number> {
  const { rows } = await pool.query(`SELECT count(*)::int AS n FROM ranking_snapshots`);
  return rows[0].n;
}

describe('ranking_snapshots identity (migration 0010)', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('identity');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    // ranking_lists is the parent since 0012; CASCADE reaches the snapshots.
    await scratch.pool.query(`TRUNCATE ranking_lists CASCADE`);
  });

  it('gives two governing bodies at the same age/gender/date two snapshots', async () => {
    const repo = repoFor(scratch.pool);

    const national = await insertVia(scratch.pool, b16({ bodyId: 'FED', entryCount: 4000 }));
    const southern = await insertVia(scratch.pool, b16({ bodyId: 'FED-SOUTH', entryCount: 600 }));
    const georgia = await insertVia(scratch.pool, b16({ bodyId: 'FED-SOUTH-D1', entryCount: 90 }));

    expect(new Set([national.snapshotId, southern.snapshotId, georgia.snapshotId]).size).toBe(3);
    expect(await countSnapshots(scratch.pool)).toBe(3);

    // The national list is still the national list — the section did not
    // overwrite its header on the way past.
    const reread = await repo.find(national.snapshotId);
    expect(reread?.bodyId).toBe('FED');
    expect(reread?.entryCount).toBe(4000);
  });

  it('CONTROL: at migration 0009 the section list overwrote the national one', async () => {
    const old = await createScratchDatabase('identity_v0009', { through: AT_0009 });
    try {
      // The pre-0010 header has no body column at all, so the two lists differ
      // in nothing the key can see.
      await insertAtV0009(old.pool, b16({ entryCount: 4000 }));
      await insertAtV0009(old.pool, b16({ entryCount: 600 }));

      expect(await countSnapshots(old.pool)).toBe(1);
      const { rows } = await old.pool.query(`SELECT entry_count FROM ranking_snapshots`);
      // Silently: the national list's header now reports the section's count.
      expect(rows[0].entry_count).toBe(600);
    } finally {
      await old.drop();
    }
  });

  it('separates lists by discipline and by level band', async () => {
    // A junior body splits by discipline; an adult body splits by NTRP band.
    await insertVia(scratch.pool, b16({ discipline: 'SINGLES' }));
    await insertVia(scratch.pool, b16({ discipline: 'DOUBLES' }));
    await insertVia(scratch.pool, b16({ ageCategoryCode: undefined, levelCode: '3.5' }));
    await insertVia(scratch.pool, b16({ ageCategoryCode: undefined, levelCode: '4.0' }));

    expect(await countSnapshots(scratch.pool)).toBe(4);
  });

  it('refuses a discipline that is neither SINGLES nor DOUBLES', async () => {
    // Since 0012 the refusal happens one table earlier: a snapshot's discipline
    // is copied off its list, and the list is where the CHECK now bites first.
    // `ranking_snapshots_discipline_check` is still there as defence in depth
    // but is unreachable through the generator, because a snapshot that
    // disagreed with its list would be refused by the identity trigger before
    // its own CHECK was ever evaluated.
    await expect(insertVia(scratch.pool, b16({ discipline: 'MIXED' as any }))).rejects.toThrow(
      /ranking_lists_discipline_check/,
    );
    // Control for the refusal: the constraint admits the two legal values.
    await expect(insertVia(scratch.pool, b16({ discipline: 'SINGLES' }))).resolves.toBeDefined();
  });

  describe('a category-less snapshot', () => {
    it('resolves to ONE list on every run, and leaves exactly one live snapshot', async () => {
      const args = b16({ ageCategoryCode: undefined, gender: undefined, entryCount: 10 });

      const first = await insertVia(scratch.pool, args);
      const second = await insertVia(scratch.pool, { ...args, entryCount: 12 });
      const third = await insertVia(scratch.pool, { ...args, entryCount: 12 });

      // Every NULL-bearing column of the identity — discipline, level_code,
      // age_category_code and gender — is NULL here. Since 0012 that identity
      // is resolved on ranking_lists, whose index is NULLS NOT DISTINCT: the
      // three calls resolve to ONE list, and the snapshot key (list_id,
      // as_of_date) then has no nullable column left in it at all.
      //
      // This assertion used to read "one snapshot row, same snapshot_id every
      // time". Migration 0013 changed the mechanism, not the guarantee: each
      // run mints a revision and retires the one before it, so a reader still
      // sees exactly ONE snapshot for this identity and date. What it no longer
      // does is destroy the numbers the previous run published.
      const { rows } = await scratch.pool.query(`SELECT count(DISTINCT list_id)::int AS lists FROM ranking_snapshots`);
      expect(rows[0].lists).toBe(1);

      expect(await countSnapshots(scratch.pool)).toBe(3);
      expect([first.revision, second.revision, third.revision]).toEqual([1, 2, 3]);
      expect(new Set([first.snapshotId, second.snapshotId, third.snapshotId]).size).toBe(3);

      const live = await repoFor(scratch.pool).findCurrent(scratch.pool, first.listId, args.asOfDate);
      expect(live?.snapshotId).toBe(third.snapshotId);
      expect(live?.entryCount).toBe(12);

      // And the retired ones kept what they said, which is the whole point.
      expect((await repoFor(scratch.pool).find(first.snapshotId))?.entryCount).toBe(10);
    });

    it('CONTROL: at migration 0009 it inserted a duplicate row on every run', async () => {
      const old = await createScratchDatabase('nulls_v0009', { through: AT_0009 });
      try {
        const args = b16({ ageCategoryCode: undefined, gender: undefined });
        await insertAtV0009(old.pool, args);
        await insertAtV0009(old.pool, args);
        await insertAtV0009(old.pool, args);

        // NULLs are DISTINCT in a UNIQUE constraint, so nothing ever conflicted.
        expect(await countSnapshots(old.pool)).toBe(3);
      } finally {
        await old.drop();
      }
    });
  });

  it('lists by body without dragging in the lists of another body', async () => {
    const repo = repoFor(scratch.pool);
    await insertVia(scratch.pool, b16({ bodyId: 'FED' }));
    await insertVia(scratch.pool, b16({ bodyId: 'FED-SOUTH' }));
    await insertVia(scratch.pool, b16({ bodyId: 'FED-SOUTH', ageCategoryCode: 'U18' }));

    const southern = await repo.list({ bodyId: 'FED-SOUTH' });
    expect(southern).toHaveLength(2);
    expect(southern.every((row) => row.bodyId === 'FED-SOUTH')).toBe(true);

    // Control: the filter is not simply returning everything, nor nothing.
    expect(await repo.list({ bodyId: 'FED' })).toHaveLength(1);
    expect(await repo.list({ bodyId: 'FED-NORTH' })).toHaveLength(0);
  });
});
