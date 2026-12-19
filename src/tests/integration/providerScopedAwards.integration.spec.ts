// The award pool a section list is generated from.
//
// Before this change `findByPolicyAndWindow` had NO provider predicate, so
// there was no query that could return the Southern pool — which is why "there
// is currently no way to generate a section list at all" was a statement about
// the read path and not only about the snapshot key.
//
// Provider ownership lives on `ingestion_runs.provider_id` (migration 0009), so
// the predicate is on the far side of a join. That is precisely what a mocked
// repository cannot check: the mock returns whatever rows the test author
// listed, join or no join.

import { randomUUID } from 'crypto';
import { Pool } from 'pg';

import { PointAwardInsert, PointAwardRepository } from '../../storage/PointAwardRepository';
import { createScratchDatabase, Scratch, seedIngestionRun } from './harness';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const WINDOW = { policyName: 'FED', policyVersion: '1.0.0', fromEndDate: '2025-09-01', toEndDate: '2026-09-01' };

function award(ingestionRunId: string, overrides: Partial<PointAwardInsert> = {}): PointAwardInsert {
  return {
    ingestionRunId,
    personId: randomUUID(),
    tournamentId: 'T-1',
    drawId: 'D-1',
    eventType: 'SINGLES',
    points: 100,
    rangeAccessor: 'U16',
    endDate: '2026-06-01',
    policyName: 'FED',
    policyVersion: '1.0.0',
    ...overrides,
  };
}

describe('PointAwardRepository.findByPolicyAndWindow — provider scope', () => {
  let scratch: Scratch;
  let repo: PointAwardRepository;
  let pool: Pool;

  beforeAll(async () => {
    scratch = await createScratchDatabase('provider_scope');
    pool = scratch.pool;
    repo = new PointAwardRepository(pool);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    await pool.query(`TRUNCATE ingestion_runs CASCADE`);
  });

  it('returns only the named body awards, through the ingestion_runs join', async () => {
    const southern = await seedIngestionRun(pool, { providerId: 'FED-SOUTH' });
    const northern = await seedIngestionRun(pool, { providerId: 'FED-NORTH' });
    const unstamped = await seedIngestionRun(pool, { providerId: null });

    await repo.bulkInsert(pool, [
      award(southern, { tournamentId: 'S-1' }),
      award(southern, { tournamentId: 'S-2' }),
      award(northern, { tournamentId: 'N-1' }),
      award(unstamped, { tournamentId: 'X-1' }),
    ]);

    const scoped = await repo.findByPolicyAndWindow({ ...WINDOW, providerIds: ['FED-SOUTH'] });
    expect(scoped.map((a) => a.tournamentId).sort()).toEqual(['S-1', 'S-2']);

    // Controls: the predicate narrows rather than matching everything, and an
    // unscoped read still sees the whole pool (every pre-0010 caller's behaviour).
    expect(await repo.findByPolicyAndWindow({ ...WINDOW, providerIds: ['FED-NORTH'] })).toHaveLength(1);
    expect(await repo.findByPolicyAndWindow(WINDOW)).toHaveLength(4);
  });

  it('accepts several providers for a body that aggregates its sections', async () => {
    const southern = await seedIngestionRun(pool, { providerId: 'FED-SOUTH' });
    const northern = await seedIngestionRun(pool, { providerId: 'FED-NORTH' });
    const other = await seedIngestionRun(pool, { providerId: 'ACME' });

    await repo.bulkInsert(pool, [award(southern), award(northern), award(other)]);

    const scoped = await repo.findByPolicyAndWindow({
      ...WINDOW,
      providerIds: ['FED-SOUTH', 'FED-NORTH'],
    });
    expect(scoped).toHaveLength(2);
  });

  it('still excludes superseded runs when scoped to a provider', async () => {
    const superseded = await seedIngestionRun(pool, { providerId: 'FED-SOUTH' });
    const active = await seedIngestionRun(pool, { providerId: 'FED-SOUTH' });
    await pool.query(`UPDATE ingestion_runs SET superseded_by = $1 WHERE ingestion_run_id = $2`, [active, superseded]);

    await repo.bulkInsert(pool, [award(superseded, { tournamentId: 'OLD' }), award(active, { tournamentId: 'NEW' })]);

    const scoped = await repo.findByPolicyAndWindow({ ...WINDOW, providerIds: ['FED-SOUTH'] });
    expect(scoped.map((a) => a.tournamentId)).toEqual(['NEW']);
  });

  it('splits the pool by discipline', async () => {
    const run = await seedIngestionRun(pool, { providerId: 'FED-SOUTH' });
    await repo.bulkInsert(pool, [
      award(run, { eventType: 'SINGLES', tournamentId: 'S' }),
      award(run, { eventType: 'DOUBLES', tournamentId: 'D' }),
      award(run, { eventType: 'DOUBLES', tournamentId: 'D2' }),
    ]);

    expect(await repo.findByPolicyAndWindow({ ...WINDOW, discipline: 'SINGLES' })).toHaveLength(1);
    expect(await repo.findByPolicyAndWindow({ ...WINDOW, discipline: 'DOUBLES' })).toHaveLength(2);
    // Control: unsplit, the list covers both.
    expect(await repo.findByPolicyAndWindow(WINDOW)).toHaveLength(3);
  });

  it('combines provider and discipline rather than letting either win', async () => {
    const southern = await seedIngestionRun(pool, { providerId: 'FED-SOUTH' });
    const northern = await seedIngestionRun(pool, { providerId: 'FED-NORTH' });
    await repo.bulkInsert(pool, [
      award(southern, { eventType: 'SINGLES', tournamentId: 'S-SINGLES' }),
      award(southern, { eventType: 'DOUBLES', tournamentId: 'S-DOUBLES' }),
      award(northern, { eventType: 'SINGLES', tournamentId: 'N-SINGLES' }),
    ]);

    const scoped = await repo.findByPolicyAndWindow({
      ...WINDOW,
      providerIds: ['FED-SOUTH'],
      discipline: 'SINGLES',
    });
    expect(scoped.map((a) => a.tournamentId)).toEqual(['S-SINGLES']);
  });
});
