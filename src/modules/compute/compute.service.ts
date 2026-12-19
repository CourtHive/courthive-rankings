// ComputeService — wraps the factory's `rankingGovernor.getTournamentPointAwards()`.
//
// Kept as its own module so the call site is testable in isolation
// (mock the factory call in unit tests; integration coverage lives in
// ingest.service.spec.ts).

import { Injectable, Logger } from '@nestjs/common';
import { rankingGovernor } from 'competition-factory';

export interface FactoryPointAward {
  participantId: string;
  personId?: string;
  tournamentId?: string;
  /** The tournament across its editions (CODES Tournament.tournamentSeriesId), when the record carries one */
  tournamentSeriesId?: string;
  eventId?: string;
  drawId: string;
  structureId?: string;
  eventType: string;
  drawType?: string;
  stage?: string;
  stageSequence?: number;
  category?: {
    ageCategoryCode?: string;
    categoryName?: string;
    ratingType?: string;
    gender?: string;
  };
  points: number;
  positionPoints: number;
  perWinPoints: number;
  qualityWinPoints: number;
  bonusPoints: number;
  linePoints?: number;
  winCount: number;
  rangeAccessor: string | number;
  startDate?: string;
  endDate?: string;
  level?: number;
  profileName?: string;
  /**
   * Authority that issued these points (ATP, WTA, ITF, ITF_JUNIOR,
   * TENNIS_EUROPE, …). Copied from the source RankingPolicy at award
   * time by getTournamentPoints; absent when the policy didn't declare
   * one. Used downstream to scope and weight federated rank lists.
   */
  pointsAuthority?: string;
}

export interface ComputeArgs {
  tournamentRecord: any;
  policyDefinitions: Record<string, any>;
  level?: number;
}

export interface ComputeResult {
  awards: FactoryPointAward[];
  error?: string;
}

@Injectable()
export class ComputeService {
  private readonly logger = new Logger(ComputeService.name);

  /**
   * Calls the factory entry. The factory returns either
   * `{ pointAwards: PointAward[], success: true }` or `{ error: <code> }`;
   * we normalize the error case so the caller can decide whether to flag
   * the run vs. abort.
   *
   * The factory's return shape is `pointAwards` (NOT `awards`) — an
   * earlier version of this module read `result.awards` and silently
   * resolved to an empty array on every call, masking real ingest
   * activity (caught against ACME production data 2026-06-03: 12
   * tournaments, 1631 participants, but 0 awards per run; factory
   * actually emits ~95 awards per tournament).
   *
   * Note: `pointPoolModel` is read out of the policy by the factory's
   * internal aggregation step at list-generation time — it's not a
   * parameter on this entry. Compute is pre-aggregation.
   *
   * Called on the GOVERNOR, with the record as a parameter, not on `scaleEngine`. Since factory 7.25.0 (#5971) an
   * engine call works only on the records the engine holds: `scaleEngine.getTournamentPointAwards({
   * tournamentRecord })` answers ERR_MISSING_TOURNAMENT, and every ingest failed with it from the moment this
   * service moved past 7.24. It went unseen because nothing was ingested in that time and the only tests of this
   * call replaced it with a double (found by a cross-system policy-adoption journey, 2026-12-11). The governor
   * function takes the record it is given and holds no state between requests.
   */
  compute(args: ComputeArgs): ComputeResult {
    const result: any = (rankingGovernor as any).getTournamentPointAwards({
      tournamentRecord: args.tournamentRecord,
      policyDefinitions: args.policyDefinitions,
      level: args.level,
    });

    if (result?.error) {
      // The factory's error is an object ({ code, message }); name it, or the log and the thrown ingest error read
      // "[object Object]".
      const error = describeFactoryError(result.error);
      this.logger.warn(`getTournamentPointAwards returned error: ${error}`);
      return { awards: [], error };
    }

    return { awards: (result?.pointAwards ?? []) as FactoryPointAward[] };
  }
}

function describeFactoryError(error: any): string {
  if (typeof error === 'string') return error;
  const code = error?.code;
  const message = error?.message;
  if (code && message) return `${code}: ${message}`;
  return code ?? message ?? JSON.stringify(error);
}
