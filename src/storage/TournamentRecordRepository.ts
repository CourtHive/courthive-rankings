// TournamentRecordRepository — owns `tournament_records`. One row per
// ingestion run. Stores the CODES record as jsonb so re-processing
// (policy change) can re-run getTournamentPointAwards without reaching
// back to the upstream source.

import { Inject, Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { POSTGRES_POOL } from '../config/postgres-pool';

export interface TournamentRecordInsert {
  ingestionRunId: string;
  tournamentId: string;
  endDate: string;
  record: unknown;
}

export interface TournamentRecordRow {
  ingestionRunId: string;
  tournamentId: string;
  endDate: string;
  record: any;
  createdAt: string;
}

type Executor = Pool | PoolClient;

function rowToRecord(row: any): TournamentRecordRow {
  return {
    ingestionRunId: row.ingestion_run_id,
    tournamentId: row.tournament_id,
    // 'YYYY-MM-DD' from the `date` type parser (config/postgres-pool.ts).
    endDate: row.end_date,
    record: row.record,
    createdAt: row.created_at,
  };
}

@Injectable()
export class TournamentRecordRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async insertSnapshot(executor: Executor, input: TournamentRecordInsert): Promise<TournamentRecordRow> {
    const { rows } = await executor.query(
      `INSERT INTO tournament_records (ingestion_run_id, tournament_id, end_date, record)
       VALUES ($1, $2, $3, $4)
       RETURNING *`,
      [input.ingestionRunId, input.tournamentId, input.endDate, input.record],
    );
    return rowToRecord(rows[0]);
  }

  /**
   * The latest *active* snapshot for a tournament — joined against
   * ingestion_runs so superseded snapshots are excluded. Used by
   * `POST /tournaments/:id/reprocess` to replay the most recent record
   * under a new policy version.
   */
  async latestForTournament(tournamentId: string): Promise<TournamentRecordRow | null> {
    const { rows } = await this.pool.query(
      `SELECT tr.*
       FROM tournament_records tr
       JOIN ingestion_runs ir ON ir.ingestion_run_id = tr.ingestion_run_id
       WHERE tr.tournament_id = $1
         AND ir.superseded_by IS NULL
       ORDER BY ir.ingested_at DESC
       LIMIT 1`,
      [tournamentId],
    );
    return rows[0] ? rowToRecord(rows[0]) : null;
  }
}
