// IngestionRunRepository — owns `ingestion_runs`. Every inbound
// tournament record produces one row. Idempotency rule: re-ingesting
// the same (tournament_id, policy_name, policy_version) creates a new
// run and supersedes the prior active run by setting `superseded_by`
// on it. Aggregation reads always filter by `superseded_by IS NULL`.

import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool, PoolClient } from 'pg';

import { POSTGRES_POOL } from '../config/postgres-pool';

export type IdentityStatus = 'resolved' | 'pending' | 'flagged';

export interface IngestionRunInsert {
  tournamentId: string;
  source: string;
  sourceRef?: string;
  policyName: string;
  policyVersion: string;
  identityStatus?: IdentityStatus;
  /** Organisation abbreviation that owns this run (e.g. 'ACME', 'BETA'). */
  providerId?: string;
  /** Human-readable provider label ('Acme Open'); echoed by the bundle. */
  providerName?: string;
  /**
   * The ranking snapshots whose ranks were stamped onto the record for this
   * run's quality-win points (migration 0017). Empty when nothing was stamped.
   */
  qualityRankSnapshotIds?: string[];
  /** The AMS policy row that scored the run (migration 0020); omitted when the engine default did. */
  policyId?: string;
  /** The AMS provider (uuid) that owns that policy; omitted when the engine default scored the run. */
  policyOwnerId?: string;
  /** The award window the scoring policy declared, in days; omitted when it declared none. */
  rollingPeriodDays?: number;
}

export interface IngestionRunRow {
  ingestionRunId: string;
  tournamentId: string;
  source: string;
  sourceRef: string | null;
  policyName: string;
  policyVersion: string;
  ingestedAt: string;
  identityStatus: IdentityStatus;
  supersededBy: string | null;
  providerId: string | null;
  providerName: string | null;
  qualityRankSnapshotIds: string[];
  policyId: string | null;
  policyOwnerId: string | null;
  rollingPeriodDays: number | null;
}

type Executor = Pool | PoolClient;

function rowToRun(row: any): IngestionRunRow {
  return {
    ingestionRunId: row.ingestion_run_id,
    tournamentId: row.tournament_id,
    source: row.source,
    sourceRef: row.source_ref,
    policyName: row.policy_name,
    policyVersion: row.policy_version,
    ingestedAt: row.ingested_at,
    identityStatus: row.identity_status,
    supersededBy: row.superseded_by,
    providerId: row.provider_id ?? null,
    providerName: row.provider_name ?? null,
    qualityRankSnapshotIds: row.quality_rank_snapshot_ids ?? [],
    policyId: row.policy_id ?? null,
    policyOwnerId: row.policy_owner_id ?? null,
    rollingPeriodDays: row.rolling_period_days ?? null,
  };
}

@Injectable()
export class IngestionRunRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async insert(executor: Executor, input: IngestionRunInsert): Promise<IngestionRunRow> {
    const ingestionRunId = randomUUID();
    const { rows } = await executor.query(
      `INSERT INTO ingestion_runs (
         ingestion_run_id, tournament_id, source, source_ref,
         policy_name, policy_version, identity_status,
         provider_id, provider_name, quality_rank_snapshot_ids,
         policy_id, policy_owner_id, rolling_period_days
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
       RETURNING *`,
      [
        ingestionRunId,
        input.tournamentId,
        input.source,
        input.sourceRef ?? null,
        input.policyName,
        input.policyVersion,
        input.identityStatus ?? 'resolved',
        input.providerId ?? null,
        input.providerName ?? null,
        input.qualityRankSnapshotIds ?? [],
        input.policyId ?? null,
        input.policyOwnerId ?? null,
        input.rollingPeriodDays ?? null,
      ],
    );
    return rowToRun(rows[0]);
  }

  /**
   * Mark every prior active run for the same (tournament, policy, version)
   * triple as superseded by `newRunId`. Returns the number of rows
   * superseded — callers don't usually need this, but it's useful for
   * audit logging.
   */
  async supersede(
    executor: Executor,
    newRunId: string,
    tournamentId: string,
    policyName: string,
    policyVersion: string,
  ): Promise<number> {
    const result = await executor.query(
      `UPDATE ingestion_runs
       SET superseded_by = $1
       WHERE tournament_id = $2
         AND policy_name = $3
         AND policy_version = $4
         AND superseded_by IS NULL
         AND ingestion_run_id <> $1`,
      [newRunId, tournamentId, policyName, policyVersion],
    );
    return result.rowCount ?? 0;
  }

  async findActiveByTournament(
    tournamentId: string,
    policyName: string,
    policyVersion: string,
  ): Promise<IngestionRunRow | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM ingestion_runs
       WHERE tournament_id = $1
         AND policy_name = $2
         AND policy_version = $3
         AND superseded_by IS NULL
       ORDER BY ingested_at DESC
       LIMIT 1`,
      [tournamentId, policyName, policyVersion],
    );
    return rows[0] ? rowToRun(rows[0]) : null;
  }

  async listRuns(tournamentId: string): Promise<IngestionRunRow[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM ingestion_runs
       WHERE tournament_id = $1
       ORDER BY ingested_at DESC`,
      [tournamentId],
    );
    return rows.map(rowToRun);
  }
}
