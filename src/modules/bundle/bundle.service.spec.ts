// BundleService unit tests. The Postgres pool is mocked; each test drives
// the query results and asserts the assembled bundle + that provider
// scoping threads the abbreviation into the SQL parameters.
//
// The BOUND is covered from both sides. Here, where a mock can show the shape
// of the emitted SQL and can hand back more rows than the cap allows without
// anyone having to insert them; and in
// `src/tests/integration/bundleBound.integration.spec.ts`, where a real
// Postgres decides whether the window predicate actually excludes an
// out-of-window award — which is the half a mock cannot answer, per
// architectural standard A11.

import { ServiceUnavailableException } from '@nestjs/common';

import { DEFAULT_ROLLING_PERIOD_DAYS } from '../../common/awardWindow';
import {
  BundleService,
  MAX_BUNDLE_AWARD_ROWS,
  MAX_BUNDLE_TOURNAMENT_ROWS,
  MAX_INGESTED_TOURNAMENT_ROWS,
} from './bundle.service';

/**
 * Mock pool that dispatches by inspecting the SQL text, so tests don't
 * depend on query call order. Returns provider metadata, tournaments, and
 * accumulator rows for the three build() queries and a providers list.
 */
function mockPool(rowsByKind: {
  meta?: any[];
  tournaments?: any[];
  accumulators?: any[];
  providers?: any[];
  ingested?: any[];
}) {
  const calls: { sql: string; params: any[] }[] = [];
  const query = vi.fn(async (sql: string, params: any[] = []) => {
    calls.push({ sql, params });
    if (/GROUP BY ir\.provider_id/.test(sql)) return { rows: rowsByKind.providers ?? [] };
    if (/SELECT DISTINCT ir\.tournament_id/.test(sql)) return { rows: rowsByKind.ingested ?? [] };
    if (/ir\.provider_name, ir\.policy_name/.test(sql)) return { rows: rowsByKind.meta ?? [] };
    if (/FROM tournament_records/.test(sql)) return { rows: rowsByKind.tournaments ?? [] };
    if (/FROM point_awards/.test(sql)) return { rows: rowsByKind.accumulators ?? [] };
    return { rows: [] };
  });
  return { pool: { query } as any, calls, query };
}

describe('BundleService.build', () => {
  it('scopes every query to the provider and echoes provider + policy from the data', async () => {
    const { pool, calls } = mockPool({
      meta: [{ provider_id: 'ACME', provider_name: 'Acme Open', policy_name: 'BASIC', policy_version: '1.0' }],
      tournaments: [{ id: 'T-1', name: 'Coastal Open', endDate: '2026-06-01' }],
      accumulators: [
        { person_id: 'p1', tournament_id: 'T-1', points: '100', family: 'Alpha', given: 'Ann', sex: 'FEMALE' },
        { person_id: 'p2', tournament_id: 'T-1', points: '80', family: 'Beta', given: 'Bob', sex: 'MALE' },
      ],
    });
    const service = new BundleService(pool);

    const bundle = await service.build('ACME');

    expect(bundle.provider).toEqual({ name: 'Acme Open', abbreviation: 'ACME' });
    expect(bundle.policy.name).toBe('BASIC');
    expect(bundle.rankings.men.entries[0]).toEqual(
      expect.objectContaining({ personId: 'p2', totalPoints: 80, rank: 1 }),
    );
    expect(bundle.rankings.women.entries[0]).toEqual(
      expect.objectContaining({ personId: 'p1', totalPoints: 100, rank: 1 }),
    );

    // Every scoped query carries the abbreviation as a bound parameter.
    const scopedQueries = calls.filter((c) => /ir\.provider_id = \$/.test(c.sql));
    expect(scopedQueries).toHaveLength(3); // meta + tournaments + accumulators
    for (const call of scopedQueries) expect(call.params).toContain('ACME');
  });

  it('falls back to the abbreviation as the label when the provider has no runs yet', async () => {
    const { pool } = mockPool({ meta: [], tournaments: [], accumulators: [] });
    const service = new BundleService(pool);

    const bundle = await service.build('NEWCO');

    expect(bundle.provider).toEqual({ name: 'NEWCO', abbreviation: 'NEWCO' });
    expect(bundle.rankings.men.entries).toEqual([]);
    expect(bundle.rankings.women.entries).toEqual([]);
  });

  it('runs unscoped (no provider filter) when no provider is given', async () => {
    const { pool, calls } = mockPool({
      meta: [{ provider_id: 'ACME', provider_name: 'Acme Open', policy_name: 'BASIC', policy_version: '1.0' }],
    });
    const service = new BundleService(pool);

    await service.build();

    expect(calls.some((c) => /ir\.provider_id = \$/.test(c.sql))).toBe(false);
  });
});

describe('BundleService.listProviders', () => {
  it('returns the distinct active providers', async () => {
    const { pool } = mockPool({
      providers: [
        { abbreviation: 'ACME', name: 'Acme Open' },
        { abbreviation: 'BETA', name: 'Tennis Europe' },
      ],
    });
    const service = new BundleService(pool);

    const providers = await service.listProviders();

    expect(providers).toEqual([
      { abbreviation: 'ACME', name: 'Acme Open' },
      { abbreviation: 'BETA', name: 'Tennis Europe' },
    ]);
  });
});

