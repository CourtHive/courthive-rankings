// AggregateService — wraps the factory's sliding-window aggregator.
//
// Reads from `point_awards` (NOT `tournament_records`) per the
// durability invariant — once awards are persisted, source records
// can disappear and the aggregator still works.
//
// Pipeline:
//   1. Read awards in the rolling window for (policy, version,
//      categoryCode, gender).
//   2. Call scaleEngine.generateRankingList — produces the ranked list.
//   3. If the policy declares derivedRankings (e.g., ČTS U16 = U18
//      filtered to age ≤ 16) whose source is the list being generated,
//      call tools.rankings.deriveRankingList for each one.
//   4. Return entries + meta to SnapshotsService for persistence.
//
// participantContext.ageAtDate reads from `persons_observed`, which
// IngestService populates from each tournament record's participant
// DOB data. No external identity service is required.

import { Injectable, Logger } from '@nestjs/common';
import { scaleEngine, tools } from 'competition-factory';

import { ObservedPersonRepository } from '../../storage/ObservedPersonRepository';
import { MatchResultRepository } from '../../storage/MatchResultRepository';
import { PointAwardRepository, PointAwardRow } from '../../storage/PointAwardRepository';
import { computeAwardWindow, rollingPeriodDaysFrom } from '../../common/awardWindow';

export interface AggregateArgs {
  policyDefinitions: Record<string, any>;
  policyName: string;
  policyVersion: string;
  asOfDate: string;
  ageCategoryCode?: string;
  gender?: string;

  /**
   * The governing body whose list is being generated — 'FED',
   * 'FED-SOUTH', 'FED-SOUTH-D1'. Primarily the snapshot's identity,
   * but it also supplies the DEFAULT award scope: absent an explicit
   * `providerIds`, awards are drawn from ingestion runs owned by this body.
   *
   * A section list is therefore generatable with `bodyId` alone, which was
   * previously impossible — `findByPolicyAndWindow` had no provider predicate
   * at all, so there was no query that could return the Southern pool.
   */
  bodyId?: string;

  /**
   * Explicit award scope, overriding the default derived from `bodyId`. Set
   * it when a body's list aggregates over ingestion runs stamped with
   * something other than its own id — a national list drawing on every
   * section's runs, say. Leaving BOTH this and `bodyId` unset means an
   * unscoped pool, which is what every pre-0010 caller got.
   */
  providerIds?: string[];

  /**
   * SINGLES | DOUBLES for a discipline-split list; omit for a list that
   * covers both. Applied as a predicate on the award's event type.
   */
  discipline?: string;

  /**
   * Restrict the snapshot to awards issued by these authorities only.
   * Tennis Europe's hybrid rank list uses this to admit ATP + ITF +
   * TENNIS_EUROPE awards while excluding (say) a national federation's own points.
   * Omit to include every authority.
   */
  authorityFilter?: string[];

  /**
   * Per-authority multipliers applied at aggregation time, by the factory's
   * `generateRankingList` (7.33.0): each award's point components are
   * multiplied by `weights[award.pointsAuthority]` before the list is
   * ranked (an unlisted authority counts at 1, an award naming none is
   * UNSPECIFIED). Raw
   * awards in `point_awards` are not mutated — weights are a property
   * of the consuming rank list, not the source data, so changing them
   * never requires re-ingestion.
   *
   * Example (TE-weighted hybrid):
   *   { ATP: 1.0, ITF: 1.0, ITF_JUNIOR: 1.0, TENNIS_EUROPE: 1.0 }
   * Example (a national federation discounting external authorities):
   *   { FED: 1.0, ITF: 0.5, ATP: 0.5 }
   */
  authorityWeights?: Record<string, number>;
}

/**
 * One derived list computed from the list being generated: its target age
 * category (the derived list's identity differs from the source's in that
 * column alone) and its entries, re-ranked 1..N.
 */
export interface DerivedListResult {
  name: string;
  ageCategoryCode: string;
  entries: any[];
}

export interface AggregateResult {
  entries: any[];
  derived: DerivedListResult[];
  rollingPeriodDays: number;
  windowFrom: string;
  windowTo: string;
}

@Injectable()
export class AggregateService {
  private readonly logger = new Logger(AggregateService.name);

  constructor(
    private readonly awards: PointAwardRepository,
    private readonly observed: ObservedPersonRepository,
    private readonly matchResults: MatchResultRepository,
  ) {}

