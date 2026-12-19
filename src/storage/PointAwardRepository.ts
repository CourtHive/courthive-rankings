// PointAwardRepository — owns `point_awards`. The durable awards.
//
// All reads filter by `policy_name, policy_version` and a sliding
// `end_date` window. Writes are bulk-inserted in a single transaction
// alongside the ingestion_runs + tournament_records rows.
//
// `rewriteAfterMerge` is the SQL the merge-subscriber worker calls
// when it sees a `personMerged` event from courthive-persons — it
// rewrites the deprecated personId to the survivor in-place. Idempotent.

import { buildUnnestInsert, UnnestColumn } from './unnestInsert';
import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool, PoolClient } from 'pg';

import { POSTGRES_POOL } from '../config/postgres-pool';

export type PersonResolution = 'resolved' | 'pending';

export interface PointAwardInsert {
  ingestionRunId: string;
  personId: string;
  personResolution?: PersonResolution;

  tournamentId: string;
  /** The tournament across its editions (CODES Tournament.tournamentSeriesId), when the record carries one */
  tournamentSeriesId?: string;
  eventId?: string;
  drawId: string;
  structureId?: string;
  eventType: string;
  drawType?: string;
  stage?: string;
  stageSequence?: number;

  ageCategoryCode?: string;
  gender?: string;
  categoryName?: string;
  ratingType?: string;

  points: number;
  positionPoints?: number;
  perWinPoints?: number;
  qualityWinPoints?: number;
  bonusPoints?: number;
  linePoints?: number;

  winCount?: number;
  rangeAccessor: string;

  startDate?: string;
  endDate: string;

  level?: number;
  profileName?: string;
  policyName: string;
  policyVersion: string;

  /**
   * Issuing authority — ATP, WTA, ITF, ITF_JUNIOR, TENNIS_EUROPE, a national federation, …
   * Copied from the source RankingPolicy at award time so federated rank
   * lists can scope and weight by source without joining policy metadata.
   * Falls back to 'UNSPECIFIED' when the source policy did not declare one.
   */
  pointsAuthority?: string;
}

export interface PointAwardRow extends Omit<PointAwardInsert, 'points'> {
  awardId: string;
  points: number;
  createdAt: string;
}

export interface PointAwardWindowQuery {
  policyName: string;
  policyVersion: string;
  fromEndDate: string;
  toEndDate: string;
  ageCategoryCode?: string;
  gender?: string;

  /**
   * When set, only awards whose `points_authority` is in this list are
   * returned. Used by federated rank lists (e.g. Tennis Europe scoping
   * to ATP + ITF + TENNIS_EUROPE only).
   */
  authorityFilter?: string[];

  /**
   * When set, only awards from ingestion runs owned by one of these
   * providers are returned — the predicate that makes a SECTION list
   * generatable. Provider ownership lives on `ingestion_runs.provider_id`
   * (migration 0009, which also indexes it for exactly this join) rather
   * than being denormalised onto every award row.
   *
   * Omit for an unscoped pool. Note the asymmetry with `authorityFilter`:
   * authority is *who awarded the points*, provider is *who ran the
   * tournament they were awarded at*.
   */
  providerIds?: string[];

  /**
   * SINGLES | DOUBLES — restricts the pool to awards from events of that
   * type, for a list that is split by discipline. Omit for a list that is
   * not.
   */
  discipline?: string;
}

type Executor = Pool | PoolClient;

/**
 * One array parameter per column — 32 parameters for any number of awards. The
 * previous one-parameter-per-cell form ran out of bind parameters at 2,114
 * awards, which a single large multi-event tournament reaches; see
 * `unnestInsert.ts` for the measurement and why the overflow is not a clean
 * error.
 *
 * `award_id` is minted inside the value function, which the builder calls once
 * per row — the same per-row `randomUUID()` the row-major loop did.
 *
 * `person_id` is `text`, not `uuid` (migration 0008).
 */
