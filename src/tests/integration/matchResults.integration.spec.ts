// match_results and the head-to-head read, against a REAL Postgres —
// migration 0018 (R5 of the design notes, gap G7).
//
// The pair records the headToHead comparator is built from must be drawn from
// the same pool as the awards: active runs only (a re-ingest that corrects a
// result must not count it twice), the run's policy and version, the window,
// the provider scope. Each is a predicate over a join, which only a database
// can disagree with (architectural standard A11).

import { createScratchDatabase, Scratch, seedIngestionRun } from './harness';
import { MatchResultRepository } from '../../storage/MatchResultRepository';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe('MatchResultRepository.pairRecords — the head-to-head pool', () => {
  let scratch: Scratch;
  let repo: MatchResultRepository;

  beforeAll(async () => {
    scratch = await createScratchDatabase('match_results');
    repo = new MatchResultRepository(scratch.pool);
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    await scratch.pool.query('TRUNCATE match_results, ingestion_runs CASCADE');
  });

  const WINDOW = { policyName: 'FED', policyVersion: '2026', fromEndDate: '2026-01-01', toEndDate: '2026-12-31' };

  async function run(args: { providerId?: string; policyVersion?: string; tournamentId?: string } = {}) {
    return seedIngestionRun(scratch.pool, { policyName: 'FED', policyVersion: '2026', providerId: 'FED', ...args });
  }

  async function matches(ingestionRunId: string, rows: [string, string, string?][]) {
    await repo.bulkInsert(
      scratch.pool,
      rows.map(([winnerPersonId, loserPersonId, endDate], index) => ({
        ingestionRunId,
        matchUpId: `${ingestionRunId}-${index}`,
        tournamentId: 'T-1',
        eventType: 'SINGLES',
        winnerPersonId,
        loserPersonId,
        endDate: endDate ?? '2026-06-01',
      })),
    );
  }

  it('counts wins per ordered pair over active runs of the policy, inside the window', async () => {
    await matches(await run(), [
      ['p-a', 'p-b'],
      ['p-a', 'p-b'],
      ['p-b', 'p-a'],
      ['p-a', 'p-b', '2025-12-31'], // before the window
    ]);
    await matches(await run({ policyVersion: '2025' }), [['p-b', 'p-a']]); // another policy version

    const records = await repo.pairRecords(WINDOW);

    expect(records.sort((x, y) => x.winnerPersonId.localeCompare(y.winnerPersonId))).toEqual([
      { winnerPersonId: 'p-a', loserPersonId: 'p-b', wins: 2 },
      { winnerPersonId: 'p-b', loserPersonId: 'p-a', wins: 1 },
    ]);
  });

  it('ignores a superseded run — a corrected result is not counted twice', async () => {
    const first = await run();
    await matches(first, [['p-a', 'p-b']]);
    const second = await run();
    await matches(second, [['p-b', 'p-a']]);
    await scratch.pool.query(`UPDATE ingestion_runs SET superseded_by = $1 WHERE ingestion_run_id = $2`, [
      second,
      first,
    ]);

    expect(await repo.pairRecords(WINDOW)).toEqual([{ winnerPersonId: 'p-b', loserPersonId: 'p-a', wins: 1 }]);
  });

  it('applies the provider scope, and reads everything when it is empty', async () => {
    await matches(await run({ providerId: 'FED-SOUTH' }), [['p-a', 'p-b']]);

    expect(await repo.pairRecords({ ...WINDOW, providerIds: ['FED'] })).toEqual([]);
    expect(await repo.pairRecords({ ...WINDOW, providerIds: [] })).toHaveLength(1);
  });

  it('refuses a match against oneself', async () => {
    await expect(matches(await run(), [['p-a', 'p-a']])).rejects.toThrow(/match_results_two_people/);
  });
});