  async aggregate(args: AggregateArgs): Promise<AggregateResult> {
    const policyType = 'rankingPoints';
    const policy = args.policyDefinitions[policyType];
    if (!policy) {
      throw new Error(`aggregate: policyDefinitions missing ${policyType}`);
    }

    const aggregationRules = policy.aggregationRules ?? {};
    // Shared with BundleService — see `common/awardWindow.ts` for why the two
    // must not each carry their own copy of this arithmetic.
    const rollingPeriodDays = rollingPeriodDaysFrom(aggregationRules);
    const { from: windowFrom, to: windowTo } = computeAwardWindow(args.asOfDate, rollingPeriodDays);

    const rows = await this.awards.findByPolicyAndWindow({
      policyName: args.policyName,
      policyVersion: args.policyVersion,
      fromEndDate: windowFrom,
      toEndDate: windowTo,
      ageCategoryCode: args.ageCategoryCode,
      gender: args.gender,
      authorityFilter: args.authorityFilter,
      providerIds: resolveProviderScope(args),
      discipline: args.discipline,
    });

    const pointAwards = rows.map(rowToFactoryPointAward);

    const headToHead = await this.headToHeadFor(aggregationRules, args, windowFrom, windowTo);

    // the rank list's authority rules are the factory's (7.33.0): a stored award is never weighted, a copy is
    const entries: any[] = (scaleEngine as any).generateRankingList({
      authorityFilter: args.authorityFilter,
      authorityWeights: args.authorityWeights,
      pointAwards,
      aggregationRules,
      categoryFilter: {
        ageCategoryCodes: args.ageCategoryCode ? [args.ageCategoryCode] : undefined,
        genders: args.gender ? [args.gender] : undefined,
      },
      asOfDate: args.asOfDate,
      pointPoolModel: policy.pointPoolModel,
      headToHead,
    });
    const safeEntries = Array.isArray(entries) ? entries : [];

    const derived: DerivedListResult[] = [];
    const specs = this.derivedSpecsFor(policy.derivedRankings, args);
    // Derived even when the source is empty: an empty U18 edition publishes an
    // empty U16 extract beside it, so the two lists' histories stay in step.
    if (specs.length) {
      const participantContext = await this.buildParticipantContext(safeEntries);
      for (const { spec, name, ageCategoryCode } of specs) {
        const filtered = tools.rankings.deriveRankingList({
          entries: safeEntries,
          filter: spec.filter,
          asOfDate: args.asOfDate,
          participantContext,
        });
        derived.push({ name, ageCategoryCode, entries: Array.isArray(filtered) ? filtered : [] });
        this.logger.debug(`derivedRanking ${name}: ${derived[derived.length - 1].entries.length} entries`);
      }
    }

    return { entries: safeEntries, derived, rollingPeriodDays, windowFrom, windowTo };
  }

  /**
   * The `headToHead` comparator for this list (R5), or undefined when the
   * policy's tiebreak criteria do not ask for it -- the read is skipped then.
   *
   * Built from `match_results` over the SAME pool as the awards: the list's
   * window, its provider scope, active runs of this policy and version. It
   * counts every decided singles meeting between the two in that pool,
   * regardless of the age category it was played in: two players tied on a U16
   * list who met in a U18 event did meet. The engine applies it only to a tie
   * of exactly two (a three-way head-to-head can be circular).
   *
   * Negative when A ranks ahead of B: B's wins over A minus A's wins over B.
   * Level or never met is 0, and the next criterion decides.
   */
  private async headToHeadFor(
    aggregationRules: any,
    args: AggregateArgs,
    windowFrom: string,
    windowTo: string,
  ): Promise<((a: string, b: string) => number) | undefined> {
    const criteria: unknown[] = aggregationRules?.tiebreakCriteria ?? [];
    if (!criteria.includes('headToHead')) return undefined;
    // Only singles results are recorded; a doubles list has no head-to-head.
    if (args.discipline === 'DOUBLES') return undefined;

    const records = await this.matchResults.pairRecords({
      policyName: args.policyName,
      policyVersion: args.policyVersion,
      fromEndDate: windowFrom,
      toEndDate: windowTo,
      providerIds: resolveProviderScope(args),
      eventType: 'SINGLES',
    });
    const wins = new Map<string, number>();
    for (const record of records) wins.set(`${record.winnerPersonId}|${record.loserPersonId}`, record.wins);
    this.logger.debug(`headToHead: ${records.length} decided pairing(s) in ${windowFrom}..${windowTo}`);

    return (a, b) => (wins.get(`${b}|${a}`) ?? 0) - (wins.get(`${a}|${b}`) ?? 0);
  }

