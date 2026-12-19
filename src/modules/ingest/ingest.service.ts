// IngestService — the orchestration heart of the pipeline.
//
// Flow:
//   1. Resolve the active ranking policy for the inbound tournament.
//   2. Call the factory (rankingGovernor.getTournamentPointAwards) to flatten the
//      tournament into a flat PointAward[].
//   3. In one Postgres transaction:
//        a. INSERT INTO ingestion_runs
//        b. Supersede prior active runs for this (tournament, policy, version).
//        c. INSERT INTO tournament_records (jsonb snapshot of the source).
//        d. UPSERT every observed (personId, birthDate, sex, names) into
//           `persons_observed` so the aggregator can compute ages
//           without depending on an external identity service.
//        e. INSERT INTO point_awards (bulk).
//        f. INSERT INTO match_results (bulk) -- who beat whom, for the
//           headToHead tiebreak (R5, migration 0018).
//
// Identity model: the pipeline is intentionally self-sufficient and does
// NOT call out to an identity service. The personId on each
// participant.person is trusted as canonical at ingest time; any
// reconciliation across providers happens upstream (e.g., during the
// registration flow or a separate ETL) before tournament records reach
// this pipeline. Tournament records themselves carry the data needed
// to compute ages and identify persons.
//
// Quality wins (R4, 2026-10-21): before compute, the opponent ranks the
// policy's quality-win profiles read are stamped onto a COPY of the record
// from our own published lists (QualityRankService). The run records which
// snapshots they came from. A back-fill is a chronological replay
// (bin/replay.mjs), not a recompute at snapshot time -- the 2026-05-16
// decision that "the first weekly snapshot fills bonuses" was never built.
//
// Decisions locked 2026-05-16:
//   - DTB rules are deferred; not enforced here.
//   - pointPoolModel is honored downstream (aggregate) — it's a
//     property of the policy, not an ingest-time arg.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { Pool } from 'pg';

import { POSTGRES_POOL } from '../../config/postgres-pool';
import { ComputeService, FactoryPointAward } from '../compute/compute.service';
import { PersonsClient } from '../persons-client';
import { PoliciesService } from '../policies/policies.service';
import { ExtractedMatchResult, extractMatchResults } from './matchResults';
import { QualityRankService } from './quality-ranks.service';
import { preprocessTournamentRecord } from './preprocess';
import { resolveOrMintInPersons, rewritePersonIds } from './resolveOrMintInPersons';
import { IngestionRunRepository, IngestionRunRow } from '../../storage/IngestionRunRepository';
import { ObservedPersonRepository, ObservedPersonUpsert } from '../../storage/ObservedPersonRepository';
import { PointAwardInsert, PointAwardRepository } from '../../storage/PointAwardRepository';
import { MatchResultRepository } from '../../storage/MatchResultRepository';
import { TournamentRecordRepository } from '../../storage/TournamentRecordRepository';

export interface IngestArgs {
  /** CODES tournament record. */
  tournamentRecord: any;
  source: 'filesystem' | 'cfs-event' | 'manual';
  sourceRef?: string;
}

export interface IngestResult {
  ingestionRunId: string;
  awardCount: number;
  observedPersonsCount: number;
}

@Injectable()
export class IngestService {
  private readonly logger = new Logger(IngestService.name);

  constructor(
    @Inject(POSTGRES_POOL) private readonly pool: Pool,
    private readonly policies: PoliciesService,
    private readonly compute: ComputeService,
    private readonly runs: IngestionRunRepository,
    private readonly records: TournamentRecordRepository,
    private readonly observed: ObservedPersonRepository,
    private readonly awards: PointAwardRepository,
    private readonly persons: PersonsClient,
    private readonly qualityRanks: QualityRankService,
    private readonly matchResults: MatchResultRepository,
  ) {}