describe('BundleService.listIngestedTournamentIds', () => {
  it('returns the distinct tournamentIds and scopes to the provider', async () => {
    const { pool, calls } = mockPool({
      ingested: [{ tournament_id: 'T-1' }, { tournament_id: 'T-2' }],
    });
    const service = new BundleService(pool);

    const ids = await service.listIngestedTournamentIds('ACME');

    expect(ids).toEqual(['T-1', 'T-2']);
    const scoped = calls.filter((c) => /SELECT DISTINCT ir\.tournament_id/.test(c.sql));
    expect(scoped).toHaveLength(1);
    expect(scoped[0].params).toContain('ACME');
  });

  it('runs unscoped (no provider filter) when no provider is given', async () => {
    const { pool, calls } = mockPool({ ingested: [] });
    const service = new BundleService(pool);

    const ids = await service.listIngestedTournamentIds();

    expect(ids).toEqual([]);
    const scan = calls.find((c) => /SELECT DISTINCT ir\.tournament_id/.test(c.sql));
    // Says the thing directly. This used to assert `params` was EMPTY, which
    // stood in for "no provider predicate" only for as long as the query bound
    // nothing else — it now binds the row cap, and an empty-params assertion
    // would have had to be relaxed rather than corrected.
    expect(scan?.sql).not.toMatch(/ir\.provider_id = \$/);
    expect(scan?.params).toEqual([MAX_INGESTED_TOURNAMENT_ROWS + 1]);
  });
});

describe('BundleService.build — the public read is bounded (architectural standard A7)', () => {
  // `GET /rankings/bundle` reaches this service anonymously through CFS's
  // rankings proxy (`@All('*splat')` + `@Public()`). Before this change the
  // award scan carried no date window and no LIMIT, so one unauthenticated
  // request read every `point_awards` row a provider had ever recorded.

  /** The awards query, located by the table it reads rather than by call order. */
  const awardScan = (calls: { sql: string; params: any[] }[]) => calls.find((c) => /FROM point_awards/.test(c.sql));

  const tournamentScan = (calls: { sql: string; params: any[] }[]) =>
    calls.find((c) => /FROM tournament_records/.test(c.sql));

  it('confines the award scan to the policy rolling window, and publishes the window it used', async () => {
    const { pool, calls } = mockPool({
      meta: [{ provider_id: 'ACME', provider_name: 'Acme Open', policy_name: 'BASIC', policy_version: '1.0' }],
    });
    const service = new BundleService(pool);

    const bundle = await service.build('ACME');

    // The run recorded no window (a policy that declares none, or a run from before migration 0020), so the
    // default applies: the same window the aggregator uses for it.

    const scan = awardScan(calls);
    expect(scan?.sql).toMatch(/pa\.end_date >= \$1/);
    expect(scan?.sql).toMatch(/pa\.end_date <= \$2/);
    expect(scan?.params.slice(0, 2)).toEqual([bundle.window.from, bundle.window.to]);

    expect(bundle.window.rollingPeriodDays).toBe(DEFAULT_ROLLING_PERIOD_DAYS);
    expect(bundle.window.to).toBe(bundle.asOfDate);
    const spanDays =
      (Date.parse(`${bundle.window.to}T00:00:00Z`) - Date.parse(`${bundle.window.from}T00:00:00Z`)) / 86_400_000;
    expect(spanDays).toBe(DEFAULT_ROLLING_PERIOD_DAYS);
  });

  it('widens the window when the policy declares a longer rolling period', async () => {
    const { pool } = mockPool({
      // the window the scoring policy declared, as the ingestion run recorded it
      meta: [
        {
          provider_id: 'ACME',
          provider_name: 'Acme Open',
          policy_name: 'LONG',
          policy_version: '2.0',
          rolling_period_days: 730,
        },
      ],
    });
    const service = new BundleService(pool);

    const bundle = await service.build('ACME');

    expect(bundle.window.rollingPeriodDays).toBe(730);
    const spanDays =
      (Date.parse(`${bundle.window.to}T00:00:00Z`) - Date.parse(`${bundle.window.from}T00:00:00Z`)) / 86_400_000;
    expect(spanDays).toBe(730);
  });

  it('caps every query a bundle request issues', async () => {
    const { pool, calls } = mockPool({
      meta: [{ provider_id: 'ACME', provider_name: 'Acme Open', policy_name: 'BASIC', policy_version: '1.0' }],
    });
    const service = new BundleService(pool);

    await service.build('ACME');

    // Not "the ones I remembered to fix" — every statement the request emits.
    const issued = calls.filter((c) => /FROM (point_awards|tournament_records)/.test(c.sql));
    expect(issued).toHaveLength(2);
    for (const call of issued) expect(call.sql).toMatch(/LIMIT \$\d+/);

    // One row PAST the cap, so a full page is distinguishable from a truncation.
    const lastParam = (call?: { params: any[] }) => (call ? call.params[call.params.length - 1] : undefined);
    expect(lastParam(awardScan(calls))).toBe(MAX_BUNDLE_AWARD_ROWS + 1);
    expect(lastParam(tournamentScan(calls))).toBe(MAX_BUNDLE_TOURNAMENT_ROWS + 1);
  });

  it('REFUSES a bundle whose award scan exceeds the cap rather than publishing a truncated one', async () => {
    // A rank is a function of the whole award set, so serving the prefix would
    // publish positions nobody holds while looking like a normal 200.
    const award = { person_id: 'p1', tournament_id: 'T-1', points: '10', family: 'A', given: 'B', sex: 'MALE' };
    const { pool } = mockPool({
      meta: [{ provider_id: 'ACME', provider_name: 'Acme Open', policy_name: 'BASIC', policy_version: '1.0' }],
      // Shared references: the guard runs before anything reads a row, and
      // 100,001 distinct objects would cost megabytes to prove the same thing.
      accumulators: Array.from({ length: MAX_BUNDLE_AWARD_ROWS + 1 }, () => award),
    });
    const service = new BundleService(pool);

    await expect(service.build('ACME')).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(service.build('ACME')).rejects.toThrow(/point_awards/);
  });

  it('REFUSES a bundle whose tournament scan exceeds the cap', async () => {
    const tournament = { id: 'T-1', name: 'Coastal Open', endDate: '2026-06-01' };
    const { pool } = mockPool({
      meta: [{ provider_id: 'ACME', provider_name: 'Acme Open', policy_name: 'BASIC', policy_version: '1.0' }],
      tournaments: Array.from({ length: MAX_BUNDLE_TOURNAMENT_ROWS + 1 }, () => tournament),
    });
    const service = new BundleService(pool);

    await expect(service.build('ACME')).rejects.toBeInstanceOf(ServiceUnavailableException);
  });

  it('serves a bundle sitting exactly ON the cap — the refusal is > cap, not >= cap', async () => {
    const tournament = { id: 'T-1', name: 'Coastal Open', endDate: '2026-06-01' };
    const { pool } = mockPool({
      meta: [{ provider_id: 'ACME', provider_name: 'Acme Open', policy_name: 'BASIC', policy_version: '1.0' }],
      tournaments: Array.from({ length: MAX_BUNDLE_TOURNAMENT_ROWS }, () => tournament),
    });
    const service = new BundleService(pool);

    await expect(service.build('ACME')).resolves.toBeDefined();
  });
});