  /**
   * The derived rankings whose SOURCE is the list being generated.
   *
   * A spec names its source in `derivedFrom` (ČTS: U16 from U18). Before R3
   * every declared spec ran against whatever list was being generated, so a U14
   * generation computed a "U16" from U14 entries -- harmless only because the
   * result was discarded. Now that the result is published, a spec applies only
   * when its source age category is this list's, and its gender (when it names
   * one) is this list's too.
   *
   * A spec that names no single target age category cannot be published: the
   * target is the derived list's identity. It is skipped LOUDLY -- a list the
   * policy declares and nobody can find is the failure this guards against.
   */
  private derivedSpecsFor(
    declared: unknown,
    args: AggregateArgs,
  ): { spec: any; name: string; ageCategoryCode: string }[] {
    if (!Array.isArray(declared) || !declared.length || !args.ageCategoryCode) return [];

    const applicable: { spec: any; name: string; ageCategoryCode: string }[] = [];
    for (const spec of declared) {
      const sources: string[] | undefined = spec?.derivedFrom?.ageCategoryCodes;
      if (!sources?.includes(args.ageCategoryCode)) continue;
      const genders: string[] | undefined = spec?.derivedFrom?.genders;
      if (genders?.length && args.gender && !genders.includes(args.gender)) continue;

      const name: string = spec.name ?? formatDerivedName(spec);
      const targets: string[] | undefined = spec?.category?.ageCategoryCodes;
      if (targets?.length !== 1) {
        this.logger.warn(
          `derivedRanking ${name} declares ${targets?.length ?? 0} target age categories; exactly one is ` +
            `needed to publish it as a list, so it is NOT published`,
        );
        continue;
      }
      if (targets[0] === args.ageCategoryCode) {
        this.logger.warn(`derivedRanking ${name} derives ${targets[0]} from itself; NOT published`);
        continue;
      }
      applicable.push({ spec, name, ageCategoryCode: targets[0] });
    }
    return applicable;
  }

  /**
   * Build a participantContext for deriveRankingList. Looks up DOBs
   * from `persons_observed` (populated at ingest time from tournament
   * records). Returns a closure that computes integer year-age at the
   * provided as-of date.
   */
  private async buildParticipantContext(entries: any[]): Promise<{
    ageAtDate: (personId: string, asOfDate?: string) => number | undefined;
  }> {
    const personIds = entries.map((e) => e.personId).filter(Boolean);
    const dobMap = await this.observed.birthDatesFor(personIds);

    return {
      ageAtDate: (personId, asOfDate) => {
        const dob = dobMap.get(personId);
        if (!dob || !asOfDate) return undefined;
        return computeAge(dob, asOfDate);
      },
    };
  }
}

/**
 * Which providers' ingestion runs the award pool is drawn from.
 *
 * `providerIds` wins when given — including an explicitly empty array, which
 * the repository reads as "no predicate" rather than "match nothing"; an empty
 * scope that silently returned zero awards would be indistinguishable from a
 * quiet week. Otherwise a `bodyId` scopes the pool to itself, and with neither
 * the pool is unscoped, preserving every pre-0010 caller's behaviour.
 */
function resolveProviderScope(args: AggregateArgs): string[] | undefined {
  if (args.providerIds) return args.providerIds;
  return args.bodyId ? [args.bodyId] : undefined;
}

function computeAge(birthDateIso: string, asOfIso: string): number {
  const birth = new Date(`${birthDateIso}T00:00:00Z`);
  const asOf = new Date(`${asOfIso}T00:00:00Z`);
  let age = asOf.getUTCFullYear() - birth.getUTCFullYear();
  const monthDelta = asOf.getUTCMonth() - birth.getUTCMonth();
  const dayDelta = asOf.getUTCDate() - birth.getUTCDate();
  if (monthDelta < 0 || (monthDelta === 0 && dayDelta < 0)) age -= 1;
  return age;
}

function formatDerivedName(spec: any): string {
  const target = spec?.category?.ageCategoryCodes?.[0] ?? 'derived';
  const source = spec?.derivedFrom?.ageCategoryCodes?.[0] ?? 'source';
  return `${target}<-${source}`;
}

function rowToFactoryPointAward(row: PointAwardRow): any {
  // Project the Postgres row back into the factory's PointAward shape.
  return {
    participantId: row.personId,
    personId: row.personId,
    tournamentId: row.tournamentId,
    tournamentSeriesId: row.tournamentSeriesId,
    eventId: row.eventId,
    drawId: row.drawId,
    structureId: row.structureId,
    eventType: row.eventType,
    drawType: row.drawType,
    stage: row.stage,
    stageSequence: row.stageSequence,
    category: {
      ageCategoryCode: row.ageCategoryCode,
      gender: row.gender,
      categoryName: row.categoryName,
      ratingType: row.ratingType,
    },
    points: row.points,
    positionPoints: row.positionPoints,
    perWinPoints: row.perWinPoints,
    qualityWinPoints: row.qualityWinPoints,
    bonusPoints: row.bonusPoints,
    linePoints: row.linePoints,
    winCount: row.winCount,
    rangeAccessor: row.rangeAccessor,
    startDate: row.startDate,
    endDate: row.endDate,
    level: row.level,
    profileName: row.profileName,
    pointsAuthority: row.pointsAuthority,
  };
}

