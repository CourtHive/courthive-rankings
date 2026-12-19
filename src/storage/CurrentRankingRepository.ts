// CurrentRankingRepository — owns `current_rankings`, the per-person
// projection of "where does this person stand right now".
//
// One row per (person_id, list_id). NOT a history table: it is the newest
// non-superseded snapshot of each list, and nothing else. `ranking_entries`
// keeps the history and is queried on demand.
//
// The read it replaces was O(history) to return O(lists) — DISTINCT ON over
// every entry the person owns, joined to ranking_snapshots and sorted, to
// produce one row per list. `ranking_entries` grows ~160M rows/year at a large national federation's
// cadence while the answer stays at one row per list a person appears on.
//
// It is maintained INSIDE the generate transaction, never by a follow-up job.
// A projection refreshed afterwards is a projection that is wrong between the
// two, and "wrong for a moment" on the route a player refreshes is the same as
// wrong.

import { Inject, Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { dateColumnToIso } from '../common/calendarDate';
import { POSTGRES_POOL } from '../config/postgres-pool';

export interface CurrentRankingRow {
  personId: string;
  listId: string;
  snapshotId: string;
  rank: number;
  totalPoints: number;
  asOfDate: string;
  /** Size of the list this standing is within — a profile's "12 of 8,431". */
  entryCount: number;
  priorRank: number | null;
  /** POSITIVE MEANS MOVED UP. Generated in the database; null when priorRank is. */
  rankDelta: number | null;
}

type Executor = Pool | PoolClient;

/** How many rows each refresh touched, for the caller's log line. */
export interface RefreshResult {
  /** People no longer on the list, removed from the projection. */
  removed: number;
  /** People whose standing was written or rewritten. */
  written: number;
  /**
   * False when the snapshot is NOT the list's newest live one — a backdated
   * generation, which must leave the current standing alone.
   */
  applied: boolean;
}

@Injectable()
export class CurrentRankingRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  /**
   * Make the projection agree with one snapshot's body.
   *
   * Called by `SnapshotsService.generate` inside the generate transaction,
   * after the entries and their movement are written. Two statements, both
   * set-based: nothing is materialised in this process, and a 20,805-entry list
   * costs the same number of round trips as a one-entry list.
   *
   * THE DELETE IS NOT OPTIONAL. A person who has dropped off the list must
   * leave the projection, not sit at their last known rank — that is defect
   * B3's shape (regeneration leaving people who fell off still on the list) on
   * the table a profile page actually reads. Doing it as delete-then-upsert
   * inside the caller's transaction means no reader ever sees the gap.
   *
   * BACKDATED GENERATIONS ARE A NO-OP, and the guard is in SQL rather than in
   * the caller so it holds for every writer — the generator, an admin backfill,
   * a test. Re-running last month's list after this month's has published must
   * not move anybody's current standing backwards.
   */
  async applyForSnapshot(executor: Executor, snapshotId: string): Promise<RefreshResult> {
    // Resolve the snapshot's list, and decide in one place whether this
    // snapshot IS the current standing for it. `superseded_at IS NULL` on both
    // sides: a superseded revision must neither supply the standings nor
    // suppress the live snapshot that should.
    const { rows } = await executor.query(
      `SELECT s.list_id,
              (s.superseded_at IS NULL
               AND NOT EXISTS (
                     SELECT 1 FROM ranking_snapshots n
                      WHERE n.list_id = s.list_id
                        AND n.superseded_at IS NULL
                        AND n.as_of_date > s.as_of_date)) AS is_current
         FROM ranking_snapshots s
        WHERE s.snapshot_id = $1`,
      [snapshotId],
    );
    if (!rows[0]) throw new Error(`current_rankings refresh: no such snapshot ${snapshotId}`);
    if (!rows[0].is_current) return { removed: 0, written: 0, applied: false };

    const listId = rows[0].list_id;

    const removed = await executor.query(
      `DELETE FROM current_rankings cr
        WHERE cr.list_id = $1
          AND NOT EXISTS (
                SELECT 1 FROM ranking_entries e
                 WHERE e.snapshot_id = $2 AND e.person_id = cr.person_id)`,
      [listId, snapshotId],
    );

    // `rank_delta` is absent on purpose — it is GENERATED from prior_rank.
    const written = await executor.query(
      `INSERT INTO current_rankings (
         person_id, list_id, snapshot_id, rank, total_points, as_of_date, entry_count, prior_rank
       )
       SELECT e.person_id, s.list_id, s.snapshot_id, e.rank, e.total_points, s.as_of_date,
              s.entry_count, e.prior_rank
         FROM ranking_entries e
         JOIN ranking_snapshots s ON s.snapshot_id = e.snapshot_id
        WHERE e.snapshot_id = $1
       ON CONFLICT (person_id, list_id) DO UPDATE SET
         snapshot_id  = EXCLUDED.snapshot_id,
         rank         = EXCLUDED.rank,
         total_points = EXCLUDED.total_points,
         as_of_date   = EXCLUDED.as_of_date,
         entry_count  = EXCLUDED.entry_count,
         prior_rank   = EXCLUDED.prior_rank,
         updated_at   = now()`,
      [snapshotId],
    );

    return { removed: removed.rowCount ?? 0, written: written.rowCount ?? 0, applied: true };
  }

  /**
   * Every list this person currently stands on. ONE indexed seek: `person_id`
   * is the leading column of the PRIMARY KEY, so this is a range scan over the
   * handful of rows that answer the question, with no join and no sort.
   *
   * Ordered by rank so a profile renders best-first without sorting in JS.
   */
  async findByPerson(personId: string): Promise<CurrentRankingRow[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM current_rankings WHERE person_id = $1 ORDER BY rank, list_id`,
      [personId],
    );
    return rows.map(rowToCurrentRanking);
  }
}

function rowToCurrentRanking(row: any): CurrentRankingRow {
  return {
    personId: row.person_id,
    listId: row.list_id,
    snapshotId: row.snapshot_id,
    rank: row.rank,
    totalPoints: Number(row.total_points),
    asOfDate: dateColumnToIso(row.as_of_date) as string,
    entryCount: row.entry_count,
    priorRank: row.prior_rank ?? null,
    rankDelta: row.rank_delta ?? null,
  };
}