const AWARD_COLUMNS: readonly UnnestColumn<PointAwardInsert>[] = [
  { name: 'award_id', type: 'uuid', value: () => randomUUID() },
  { name: 'ingestion_run_id', type: 'uuid', value: (award) => award.ingestionRunId },
  { name: 'person_id', type: 'text', value: (award) => award.personId },
  { name: 'person_resolution', type: 'text', value: (award) => award.personResolution ?? 'resolved' },
  { name: 'tournament_id', type: 'text', value: (award) => award.tournamentId },
  { name: 'event_id', type: 'text', value: (award) => award.eventId ?? null },
  { name: 'draw_id', type: 'text', value: (award) => award.drawId },
  { name: 'structure_id', type: 'text', value: (award) => award.structureId ?? null },
  { name: 'event_type', type: 'text', value: (award) => award.eventType },
  { name: 'draw_type', type: 'text', value: (award) => award.drawType ?? null },
  { name: 'stage', type: 'text', value: (award) => award.stage ?? null },
  { name: 'stage_sequence', type: 'int', value: (award) => award.stageSequence ?? null },
  { name: 'age_category_code', type: 'text', value: (award) => award.ageCategoryCode ?? null },
  { name: 'gender', type: 'text', value: (award) => award.gender ?? null },
  { name: 'category_name', type: 'text', value: (award) => award.categoryName ?? null },
  { name: 'rating_type', type: 'text', value: (award) => award.ratingType ?? null },
  { name: 'points', type: 'numeric', value: (award) => award.points },
  { name: 'position_points', type: 'numeric', value: (award) => award.positionPoints ?? 0 },
  { name: 'per_win_points', type: 'numeric', value: (award) => award.perWinPoints ?? 0 },
  { name: 'quality_win_points', type: 'numeric', value: (award) => award.qualityWinPoints ?? 0 },
  { name: 'bonus_points', type: 'numeric', value: (award) => award.bonusPoints ?? 0 },
  { name: 'line_points', type: 'numeric', value: (award) => award.linePoints ?? 0 },
  { name: 'win_count', type: 'int', value: (award) => award.winCount ?? 0 },
  { name: 'range_accessor', type: 'text', value: (award) => award.rangeAccessor },
  { name: 'start_date', type: 'date', value: (award) => award.startDate ?? null },
  { name: 'end_date', type: 'date', value: (award) => award.endDate },
  { name: 'level', type: 'int', value: (award) => award.level ?? null },
  { name: 'profile_name', type: 'text', value: (award) => award.profileName ?? null },
  { name: 'policy_name', type: 'text', value: (award) => award.policyName },
  { name: 'policy_version', type: 'text', value: (award) => award.policyVersion },
  { name: 'points_authority', type: 'text', value: (award) => award.pointsAuthority ?? 'UNSPECIFIED' },
  { name: 'tournament_series_id', type: 'text', value: (award) => award.tournamentSeriesId ?? null },
];

function rowToAward(row: any): PointAwardRow {
  return {
    awardId: row.award_id,
    ingestionRunId: row.ingestion_run_id,
    personId: row.person_id,
    personResolution: row.person_resolution,
    tournamentId: row.tournament_id,
    tournamentSeriesId: row.tournament_series_id ?? undefined,
    eventId: row.event_id ?? undefined,
    drawId: row.draw_id,
    structureId: row.structure_id ?? undefined,
    eventType: row.event_type,
    drawType: row.draw_type ?? undefined,
    stage: row.stage ?? undefined,
    stageSequence: row.stage_sequence ?? undefined,
    ageCategoryCode: row.age_category_code ?? undefined,
    gender: row.gender ?? undefined,
    categoryName: row.category_name ?? undefined,
    ratingType: row.rating_type ?? undefined,
    points: Number(row.points),
    positionPoints: Number(row.position_points),
    perWinPoints: Number(row.per_win_points),
    qualityWinPoints: Number(row.quality_win_points),
    bonusPoints: Number(row.bonus_points),
    linePoints: Number(row.line_points),
    winCount: row.win_count,
    rangeAccessor: row.range_accessor,
    // `date` columns arrive as 'YYYY-MM-DD' strings — see the type parser in
    // config/postgres-pool.ts. The previous form branched on `instanceof Date`
    // and read UTC components, which moved the day east of UTC.
    startDate: row.start_date ?? undefined,
    endDate: row.end_date,
    level: row.level ?? undefined,
    profileName: row.profile_name ?? undefined,
    policyName: row.policy_name,
    policyVersion: row.policy_version,
    pointsAuthority: row.points_authority ?? undefined,
    createdAt: row.created_at,
  };
}

