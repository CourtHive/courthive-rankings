// The migration chain itself, and 0010's behaviour against data that already
// exists — the case a fresh chain can never reproduce, because a fresh database
// has nothing to migrate.
//
// 0010 both DELETES rows (the duplicates the old NULL-distinct key allowed) and
// adds a NOT NULL column by backfill. Either can fail only on a populated
// database, and a deploy is the first populated database it will ever meet.

import { createScratchDatabase, Scratch } from './harness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const AT_0009 = '0009_add_provider_scoping.sql';

// The pre-0010 insert: no body column, and NULLs in the key, so every call
// lands a new row.
const INSERT_V0009 = `
  INSERT INTO ranking_snapshots (
    snapshot_id, policy_name, policy_version, as_of_date,
    age_category_code, gender, entry_count, rolling_period_days, generated_at
  ) VALUES (gen_random_uuid(), $1, '1.0.0', '2026-09-01', $2, $3, $4, 365, $5)
  RETURNING snapshot_id`;

describe('migration chain', () => {
  it('is re-runnable — a second full run applies nothing', async () => {
    const scratch = await createScratchDatabase('chain');
    try {
      const before = await scratch.pool.query(`SELECT count(*)::int AS n FROM schema_migrations`);
      scratch.migrateRemaining();
      const after = await scratch.pool.query(`SELECT count(*)::int AS n FROM schema_migrations`);
      expect(after.rows[0].n).toBe(before.rows[0].n);
      expect(before.rows[0].n).toBeGreaterThanOrEqual(10);
    } finally {
      await scratch.drop();
    }
  });

  it('MIGRATE_THROUGH really stops the chain', async () => {
    // Falsifies the two controls in the other specs: if `through` were ignored
    // they would silently be testing the fixed schema and could never report
    // dirty.
    const scratch = await createScratchDatabase('through', { through: AT_0009 });
    try {
      const { rows } = await scratch.pool.query(`SELECT filename FROM schema_migrations ORDER BY filename`);
      const applied = rows.map((r: any) => r.filename);
      expect(applied).toContain(AT_0009);
      expect(applied.some((f: string) => f.startsWith('0010_'))).toBe(false);

      const col = await scratch.pool.query(
        `SELECT 1 FROM information_schema.columns
          WHERE table_name = 'ranking_snapshots' AND column_name = 'body_id'`,
      );
      expect(col.rowCount).toBe(0);
    } finally {
      await scratch.drop();
    }
  });
});

describe('0010 against a populated database', () => {
  let scratch: Scratch;

  beforeEach(async () => {
    scratch = await createScratchDatabase('populated', { through: AT_0009 });
  });

  afterEach(async () => {
    await scratch?.drop();
  });

  it('backfills body_id from policy_name and keeps the rows', async () => {
    await scratch.pool.query(INSERT_V0009, ['ACME', 'U16', 'FEMALE', 12, '2026-09-01T00:00:00Z']);
    await scratch.pool.query(INSERT_V0009, ['BETA', 'U18', 'MALE', 30, '2026-09-01T00:00:00Z']);

    scratch.migrateRemaining();

    const { rows } = await scratch.pool.query(
      `SELECT policy_name, body_id, discipline, level_code FROM ranking_snapshots ORDER BY policy_name`,
    );
    expect(rows).toHaveLength(2);
    // policy_name IS the organisation abbreviation, so the backfill is the
    // truthful body, not a placeholder.
    expect(rows.map((r: any) => [r.policy_name, r.body_id])).toEqual([
      ['ACME', 'ACME'],
      ['BETA', 'BETA'],
    ]);
    // No pre-existing list was split on either axis; NULL says so.
    expect(rows.every((r: any) => r.discipline === null && r.level_code === null)).toBe(true);
  });

  it('collapses the duplicate rows the old NULL-distinct key allowed, keeping the newest', async () => {
    // Exactly what the latent defect produced: the same category-less list,
    // materialised three times.
    await scratch.pool.query(INSERT_V0009, ['FED', null, null, 10, '2026-08-01T00:00:00Z']);
    await scratch.pool.query(INSERT_V0009, ['FED', null, null, 11, '2026-08-08T00:00:00Z']);
    const newest = await scratch.pool.query(INSERT_V0009, ['FED', null, null, 12, '2026-08-15T00:00:00Z']);
    // A row that is NOT a duplicate, as a control: the dedupe must not take it.
    await scratch.pool.query(INSERT_V0009, ['FED', 'U16', 'FEMALE', 99, '2026-08-15T00:00:00Z']);

    // Give one of the doomed rows a body, to prove the cascade reaches entries.
    const doomed = await scratch.pool.query(`SELECT snapshot_id FROM ranking_snapshots WHERE entry_count = 10`);
    await scratch.pool.query(
      `INSERT INTO ranking_entries (snapshot_id, rank, person_id, total_points, counting_results, meets_minimum)
       VALUES ($1, 1, 'p-1', 500, 1, true)`,
      [doomed.rows[0].snapshot_id],
    );

    scratch.migrateRemaining();

    const { rows } = await scratch.pool.query(
      `SELECT snapshot_id, entry_count FROM ranking_snapshots ORDER BY entry_count`,
    );
    expect(rows.map((r: any) => r.entry_count)).toEqual([12, 99]);
    expect(rows[0].snapshot_id).toBe(newest.rows[0].snapshot_id);

    const entries = await scratch.pool.query(`SELECT count(*)::int AS n FROM ranking_entries`);
    expect(entries.rows[0].n).toBe(0);
  });

  it('does not merge rows that only LOOK alike', async () => {
    // Same list key except for the date, and same key except for the policy —
    // the control that says the dedupe partitions on the whole identity rather
    // than collapsing everything it can reach.
    await scratch.pool.query(INSERT_V0009, ['FED', null, null, 1, '2026-08-01T00:00:00Z']);
    await scratch.pool.query(
      `INSERT INTO ranking_snapshots (
         snapshot_id, policy_name, policy_version, as_of_date, entry_count, rolling_period_days
       ) VALUES (gen_random_uuid(), 'FED', '1.0.0', '2026-08-25', 2, 365)`,
    );
    await scratch.pool.query(INSERT_V0009, ['ACME', null, null, 3, '2026-08-01T00:00:00Z']);

    scratch.migrateRemaining();

    const { rows } = await scratch.pool.query(`SELECT count(*)::int AS n FROM ranking_snapshots`);
    expect(rows[0].n).toBe(3);
  });
});
