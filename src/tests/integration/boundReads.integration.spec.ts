// Migration 0015 — the indexes that finish bounding the `@Public()` rankings
// controller, asserted as PLANS rather than as SQL text.
//
// #98 bounded what the bundle materialises: the rows crossing the wire, the
// accumulator map, the JSON the CFS proxy buffers on the mutation server's
// heap. That is the harm architectural standard A7 names, and it is closed. It
// did not bound the pages Postgres reads, and its own comment said so. This is
// the other half, and the only honest way to test it is to ask the planner —
// an index that exists and is never chosen has cost writes and bought nothing.
//
// `EXPLAIN` on an empty table is worthless: Postgres seq-scans anything small
// because a seq scan IS cheaper there. So each test seeds enough rows for the
// choice to be real, then ANALYZEs, exactly as `readPath.integration.spec.ts`
// does for migration 0011.

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'crypto';

import { createScratchDatabase, Scratch } from './harness';

interface PlanSummary {
  /** The plan as JSON text, for naming assertions. */
  json: string;
  /** Pages the plan actually touched — `shared hit` + `shared read`, whole tree. */
  buffers: number;
  /** Rows the plan actually returned, so a vacuous comparison cannot pass. */
  rows: number;
}

/**
 * `EXPLAIN (ANALYZE, BUFFERS)`, summarised.
 *
 * BUFFERS IS THE MEASUREMENT, not cost and not time. Pages touched is precisely
 * what architectural standard A7 is about — the planner's cost ESTIMATE prices
 * a bitmap heap scan's sequential reads cheaply, so it puts the two plans below
 * within 1.9x of each other while they actually differ by ~25x in pages. Time
 * would vary with the machine. Buffers is the thing that grows with the table
 * and does not depend on who is running the test.
 *
 * Accepts a pool or a client, so the control can run inside a transaction that
 * drops an index and rolls back.
 */
type Explainer = { query: (sql: string, params: unknown[]) => Promise<{ rows: any[] }> };

async function explain(executor: Explainer, sql: string, params: unknown[]): Promise<PlanSummary> {
  const { rows } = await executor.query(`EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`, params);
  const plan = rows[0]['QUERY PLAN'][0].Plan;
  let buffers = 0;
  const walk = (node: any) => {
    buffers += (node['Shared Hit Blocks'] ?? 0) + (node['Shared Read Blocks'] ?? 0);
    for (const child of node.Plans ?? []) walk(child);
  };
  walk(plan);
  return { json: JSON.stringify(rows[0]['QUERY PLAN']), buffers, rows: plan['Actual Rows'] ?? 0 };
}

const SMALL_PROVIDER = 'ALPHA';
const PROVIDERS: { id: string; runs: number; awardsPerRun: number }[] = [
  { id: SMALL_PROVIDER, runs: 20, awardsPerRun: 10 },
  { id: 'BRAVO', runs: 600, awardsPerRun: 100 },
  { id: 'CHARLIE', runs: 600, awardsPerRun: 100 },
];