@Injectable()
export class PointAwardRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async bulkInsert(executor: Executor, awards: PointAwardInsert[]): Promise<number> {
    if (awards.length === 0) return 0;

    const { sql, params } = buildUnnestInsert({ table: 'point_awards', columns: AWARD_COLUMNS, rows: awards });
    const result = await executor.query(sql, params);
    return result.rowCount ?? awards.length;
  }

  /**
   * Read all active awards (joined against ingestion_runs to filter out
   * superseded runs) for the policy/version inside an end_date window.
   * Optionally narrow by age_category_code + gender for snapshot
   * generation. The aggregator filters further in-memory.
   */
  async findByPolicyAndWindow(query: PointAwardWindowQuery): Promise<PointAwardRow[]> {
    const params: any[] = [query.policyName, query.policyVersion, query.fromEndDate, query.toEndDate];
    let sql = `SELECT pa.*
               FROM point_awards pa
               JOIN ingestion_runs ir ON ir.ingestion_run_id = pa.ingestion_run_id
               WHERE pa.policy_name = $1
                 AND pa.policy_version = $2
                 AND pa.end_date >= $3
                 AND pa.end_date <= $4
                 AND ir.superseded_by IS NULL`;
    if (query.ageCategoryCode !== undefined) {
      params.push(query.ageCategoryCode);
      sql += ` AND pa.age_category_code = $${params.length}`;
    }
    if (query.gender !== undefined) {
      params.push(query.gender);
      sql += ` AND pa.gender = $${params.length}`;
    }
    if (query.authorityFilter && query.authorityFilter.length > 0) {
      params.push(query.authorityFilter);
      sql += ` AND pa.points_authority = ANY($${params.length}::text[])`;
    }
    if (query.providerIds && query.providerIds.length > 0) {
      params.push(query.providerIds);
      sql += ` AND ir.provider_id = ANY($${params.length}::text[])`;
    }
    if (query.discipline !== undefined) {
      params.push(query.discipline);
      sql += ` AND pa.event_type = $${params.length}`;
    }
    sql += ` ORDER BY pa.end_date DESC`;
    const { rows } = await this.pool.query(sql, params);
    return rows.map(rowToAward);
  }

  async findByPersonId(personId: string): Promise<PointAwardRow[]> {
    const { rows } = await this.pool.query(
      `SELECT pa.*
       FROM point_awards pa
       JOIN ingestion_runs ir ON ir.ingestion_run_id = pa.ingestion_run_id
       WHERE pa.person_id = $1
         AND ir.superseded_by IS NULL
       ORDER BY pa.end_date DESC`,
      [personId],
    );
    return rows.map(rowToAward);
  }

  /**
   * Called by the merge-subscriber when courthive-persons emits a
   * `personMerged` event. Rewrites `deprecated_id` → `survivor_id`
   * in-place. Idempotent: if all awards are already on survivor, the
   * UPDATE matches zero rows and the call is a no-op.
   *
   * Also flips `person_resolution` from 'pending' to 'resolved' since
   * a merge resolves the provisional id.
   */
  async rewriteAfterMerge(executor: Executor, args: { survivorId: string; deprecatedId: string }): Promise<number> {
    const result = await executor.query(
      `UPDATE point_awards
       SET person_id = $1,
           person_resolution = 'resolved'
       WHERE person_id = $2`,
      [args.survivorId, args.deprecatedId],
    );
    return result.rowCount ?? 0;
  }
}