  async ingest(args: IngestArgs): Promise<IngestResult> {
    const { tournamentRecord, source, sourceRef } = args;
    const tournamentId: string = tournamentRecord?.tournamentId;
    if (!tournamentId) throw new Error('ingest: tournamentRecord.tournamentId is required');
    if (!tournamentRecord?.endDate) throw new Error('ingest: tournamentRecord.endDate is required');

    // Backfill provider-export gaps that otherwise cause the factory to emit
    // zero awards for a tournament that's structurally complete. Mutates the
    // record in place before compute. See preprocess.ts for the contract.
    preprocessTournamentRecord(tournamentRecord, this.logger);

    const policy = await this.policies.resolvePolicy(tournamentRecord);

    const observations = collectObservedPersons(tournamentRecord);

    // Resolve every observed source personId against courthive-persons
    // BEFORE compute: the quality-win ranks below are looked up on lists keyed
    // by canonical id. See resolveOrMintInPersons.ts for the contract; network
    // failures / disabled service degrade gracefully (keep source IDs, ingest
    // still succeeds).
    const personsResolution = await resolveOrMintInPersons(this.persons, observations, tournamentRecord, this.logger);

    const qualityRanks = await this.qualityRanks.stamp({
      tournamentRecord,
      policyName: policy.policyName,
      policyDefinitions: policy.policyDefinitions,
      canonicalIds: personsResolution.map,
    });

    const computed: FactoryPointAward[] = [];
    for (const record of qualityRanks.computeRecords) {
      const computeResult = this.compute.compute({
        tournamentRecord: record,
        policyDefinitions: policy.policyDefinitions,
        level: policy.level,
      });
      if (computeResult.error) {
        throw new Error(`ingest: factory compute failed (${computeResult.error})`);
      }
      computed.push(...computeResult.awards);
    }
    const awards = computed.filter((a) => a.personId);

    const rewrittenObservations = rewritePersonIds(observations, personsResolution.map);
    const rewrittenAwards = rewritePersonIds(awards, personsResolution.map);
    // From the record as received: results do not depend on stamped ranks.
    const canonical = (personId: string) => personsResolution.map.get(personId) ?? personId;
    const matchResults = extractMatchResults(tournamentRecord)
      .map((m) => ({ ...m, winnerPersonId: canonical(m.winnerPersonId), loserPersonId: canonical(m.loserPersonId) }))
      // Two source ids can resolve to one canonical person.
      .filter((m) => m.winnerPersonId !== m.loserPersonId);

    const { providerId, providerName } = resolveProvider(tournamentRecord);

    return this.writeInTransaction({
      tournamentRecord,
      tournamentId,
      source,
      sourceRef,
      policyName: policy.policyName,
      policyVersion: policy.policyVersion,
      policyId: policy.policyId,
      policyOwnerId: policy.policyOwnerId,
      rollingPeriodDays: policy.rollingPeriodDays,
      providerId,
      providerName,
      observations: rewrittenObservations,
      awards: rewrittenAwards,
      qualityRankSnapshotIds: qualityRanks.snapshotIds,
      matchResults,
    });
  }

  /**
   * Reprocess a known tournament against the currently-active policy.
   * Used by `POST /tournaments/:id/reprocess`. Reads the latest active
   * tournament_records snapshot and re-runs ingest() on it.
   */
  async reprocess(tournamentId: string): Promise<IngestResult> {
    const snapshot = await this.records.latestForTournament(tournamentId);
    if (!snapshot) {
      throw new Error(`reprocess: no record stored for tournament ${tournamentId}`);
    }
    return this.ingest({
      tournamentRecord: snapshot.record,
      source: 'manual',
      sourceRef: `reprocess:${snapshot.ingestionRunId}`,
    });
  }

  async listRuns(tournamentId: string): Promise<IngestionRunRow[]> {
    return this.runs.listRuns(tournamentId);
  }

  // --- internals ------------------------------------------------------

  private async writeInTransaction(args: {
    tournamentRecord: any;
    tournamentId: string;
    source: IngestArgs['source'];
    sourceRef?: string;
    policyName: string;
    policyVersion: string;
    policyId?: string;
    policyOwnerId?: string;
    rollingPeriodDays?: number;
    providerId?: string;
    providerName?: string;
    observations: ObservedPersonUpsert[];
    awards: FactoryPointAward[];
    qualityRankSnapshotIds: string[];
    matchResults: ExtractedMatchResult[];
  }): Promise<IngestResult> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const run = await this.runs.insert(client, {
        tournamentId: args.tournamentId,
        source: args.source,
        sourceRef: args.sourceRef,
        policyName: args.policyName,
        policyVersion: args.policyVersion,
        policyId: args.policyId,
        policyOwnerId: args.policyOwnerId,
        rollingPeriodDays: args.rollingPeriodDays,
        providerId: args.providerId,
        providerName: args.providerName,
        qualityRankSnapshotIds: args.qualityRankSnapshotIds,
      });

