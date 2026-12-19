/**
 * BundleService — assembles the ranking bundle from point_awards +
 * persons_observed + tournament_records, in-process, so it can serve live
 * data through the proxy.
 *
 * Splits men's / women's via persons_observed.sex. Tournament names
 * come from tournament_records.data->>'tournamentName' (the full CODES
 * record is kept by the IngestService for reprocessing).
 *
 * BOUNDED, and it has to be. `GET /rankings/bundle` is reachable
 * anonymously from courthive-public through the CFS rankings proxy
 * (`rankings-proxy.controller.ts` is `@All('*splat')` + `@Public()`), so
 * every query below runs on an unauthenticated read path — architectural
 * standard A7. The award scan in particular used to carry no date window
 * and no LIMIT: one anonymous request read every `point_awards` row a
 * provider had ever recorded, against a table modelled to reach ~160M
 * rows/year. It now runs inside the policy's own rolling window, and each
 * query carries a hard row cap it refuses to exceed. See
 * `common/awardWindow.ts`.
 *
 * The earlier note here said "no pagination required at this scale". That
 * was true of the data and irrelevant to the risk: the bound has to be a
 * property of the QUERY, not of how much has been ingested so far.
 */

import { Inject, Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { Pool } from 'pg';

import { AwardWindow, DEFAULT_ROLLING_PERIOD_DAYS, computeAwardWindow } from '../../common/awardWindow';
import { POSTGRES_POOL } from '../../config/postgres-pool';
import { utcDay } from '../../common/calendarDate';

/**
 * The most award rows one bundle request may read, and the most tournament
 * rows. Both are BACKSTOPS behind the real bound rather than the bound
 * itself — the rolling window is what keeps the award scan proportionate,
 * and one row per ingested tournament is a fundamentally slower-growing
 * thing than one row per player-result.
 *
 * A cap on THIS query cannot be a silent truncation. Every rank in the
 * bundle is a function of the whole award set, so a `LIMIT` that quietly
 * dropped rows would not return a smaller bundle, it would return a WRONG
 * one — someone else's rank, published as fact, with nothing to say so.
 * So the caps are enforced by reading one row past them and refusing:
 * fail-closed, per architectural standard A3.
 *
 * Sized for headroom rather than for today. The live ACME bundle
 * (measured 2026-09-07) is 18 tournaments and 1,805 contributing results.
 * A provider that outgrows these numbers has outgrown the bundle itself —
 * the generated snapshot routes are the paged surface for a list that big,
 * and the refusal message says so.
 */
export const MAX_BUNDLE_AWARD_ROWS = 100_000;
export const MAX_BUNDLE_TOURNAMENT_ROWS = 5_000;

/**
 * The cap on `GET /rankings/ingested`, which is on the same `@Public()`
 * controller and was the last query here with no bound at all.
 *
 * It is one id per tournament a provider has ever had ingested, so it shares
 * the tournament cap's shape and its number. What is different is that a LIMIT
 * alone would have been a LIE here: the query is a `SELECT DISTINCT`, and an
 * aggregate has to see every row before it can emit the first one, so the LIMIT
 * bounds the payload and not the work. That is why #98 left this route open
 * rather than half-closing it. Migration 0015's
 * `ingestion_runs (provider_id, tournament_id) WHERE superseded_by IS NULL`
 * is the half that bounds the work; this is the half that bounds the response.
 *
 * Refuses rather than truncating, for a different reason than the bundle's:
 * CFS diffs this list against a provider's calendar to find the tournaments it
 * has never ingested. A silently short list would not look like an error, it
 * would look like MORE unprocessed tournaments than there are, and the
 * bulk-republish action would re-ingest work already done.
 */
export const MAX_INGESTED_TOURNAMENT_ROWS = 5_000;

interface TournamentBreakdownEntry {
  tournamentId: string;
  name: string;
  endDate: string;
  points: number;
}

interface BundleEntry {
  rank: number;
  personId: string;
  name: string;
  totalPoints: number;
  contributingResults: number;
  tournaments: TournamentBreakdownEntry[];
}

export interface RankingsBundle {
  provider: { name: string; abbreviation: string };
  policy: { name: string; version: string; source: string };
  asOfDate: string;
  /**
   * The end-date span the awards below were drawn from — the policy's own
   * rolling period, ending at `asOfDate`. Published rather than kept
   * private because a total is meaningless without the window it totals:
   * a reader comparing this bundle against a player's full history needs
   * to know which results were in scope.
   */
  window: { from: string; to: string; rollingPeriodDays: number };
  generatedAt: string;
  tournaments: { id: string; name: string; endDate: string }[];
  rankings: {
    men: { gender: string; entries: BundleEntry[] };
    women: { gender: string; entries: BundleEntry[] };
  };
}

interface PersonAccumulator {
  personId: string;
  family: string;
  given: string;
  sex: string;
  totalPoints: number;
  contributingResults: number;
  perTournament: Map<string, number>;
}

@Injectable()
export class BundleService {
  private readonly logger = new Logger(BundleService.name);

  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  /**
   * Assemble the ranking bundle. When `provider` (an organisation
   * abbreviation, e.g. 'ACME') is given, every query is scoped to that
   * provider's active ingestion runs; the provider label and ranking-points
   * policy are read back from the data rather than hard-coded. When omitted,
   * the bundle spans all providers — a transitional fallback for the legacy
   * no-param consumers; new consumers always pass ?provider.
   */
  async build(provider?: string): Promise<RankingsBundle> {
    const meta = await this.fetchProviderMeta(provider);

    // "Today" in UTC, and that is a CHOICE rather than an accident: this value
    // is WRITTEN into a published bundle, so a federation east or west of UTC
    // gets a bundle stamped with a day its own calendar disagrees with near
    // midnight. Making it a federation-local day needs a timezone on the
    // policy, which does not exist yet — until it does, UTC is at least uniform
    // and stated. See the project tracker § calendar-day intents.
    const asOfDate = utcDay(new Date());

    // The bound. The award window the scoring policy declared, as the ingestion
    // run recorded it (migration 0020), so the bundle counts the results a
    // generated snapshot for that policy would count — and so a policy that
    // widens its rolling period widens this too. A run scored by a policy that
    // declared no window, and every run from before 0020, has none recorded:
    // the default applies, which is what the aggregator uses for them.
    const rollingPeriodDays = meta.rollingPeriodDays ?? DEFAULT_ROLLING_PERIOD_DAYS;
    // Named `awardWindow`, not `window`: a local called `window` shadows a
    // global that exists in half the runtimes this code could be read in, and
    // the JSON field below is the only place the short name belongs.
    const awardWindow = computeAwardWindow(asOfDate, rollingPeriodDays);

    const tournaments = await this.fetchTournaments(provider);
    const tournamentsById = new Map(tournaments.map((t) => [t.id, t]));
    const accumulators = await this.fetchAccumulators(provider, awardWindow);

    return {
      provider: { name: meta.name, abbreviation: meta.abbreviation },
      policy: {
        name: meta.policyName,
        version: meta.policyVersion,
        // The computing engine; the specific policy is carried by name +
        // version above. (Avoids mashing the human policy name into a
        // constant-style token, which read awkwardly for non-BASIC names.)
        source: 'competition-factory',
      },
      asOfDate,
      window: { ...awardWindow, rollingPeriodDays },
      generatedAt: new Date().toISOString(),
      tournaments,
      rankings: {
        men: { gender: 'MALE', entries: this.shapeList(accumulators, 'MALE', tournamentsById) },
        women: { gender: 'FEMALE', entries: this.shapeList(accumulators, 'FEMALE', tournamentsById) },
      },
    };
  }

  /**
   * List every provider that has an active ingestion run — powers the
   * public rankings landing page and TMX's "does this provider have
   * rankings?" gate. Providers with only superseded runs are excluded.
   */
  async listProviders(): Promise<{ abbreviation: string; name: string }[]> {
    const res = await this.pool.query<{ abbreviation: string; name: string }>(
      `SELECT ir.provider_id AS abbreviation,
              COALESCE(MAX(ir.provider_name), ir.provider_id) AS name
         FROM ingestion_runs ir
         WHERE ir.superseded_by IS NULL
           AND ir.provider_id IS NOT NULL
         GROUP BY ir.provider_id
         ORDER BY name`,
    );
    return res.rows;
  }

  /**
   * List the tournamentIds a provider currently has an active (non-superseded)
   * ingestion run for. CFS diffs this against a provider's calendar to find the
   * "unprocessed" tournaments (never ingested) for its bulk-republish action.
   * Scoped to the provider abbreviation; unscoped spans all providers (a
   * transitional fallback — new callers always pass ?provider).
   */
  async listIngestedTournamentIds(provider?: string): Promise<string[]> {
    const params: any[] = [];
    let providerFilter = '';
    if (provider) {
      params.push(provider);
      providerFilter = ` AND ir.provider_id = $${params.length}`;
    }
    params.push(MAX_INGESTED_TOURNAMENT_ROWS + 1);
    const res = await this.pool.query<{ tournament_id: string }>(
      `SELECT DISTINCT ir.tournament_id
         FROM ingestion_runs ir
         WHERE ir.superseded_by IS NULL
           AND ir.tournament_id IS NOT NULL${providerFilter}
         LIMIT $${params.length}`,
      params,
    );
    this.refuseOversizedScan(res.rows.length, MAX_INGESTED_TOURNAMENT_ROWS, 'ingestion_runs', provider);
    return res.rows.map((r) => r.tournament_id);
  }

  /**
   * Read the provider label + active ranking-points policy for the scope.
   * Uses the most recent active run (for the provider, or overall when
   * unscoped). Falls back to the abbreviation as the label when a provider
   * has no rows yet, so an empty-but-valid bundle is still returned.
   */
  private async fetchProviderMeta(provider?: string): Promise<{
    abbreviation: string;
    name: string;
    policyName: string;
    policyVersion: string;
    rollingPeriodDays: number | null;
  }> {
    const params: any[] = [];
    let providerFilter = '';
    if (provider) {
      params.push(provider);
      providerFilter = ` AND ir.provider_id = $${params.length}`;
    }
    const res = await this.pool.query<{
      provider_id: string | null;
      provider_name: string | null;
      policy_name: string;
      policy_version: string;
      rolling_period_days: number | null;
    }>(
      `SELECT ir.provider_id, ir.provider_name, ir.policy_name, ir.policy_version, ir.rolling_period_days
         FROM ingestion_runs ir
         WHERE ir.superseded_by IS NULL${providerFilter}
         ORDER BY ir.ingested_at DESC
         LIMIT 1`,
      params,
    );
    const row = res.rows[0];
    const abbreviation = provider ?? row?.provider_id ?? 'ALL';
    return {
      abbreviation,
      name: row?.provider_name ?? abbreviation,
      policyName: row?.policy_name ?? 'BASIC',
      policyVersion: row?.policy_version ?? '1.0',
      rollingPeriodDays: row?.rolling_period_days ?? null,
    };
  }

  /**
   * The tournaments the bundle names, newest first.
   *
   * CAPPED, NOT WINDOWED, and the asymmetry with the award scan is deliberate.
   * This list is also the name lookup for every award's `tournamentId`, and an
   * award's `end_date` is the EVENT's end date where one is present
   * (`IngestService`: `award.endDate ?? tournamentRecord.endDate`), so a
   * tournament straddling the window's upper edge can own an award inside it.
   * Windowing here would drop the name and the bundle would render a bare id.
   * A row per ingested tournament also grows a hundredfold slower than a row
   * per player-result, which is what makes a plain cap sufficient here and not
   * sufficient there.
   */
  private async fetchTournaments(provider?: string): Promise<RankingsBundle['tournaments']> {
    // Column is `record` (JSONB of the full CODES tournament). Active runs
    // filter via the ingestion_runs.superseded_by join — see
    // TournamentRecordRepository for the canonical query shape.
    const params: any[] = [];
    let providerFilter = '';
    if (provider) {
      params.push(provider);
      providerFilter = ` AND ir.provider_id = $${params.length}`;
    }
    params.push(MAX_BUNDLE_TOURNAMENT_ROWS + 1);
    const res = await this.pool.query<{ id: string; name: string; endDate: string }>(
      `SELECT tr.tournament_id AS "id",
              COALESCE(tr.record->>'tournamentName', tr.tournament_id) AS "name",
              COALESCE(tr.record->>'endDate', tr.end_date::text, '') AS "endDate"
         FROM tournament_records tr
         JOIN ingestion_runs ir USING (ingestion_run_id)
         WHERE ir.superseded_by IS NULL${providerFilter}
         ORDER BY "endDate" DESC NULLS LAST
         LIMIT $${params.length}`,
      params,
    );
    this.refuseOversizedScan(res.rows.length, MAX_BUNDLE_TOURNAMENT_ROWS, 'tournament_records', provider);
    return res.rows;
  }

  /**
   * The award scan, and the one A7 was actually about.
   *
   * THE WINDOW IS THE BOUND. `pa.end_date BETWEEN from AND to` is the same
   * predicate `AggregateService` applies when it generates a snapshot under
   * this policy — both call `computeAwardWindow` — so the rows this service
   * materialises are proportional to a rolling period rather than to
   * everything ever ingested, and the bundle stops disagreeing with the
   * generated list about which results count.
   *
   * WHAT IT BOUNDS, precisely: the result set, and therefore the rows crossing
   * the wire, the accumulator map built below, and the JSON the CFS proxy
   * buffers on the mutation server's heap. That is the harm A7 names.
   *
   * WHAT IT DOES NOT BOUND, and is worth stating rather than implying: the
   * pages Postgres reads. `point_awards` has no standalone `end_date` index —
   * `point_awards_lookup` (migration 0003) leads with `policy_name,
   * policy_version`, which this query does not filter on — so on a sparse
   * corpus the server can still walk the table to find the window. That is a
   * server-side I/O cost, not an unbounded transfer, and the fix is an index
   * rather than a query change. Deferred deliberately: migration numbers are
   * reserved in RANKING_LISTS_SCALE_AND_IDENTITY.md so parallel sessions do
   * not collide, and taking one unreserved for an index that today would sit
   * on ~1,000 rows is the wrong trade.
   *
   * The cap is the backstop, and it REFUSES rather than truncating: see
   * MAX_BUNDLE_AWARD_ROWS.
   */
  private async fetchAccumulators(
    provider: string | undefined,
    awardWindow: AwardWindow,
  ): Promise<PersonAccumulator[]> {
    // Join ingestion_runs so awards can be scoped by provider AND filtered to
    // active (non-superseded) runs — the latter matches fetchTournaments and
    // excludes stale awards a re-ingest replaced.
    const params: any[] = [awardWindow.from, awardWindow.to];
    let providerFilter = '';
    if (provider) {
      params.push(provider);
      providerFilter = ` AND ir.provider_id = $${params.length}`;
    }
    params.push(MAX_BUNDLE_AWARD_ROWS + 1);
    const res = await this.pool.query<{
      person_id: string;
      tournament_id: string;
      points: string;
      family: string | null;
      given: string | null;
      sex: string | null;
    }>(
      `SELECT pa.person_id,
              pa.tournament_id,
              pa.points::text AS points,
              po.standard_family_name AS family,
              po.standard_given_name AS given,
              po.sex AS sex
         FROM point_awards pa
         JOIN ingestion_runs ir ON ir.ingestion_run_id = pa.ingestion_run_id
         LEFT JOIN persons_observed po ON po.person_id = pa.person_id
         WHERE ir.superseded_by IS NULL
           AND pa.end_date >= $1
           AND pa.end_date <= $2${providerFilter}
         LIMIT $${params.length}`,
      params,
    );
    this.refuseOversizedScan(res.rows.length, MAX_BUNDLE_AWARD_ROWS, 'point_awards', provider);
    const byPerson = new Map<string, PersonAccumulator>();
    for (const row of res.rows) {
      let p = byPerson.get(row.person_id);
      if (!p) {
        p = {
          personId: row.person_id,
          family: row.family ?? '',
          given: row.given ?? '',
          sex: row.sex ?? 'UNKNOWN',
          totalPoints: 0,
          contributingResults: 0,
          perTournament: new Map(),
        };
        byPerson.set(row.person_id, p);
      }
      const pts = Number(row.points) || 0;
      p.totalPoints += pts;
      p.contributingResults += 1;
      p.perTournament.set(row.tournament_id, (p.perTournament.get(row.tournament_id) ?? 0) + pts);
    }
    return [...byPerson.values()];
  }

  /**
   * Turn a cap hit into a refusal.
   *
   * Every query above reads `cap + 1` rows, so `rows > cap` means the real
   * result set is larger than the cap and the rows in hand are an arbitrary
   * prefix of it. There is no honest bundle to build from that: a rank is a
   * function of the whole award set, so serving the prefix would publish
   * positions nobody holds while looking exactly like a normal response. The
   * only fail-CLOSED move is to refuse, loudly, and name the paged surface
   * that does answer the question at this size (architectural standard A3).
   *
   * ERROR rather than WARN: this cannot be reached by anything a caller does
   * — no parameter of the request controls it — so it is a statement about the
   * corpus, and it means an operator has work to do.
   *
   * Shared by all three reads on this controller. `table` is what varies and it
   * is in both the log line and the response, because "which table" is the
   * whole diagnosis: awards, tournament records and ingestion runs grow for
   * completely different reasons.
   */
  private refuseOversizedScan(rowCount: number, cap: number, table: string, provider?: string): void {
    if (rowCount <= cap) return;
    const scope = provider ?? 'all providers';
    this.logger.error(
      `rankings scan of ${table} for ${scope} exceeded ${cap} rows — refusing to serve a truncated result`,
    );
    throw new ServiceUnavailableException(
      `Rankings read for ${scope} exceeds the ${cap}-row ${table} limit. ` +
        `A corpus this size is served by the generated snapshot routes (GET /rankings/snapshots), which page.`,
    );
  }

  private shapeList(
    accumulators: PersonAccumulator[],
    sex: 'MALE' | 'FEMALE',
    tournamentsById: Map<string, RankingsBundle['tournaments'][number]>,
  ): BundleEntry[] {
    return accumulators
      .filter((p) => p.sex === sex && p.totalPoints > 0)
      .sort((a, b) => b.totalPoints - a.totalPoints || a.family.localeCompare(b.family))
      .map((p, i) => ({
        rank: i + 1,
        personId: p.personId,
        name: [p.given, p.family].filter(Boolean).join(' ').trim() || `(Person ${p.personId})`,
        totalPoints: p.totalPoints,
        contributingResults: p.contributingResults,
        tournaments: [...p.perTournament.entries()]
          .map(([tid, pts]) => {
            const t = tournamentsById.get(tid);
            return {
              tournamentId: tid,
              name: t?.name ?? tid,
              endDate: t?.endDate ?? '',
              points: pts,
            };
          })
          .sort((a, b) => (b.endDate || '').localeCompare(a.endDate || '')),
      }));
  }
}
