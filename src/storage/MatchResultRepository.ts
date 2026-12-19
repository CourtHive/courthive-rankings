// MatchResultRepository — owns `match_results` (migration 0018): who beat whom,
// the input the `headToHead` tiebreak needs.
//
// Rows are written in the ingest transaction, owned by the run that read them,
// and read through `ingestion_runs.superseded_by IS NULL` -- the same rule as
// the award pool, so a re-ingest that corrects a result replaces it rather than
// counting it twice.

import { buildUnnestInsert, UnnestColumn } from './unnestInsert';
import { Inject, Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { POSTGRES_POOL } from '../config/postgres-pool';

export interface MatchResultInsert {
  ingestionRunId: string;
  matchUpId: string;
  tournamentId: string;
  eventType: string;
  ageCategoryCode?: string;
  gender?: string;
  winnerPersonId: string;
  loserPersonId: string;
  endDate: string;
}

export interface HeadToHeadQuery {
  policyName: string;
  policyVersion: string;
  fromEndDate: string;
  toEndDate: string;
  /** Same meaning as the award pool's scope: runs owned by these providers. Empty or absent = unscoped. */
  providerIds?: string[];
  /** SINGLES | DOUBLES. Only singles are recorded, so DOUBLES reads nothing. */
  eventType?: string;
}

/** Wins of `winner` over `loser` in the window, one row per ordered pair. */
export interface PairRecord {
  winnerPersonId: string;
  loserPersonId: string;
  wins: number;
}

type Executor = Pool | PoolClient;

const MATCH_COLUMNS: readonly UnnestColumn<MatchResultInsert>[] = [
  { name: 'ingestion_run_id', type: 'uuid', value: (m) => m.ingestionRunId },
  { name: 'match_up_id', type: 'text', value: (m) => m.matchUpId },
  { name: 'tournament_id', type: 'text', value: (m) => m.tournamentId },
  { name: 'event_type', type: 'text', value: (m) => m.eventType },
  { name: 'age_category_code', type: 'text', value: (m) => m.ageCategoryCode ?? null },
  { name: 'gender', type: 'text', value: (m) => m.gender ?? null },
  { name: 'winner_person_id', type: 'text', value: (m) => m.winnerPersonId },
  { name: 'loser_person_id', type: 'text', value: (m) => m.loserPersonId },
  { name: 'end_date', type: 'date', value: (m) => m.endDate },
];

@Injectable()
export class MatchResultRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async bulkInsert(executor: Executor, results: MatchResultInsert[]): Promise<number> {
    if (!results.length) return 0;
    const { sql, params } = buildUnnestInsert({ table: 'match_results', columns: MATCH_COLUMNS, rows: results });
    const result = await executor.query(sql, params);
    return result.rowCount ?? results.length;
  }

  /**
   * Every decided pairing in the window, as win counts per ordered pair.
   * Scoped like `PointAwardRepository.findByPolicyAndWindow` -- policy and
   * version of the RUN (a tournament ingested under two policies holds two
   * runs, and must not count its matches twice), active runs, end date in the
   * window, provider scope.
   */
  async pairRecords(query: HeadToHeadQuery): Promise<PairRecord[]> {
    const params: any[] = [query.policyName, query.policyVersion, query.fromEndDate, query.toEndDate];
    let sql = `SELECT mr.winner_person_id, mr.loser_person_id, count(*)::int AS wins
                 FROM match_results mr
                 JOIN ingestion_runs ir ON ir.ingestion_run_id = mr.ingestion_run_id
                WHERE ir.policy_name = $1
                  AND ir.policy_version = $2
                  AND mr.end_date >= $3
                  AND mr.end_date <= $4
                  AND ir.superseded_by IS NULL`;
    if (query.providerIds?.length) {
      params.push(query.providerIds);
      sql += ` AND ir.provider_id = ANY($${params.length}::text[])`;
    }
    if (query.eventType !== undefined) {
      params.push(query.eventType);
      sql += ` AND mr.event_type = $${params.length}`;
    }
    sql += ` GROUP BY mr.winner_person_id, mr.loser_person_id`;
    const { rows } = await this.pool.query(sql, params);
    return rows.map((row) => ({
      winnerPersonId: row.winner_person_id,
      loserPersonId: row.loser_person_id,
      wins: row.wins,
    }));
  }

  /**
   * Move the deprecated person's results onto the survivor, on either side,
   * inside the merge repair's transaction. A match the two of them played
   * against each other becomes a match against oneself, which no comparison
   * can use and the table's CHECK refuses -- those rows are deleted first and
   * counted.
   */
  async rewriteAfterMerge(
    executor: Executor,
    args: { survivorId: string; deprecatedId: string },
  ): Promise<{ rewritten: number; selfMatchesDropped: number }> {
    const dropped = await executor.query(
      `DELETE FROM match_results
        WHERE (winner_person_id = $1 AND loser_person_id = $2)
           OR (winner_person_id = $2 AND loser_person_id = $1)`,
      [args.survivorId, args.deprecatedId],
    );
    const winners = await executor.query(
      `UPDATE match_results SET winner_person_id = $1 WHERE winner_person_id = $2`,
      [args.survivorId, args.deprecatedId],
    );
    const losers = await executor.query(
      `UPDATE match_results SET loser_person_id = $1 WHERE loser_person_id = $2`,
      [args.survivorId, args.deprecatedId],
    );
    return {
      rewritten: (winners.rowCount ?? 0) + (losers.rowCount ?? 0),
      selfMatchesDropped: dropped.rowCount ?? 0,
    };
  }
}