      await this.runs.supersede(client, run.ingestionRunId, args.tournamentId, args.policyName, args.policyVersion);

      await this.records.insertSnapshot(client, {
        ingestionRunId: run.ingestionRunId,
        tournamentId: args.tournamentId,
        endDate: args.tournamentRecord.endDate,
        record: args.tournamentRecord,
      });

      await this.observed.bulkUpsert(client, args.observations);

      const inserts: PointAwardInsert[] = args.awards.map((award) => this.toInsert(run.ingestionRunId, args, award));
      await this.awards.bulkInsert(client, inserts);

      const matchCount = await this.matchResults.bulkInsert(
        client,
        args.matchResults.map((m) => ({ ...m, ingestionRunId: run.ingestionRunId, tournamentId: args.tournamentId })),
      );

      await client.query('COMMIT');

      this.logger.log(
        `ingested tournament=${args.tournamentId} run=${run.ingestionRunId} awards=${inserts.length} ` +
          `observed=${args.observations.length} matches=${matchCount}`,
      );

      return {
        ingestionRunId: run.ingestionRunId,
        awardCount: inserts.length,
        observedPersonsCount: args.observations.length,
      };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  private toInsert(
    ingestionRunId: string,
    args: {
      tournamentId: string;
      policyName: string;
      policyVersion: string;
      tournamentRecord: any;
    },
    award: FactoryPointAward,
  ): PointAwardInsert {
    return {
      ingestionRunId,
      personId: award.personId!,

      tournamentId: award.tournamentId ?? args.tournamentId,
      tournamentSeriesId: award.tournamentSeriesId ?? args.tournamentRecord?.tournamentSeriesId,
      eventId: award.eventId,
      drawId: award.drawId,
      structureId: award.structureId,
      eventType: award.eventType,
      drawType: award.drawType,
      stage: award.stage,
      stageSequence: award.stageSequence,

      ageCategoryCode: award.category?.ageCategoryCode,
      gender: award.category?.gender,
      categoryName: award.category?.categoryName,
      ratingType: award.category?.ratingType,

      points: award.points,
      positionPoints: award.positionPoints,
      perWinPoints: award.perWinPoints,
      qualityWinPoints: award.qualityWinPoints,
      bonusPoints: award.bonusPoints,
      linePoints: award.linePoints,

      winCount: award.winCount,
      rangeAccessor: String(award.rangeAccessor),

      startDate: award.startDate,
      endDate: award.endDate ?? args.tournamentRecord.endDate,

      level: award.level,
      profileName: award.profileName,
      policyName: args.policyName,
      policyVersion: args.policyVersion,
      pointsAuthority: award.pointsAuthority,
    };
  }
}

/**
 * Extract the owning provider from a tournament record. The organisation
 * abbreviation (e.g. 'ACME', 'BETA') lives at
 * `unifiedTournamentId.organisation.organisationId` — the same value
 * policies.service uses to route the ranking-points policy. The display
 * label falls back to the abbreviation when no organisation name is given.
 * Returns undefined ids when the record carries no organisation, so a
 * provider-less record ingests rather than failing.
 */
function resolveProvider(tournamentRecord: any): { providerId?: string; providerName?: string } {
  const organisation = tournamentRecord?.unifiedTournamentId?.organisation;
  const providerId: string | undefined = organisation?.organisationId;
  if (!providerId) return {};
  const providerName: string = organisation?.organisationName ?? organisation?.name ?? providerId;
  return { providerId, providerName };
}

/**
 * Walk the tournament record's participants and pull out everything
 * the aggregator needs about each observed person.
 */
function collectObservedPersons(tournamentRecord: any): ObservedPersonUpsert[] {
  const out: ObservedPersonUpsert[] = [];
  const seen = new Set<string>();
  const participants: any[] = tournamentRecord?.participants ?? [];

  for (const participant of participants) {
    const person = participant?.person;
    if (!person?.personId || seen.has(person.personId)) continue;
    seen.add(person.personId);
    out.push({
      personId: person.personId,
      birthDate: person.birthDate,
      sex: person.sex,
      standardFamilyName: person.standardFamilyName ?? person.familyName,
      standardGivenName: person.standardGivenName ?? person.givenName,
      nationalityCode: person.nationalityCode,
      sourceTournamentId: tournamentRecord?.tournamentId,
    });
  }
  return out;
}