describe('migration 0015 — the public read path is bounded by indexes, not just by LIMITs', () => {
  let scratch: Scratch;
  const runIds: string[] = [];

  beforeAll(async () => {
    scratch = await createScratchDatabase('boundreads');

    // 1,220 ingestion runs and ~120,200 awards, spread over three years of end
    // dates. The volume matters: the whole question is which plan is cheaper,
    // and on a small table every plan is cheap.
    for (const provider of PROVIDERS) {
      const ids = Array.from({ length: provider.runs }, () => randomUUID());
      runIds.push(...ids);
      await scratch.pool.query(
        `INSERT INTO ingestion_runs (ingestion_run_id, tournament_id, source, policy_name, policy_version, provider_id)
         SELECT id, 'T-' || $2 || '-' || ord, 'harness', 'HARNESS', '1.0.0', $2
           FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, ord)`,
        [ids, provider.id],
      );
      await scratch.pool.query(
        `INSERT INTO point_awards (
           award_id, ingestion_run_id, person_id, tournament_id, draw_id, event_type,
           points, range_accessor, end_date, policy_name, policy_version
         )
         SELECT gen_random_uuid(), id, 'p-' || ((ord * 7 + n) % 900), 'T-' || $2 || '-' || ord, 'D-1', 'SINGLES',
                100, 'winner', DATE '2024-01-01' + (((ord * 37 + n * 13) % 1095)::int), 'HARNESS', '1.0.0'
           FROM unnest($1::uuid[]) WITH ORDINALITY AS t(id, ord),
                generate_series(1, $3::int) AS n`,
        [ids, provider.id, provider.awardsPerRun],
      );
    }
    await scratch.pool.query('ANALYZE ingestion_runs');
    await scratch.pool.query('ANALYZE point_awards');
  }, 120000);

  afterAll(async () => {
    await scratch?.drop();
  });

  it('creates both indexes and drops the prefix the provider one supersedes', async () => {
    const { rows } = await scratch.pool.query(`SELECT indexname FROM pg_indexes WHERE schemaname = 'public'`);
    const names = rows.map((row: any) => row.indexname);

    expect(names).toContain('point_awards_run_end_date');
    expect(names).toContain('ingestion_runs_provider_tournament_active');

    // A strict prefix of the new one — `provider_id` still leads, so every
    // lookup 0009's index served this one serves. Keeping both would pay for
    // two indexes to answer one question.
    expect(names).not.toContain('ingestion_runs_provider_active');
  });

  it('answers GET /rankings/ingested from the index, without touching the table', async () => {
    // The last unbounded query on this controller. #98 left it open on purpose:
    // a LIMIT on a `SELECT DISTINCT` bounds the payload and NOT the scan,
    // because the aggregate has to see every row before emitting the first —
    // it would have LOOKED bounded without being bounded.
    const { rows } = await scratch.pool.query(
      `EXPLAIN (FORMAT JSON)
       SELECT DISTINCT ir.tournament_id
         FROM ingestion_runs ir
        WHERE ir.superseded_by IS NULL
          AND ir.tournament_id IS NOT NULL
          AND ir.provider_id = $1
        LIMIT 5001`,
      [SMALL_PROVIDER],
    );
    const plan = JSON.stringify(rows[0]['QUERY PLAN']);

    expect(plan).toContain('ingestion_runs_provider_tournament_active');
    // One provider's slice, already in tournament_id order, so the DISTINCT is
    // an adjacent-duplicate skip rather than a hash over the whole table.
    expect(plan).not.toContain('"Relation Name":"ingestion_runs","Alias":"ir","Node Type":"Seq Scan"');
    expect(plan).not.toContain('"Node Type":"Seq Scan"');
  });

  it('drives the provider-scoped bundle award scan from the index, window and all', async () => {
    // `point_awards_lookup` (0003) leads with policy_name/policy_version, which
    // this query does not filter on, and a FOREIGN KEY creates no index — so
    // before 0015 the provider join had to hash a full scan of point_awards.
    const { rows } = await scratch.pool.query(
      `EXPLAIN (FORMAT JSON)
       SELECT pa.person_id, pa.tournament_id, pa.points::text AS points
         FROM point_awards pa
         JOIN ingestion_runs ir ON ir.ingestion_run_id = pa.ingestion_run_id
        WHERE ir.superseded_by IS NULL
          AND pa.end_date >= $1
          AND pa.end_date <= $2
          AND ir.provider_id = $3
        LIMIT 100001`,
      ['2026-01-01', '2026-12-31', SMALL_PROVIDER],
    );
    const plan = JSON.stringify(rows[0]['QUERY PLAN']);

    expect(plan).toContain('point_awards_run_end_date');
    // The window is applied INSIDE the index, not as a filter on fetched rows —
    // which is the difference between reading one provider's slice of one year
    // and reading the table.
    expect(plan).not.toContain('"Relation Name":"point_awards","Node Type":"Seq Scan"');
  });

  it('CONTROL — without the index the same scan reads a year of EVERY provider to find one', async () => {
    // Without a control, "the plan names the index" cannot be told apart from
    // "the planner would have picked something cheap anyway".
    //
    // The fallback is NOT a sequential scan of the heap, and that is worth
    // recording rather than asserting away: Postgres bitmap-scans the WHOLE of
    // `point_awards_authority` (0007, `points_authority, end_date DESC`) to
    // apply a condition on its non-leading `end_date`. Cheaper than the heap,
    // still proportional to the table — and the estimate below says it expects
    // to touch ~39,000 award rows to return ~640. At the modelled ~160M
    // rows/year that ratio is the whole problem, because the rolling window is
    // a YEAR and the table grows a year at a time: the window is not selective,
    // the PROVIDER is.
    //
    // Dropped inside a transaction and rolled back, so the schema the tests
    // above assert is untouched.
    const scan = `SELECT pa.person_id
                    FROM point_awards pa
                    JOIN ingestion_runs ir ON ir.ingestion_run_id = pa.ingestion_run_id
                   WHERE ir.superseded_by IS NULL
                     AND pa.end_date >= $1
                     AND pa.end_date <= $2
                     AND ir.provider_id = $3
                   LIMIT 100001`;
    const args = ['2026-01-01', '2026-12-31', SMALL_PROVIDER];

    const withIndex = await explain(scratch.pool, scan, args);

    const client = await scratch.pool.connect();
    let withoutIndex: PlanSummary;
    try {
      await client.query('BEGIN');
      await client.query('DROP INDEX point_awards_run_end_date');
      withoutIndex = await explain(client, scan, args);
    } finally {
      await client.query('ROLLBACK').catch(() => undefined);
      client.release();
    }

    expect(withIndex.json).toContain('point_awards_run_end_date');
    expect(withoutIndex.json).not.toContain('point_awards_run_end_date');

    // NOT VACUOUS: both plans return the same real rows. A window that matched
    // nothing would make the page comparison meaningless — and did, on the first
    // version of this seed, where every one of the small provider's awards
    // landed in 2024.
    expect(withIndex.rows).toBeGreaterThan(0);
    expect(withoutIndex.rows).toBe(withIndex.rows);

    // The measurement. A ratio rather than an absolute so it does not depend on
    // this machine or this seed size; measured ~25x here, and it widens with
    // the table because the fallback is proportional to the table while the
    // indexed plan is proportional to the answer.
    expect(withoutIndex.buffers).toBeGreaterThan(withIndex.buffers * 5);
  }, 60000);
});