describe('BundleService.listIngestedTournamentIds — the last unbounded route on this controller', () => {
  // `GET /rankings/ingested` is on the same `@Public()` controller as the
  // bundle. #98 left it open ON PURPOSE and said so: a LIMIT on a
  // `SELECT DISTINCT` bounds the payload and NOT the scan, because the
  // aggregate has to see every row before it can emit the first. Half-fixing it
  // would have made it LOOK bounded. Migration 0015's
  // `ingestion_runs (provider_id, tournament_id) WHERE superseded_by IS NULL`
  // is the half that bounds the work; this is the half that bounds the response.

  it('caps the response and reads one row past the cap', async () => {
    const { pool, calls } = mockPool({ ingested: [{ tournament_id: 'T-1' }] });
    const service = new BundleService(pool);

    await service.listIngestedTournamentIds('ACME');

    const scan = calls.find((c) => /SELECT DISTINCT ir\.tournament_id/.test(c.sql));
    expect(scan?.sql).toMatch(/LIMIT \$\d+/);
    expect(scan?.params[scan.params.length - 1]).toBe(MAX_INGESTED_TOURNAMENT_ROWS + 1);
    // The provider is still bound, and still before the limit — an off-by-one
    // in the parameter numbering would scope the query to the cap.
    expect(scan?.params[0]).toBe('ACME');
  });

  it('REFUSES rather than returning a short list', async () => {
    // The failure mode here is not a wrong ranking, it is wasted work: CFS
    // diffs this list against a provider's calendar to find never-ingested
    // tournaments. A silently short list does not look like an error, it looks
    // like MORE unprocessed tournaments than there are, and the bulk-republish
    // action re-ingests work already done.
    const row = { tournament_id: 'T-1' };
    const { pool } = mockPool({
      ingested: Array.from({ length: MAX_INGESTED_TOURNAMENT_ROWS + 1 }, () => row),
    });
    const service = new BundleService(pool);

    await expect(service.listIngestedTournamentIds('ACME')).rejects.toBeInstanceOf(ServiceUnavailableException);
    await expect(service.listIngestedTournamentIds('ACME')).rejects.toThrow(/ingestion_runs/);
  });

  it('serves a list sitting exactly ON the cap', async () => {
    const row = { tournament_id: 'T-1' };
    const { pool } = mockPool({ ingested: Array.from({ length: MAX_INGESTED_TOURNAMENT_ROWS }, () => row) });
    const service = new BundleService(pool);

    await expect(service.listIngestedTournamentIds('ACME')).resolves.toHaveLength(MAX_INGESTED_TOURNAMENT_ROWS);
  });
});
