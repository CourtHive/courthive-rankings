// RankingListRepository -- owns `ranking_lists`, the list ENTITY.
//
// A list is what a federation publishes repeatedly: "Federation South, Boys 16s,
// singles". A SNAPSHOT is one dated materialisation of it. Before migration
// 0012 only the snapshot existed, so "the previous snapshot of the same list"
// was a six-column self-join with four nullable columns, re-derived at every
// call site -- and a call site that writes `=` where it needs
// IS NOT DISTINCT FROM matches nothing at all, silently.
//
// Identity is (policy_name, body_id, discipline, level_code, age_category_code,
// gender), enforced by the `ranking_lists_identity` unique index, which is
// NULLS NOT DISTINCT so that "not split on this axis" behaves as one value
// rather than as an always-distinct one.
//
// `policy_version` is deliberately NOT here. Federations revise their rules
// annually and a player still regards "the 18s national list" as one list; the
// version is recorded on each snapshot.
//
// `display_name` is metadata, not identity. Renaming a list must never fork it,
// which is exactly what a concatenated text key would have done.

import { Inject, Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { POSTGRES_POOL } from '../config/postgres-pool';
import { Discipline } from './RankingSnapshotRepository';

/**
 * The six columns that identify a list. Everything nullable here means "this
 * list is not split on that axis" -- a value, not a missing one.
 */
export interface RankingListIdentity {
  policyName: string;
  bodyId: string;
  discipline?: Discipline | null;
  levelCode?: string | null;
  ageCategoryCode?: string | null;
  gender?: string | null;
}

export interface RankingListRow extends RankingListIdentity {
  listId: string;
  discipline: Discipline | null;
  levelCode: string | null;
  ageCategoryCode: string | null;
  gender: string | null;
  /** Mutable label. Never part of identity. */
  displayName: string | null;
  /**
   * How often this list is expected to publish, in days (migration 0013).
   * Mutable metadata in the same class as `displayName`, and NULL when nobody
   * has said — which is an answer, not a gap: a snapshot generated against an
   * unknown cadence records `cadence_gap` as NULL rather than claiming the
   * interval was normal.
   *
   * Deliberately not inferred from the list's own history. A modal interval
   * over two snapshots is a guess, and a guess is exactly what would produce
   * the false "one week" this exists to prevent.
   */
  cadenceDays: number | null;
  createdAt: string;
  /** Set explicitly when a list is retired; never written automatically. */
  endedAt: string | null;
  /**
   * The list this one is filtered from (migration 0016) -- set for a derived
   * list such as ČTS U16-from-U18, null for a list computed from awards.
   * Written at creation and immutable after; a trigger refuses a change.
   */
  derivedFromListId: string | null;
}

export interface RankingListQuery {
  policyName?: string;
  bodyId?: string;
  /** Retired lists are excluded unless asked for. */
  includeEnded?: boolean;
  limit?: number;
  offset?: number;
}

/**
 * A parameterless browse of the list universe must not return a federation's
 * entire catalogue. A national federation publishes thousands of lists, and this repository sits
 * behind a proxy that is `@Public()` (architectural standard A7).
 */
const DEFAULT_LIST_LIMIT = 100;
const MAX_LIST_LIMIT = 1000;

type Executor = Pool | PoolClient;

function rowToList(row: any): RankingListRow {
  return {
    listId: row.list_id,
    policyName: row.policy_name,
    bodyId: row.body_id,
    discipline: row.discipline,
    levelCode: row.level_code,
    ageCategoryCode: row.age_category_code,
    gender: row.gender,
    displayName: row.display_name,
    cadenceDays: row.cadence_days ?? null,
    createdAt: row.created_at,
    endedAt: row.ended_at,
    derivedFromListId: row.derived_from_list_id ?? null,
  };
}

function identityParams(identity: RankingListIdentity): any[] {
  return [
    identity.policyName,
    identity.bodyId,
    identity.discipline ?? null,
    identity.levelCode ?? null,
    identity.ageCategoryCode ?? null,
    identity.gender ?? null,
  ];
}

@Injectable()
export class RankingListRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  /**
   * Look up the list with this identity, or create it.
   *
   * Called on the generation path, inside the caller's transaction, so a
   * snapshot and the list it belongs to are committed together.
   *
   * `created` is read off `xmax`, which is zero only on a freshly inserted row.
   * The caller logs the difference: a federation acquiring a list it has never
   * published before is worth a line, and a typo'd bodyId looks exactly like
   * one.
   *
   * `endedAt` is returned untouched rather than being cleared here. Reopening a
   * retired list is a decision with a warning attached, and burying it in an
   * upsert would make it happen silently -- see SnapshotsService.generate.
   *
   * `derivedFromListId` is written only when the row is CREATED. An existing
   * list keeps the lineage it was created with, and the caller compares the
   * returned `derivedFromListId` with what it asked for: a mismatch is a native
   * and a derived writer (or two sources) claiming one list, which the caller
   * refuses rather than this upsert resolving it silently.
   */
  async resolve(
    executor: Executor,
    identity: RankingListIdentity,
    opts: { displayName?: string; cadenceDays?: number; derivedFromListId?: string } = {},
  ): Promise<RankingListRow & { created: boolean }> {
    const { rows } = await executor.query(
      // Inferred against `ranking_lists_identity`, which is NULLS NOT DISTINCT
      // -- without that, a list with a NULL anywhere in its identity would never
      // conflict with itself and every run would mint a new one.
      //
      // COALESCE keeps stored metadata: a caller that does not pass a name or a
      // cadence must not erase the one an admin set, and passing a new one is a
      // rename or a re-cadencing -- metadata, which must not fork the list.
      //
      // It follows that neither can be CLEARED through this path. Both are set
      // by an admin, and `generate` runs on a cron: a scheduled job that omits
      // an argument must not silently unset what somebody configured. Clearing
      // is `rename(listId, null)` and its cadence equivalent, deliberately
      // explicit.
      `INSERT INTO ranking_lists (
         policy_name, body_id, discipline, level_code, age_category_code, gender, display_name, cadence_days,
         derived_from_list_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (policy_name, body_id, discipline, level_code, age_category_code, gender)
       DO UPDATE SET display_name = COALESCE(EXCLUDED.display_name, ranking_lists.display_name),
                     cadence_days = COALESCE(EXCLUDED.cadence_days, ranking_lists.cadence_days)
       RETURNING *, (xmax = 0) AS created`,
      [
        ...identityParams(identity),
        opts.displayName ?? null,
        opts.cadenceDays ?? null,
        opts.derivedFromListId ?? null,
      ],
    );
    return { ...rowToList(rows[0]), created: rows[0].created };
  }

  async find(listId: string): Promise<RankingListRow | null> {
    const { rows } = await this.pool.query(`SELECT * FROM ranking_lists WHERE list_id = $1`, [listId]);
    return rows[0] ? rowToList(rows[0]) : null;
  }

  /**
   * The read half of `resolve`, for callers that must not create anything.
   * IS NOT DISTINCT FROM, not `=`: a plain equality against a NULL column
   * matches nothing and would report "no such list" for every list that is not
   * split on some axis.
   */
  async findByIdentity(identity: RankingListIdentity): Promise<RankingListRow | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM ranking_lists
        WHERE policy_name = $1
          AND body_id = $2
          AND discipline        IS NOT DISTINCT FROM $3
          AND level_code        IS NOT DISTINCT FROM $4
          AND age_category_code IS NOT DISTINCT FROM $5
          AND gender            IS NOT DISTINCT FROM $6`,
      identityParams(identity),
    );
    return rows[0] ? rowToList(rows[0]) : null;
  }

  async list(query: RankingListQuery = {}): Promise<RankingListRow[]> {
    const conditions: string[] = [];
    const params: any[] = [];
    if (query.policyName) {
      params.push(query.policyName);
      conditions.push(`policy_name = $${params.length}`);
    }
    if (query.bodyId) {
      params.push(query.bodyId);
      conditions.push(`body_id = $${params.length}`);
    }
    if (!query.includeEnded) conditions.push(`ended_at IS NULL`);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    const limit = Math.min(Math.max(query.limit ?? DEFAULT_LIST_LIMIT, 1), MAX_LIST_LIMIT);
    params.push(limit);
    const limitParam = params.length;
    params.push(Math.max(query.offset ?? 0, 0));

    const { rows } = await this.pool.query(
      `SELECT * FROM ranking_lists ${where}
        ORDER BY body_id, policy_name, list_id
        LIMIT $${limitParam} OFFSET $${params.length}`,
      params,
    );
    return rows.map(rowToList);
  }

  /** Metadata only. The identity trigger refuses anything else. */
  async rename(executor: Executor, listId: string, displayName: string | null): Promise<RankingListRow | null> {
    const { rows } = await executor.query(
      `UPDATE ranking_lists SET display_name = $2 WHERE list_id = $1 RETURNING *`,
      [listId, displayName],
    );
    return rows[0] ? rowToList(rows[0]) : null;
  }

  /**
   * Set (or clear, with null) how often this list is expected to publish.
   *
   * Explicit, and separate from `resolve`, because `generate` runs on a cron
   * and COALESCEs: a scheduled job that omits the argument must never unset
   * what an admin configured. Clearing a cadence is a decision, so it has to be
   * asked for.
   *
   * Existing snapshots are NOT reclassified. Each one records the cadence in
   * force when it was generated, so a delta already published under the old
   * expectation keeps the assessment it was published with.
   */
  async setCadence(executor: Executor, listId: string, cadenceDays: number | null): Promise<RankingListRow | null> {
    const { rows } = await executor.query(
      `UPDATE ranking_lists SET cadence_days = $2 WHERE list_id = $1 RETURNING *`,
      [listId, cadenceDays],
    );
    return rows[0] ? rowToList(rows[0]) : null;
  }

  /**
   * Retire a list. An EXPLICIT act -- nothing in this service ends a list on
   * its own, because a federation skipping a publication week is not the same
   * event as a list being retired, and a schema that writes ended_at on a
   * missed cadence can no longer tell them apart.
   *
   * Idempotent on the timestamp: re-ending an ended list keeps the first
   * ending, which is the date that is true.
   */
  async end(executor: Executor, listId: string, at?: string): Promise<RankingListRow | null> {
    const { rows } = await executor.query(
      `UPDATE ranking_lists
          SET ended_at = COALESCE(ended_at, COALESCE($2::timestamptz, now()))
        WHERE list_id = $1
        RETURNING *`,
      [listId, at ?? null],
    );
    return rows[0] ? rowToList(rows[0]) : null;
  }

  /**
   * Retire every list derived from `sourceListId`, at the source's own ending.
   * A derived list is published only by its source's generation, so a source
   * that has ended leaves its derived lists unable to publish again; leaving
   * them open would report them as live lists that have simply stopped.
   *
   * Idempotent per row on the timestamp, like `end`.
   */
  async endDerivedFrom(executor: Executor, sourceListId: string, at: string): Promise<RankingListRow[]> {
    const { rows } = await executor.query(
      `UPDATE ranking_lists
          SET ended_at = COALESCE(ended_at, $2::timestamptz)
        WHERE derived_from_list_id = $1
        RETURNING *`,
      [sourceListId, at],
    );
    return rows.map(rowToList);
  }

  /** Undo an ending. Also what `generate` calls when a snapshot lands on a retired list. */
  async reopen(executor: Executor, listId: string): Promise<RankingListRow | null> {
    const { rows } = await executor.query(
      `UPDATE ranking_lists SET ended_at = NULL WHERE list_id = $1 RETURNING *`,
      [listId],
    );
    return rows[0] ? rowToList(rows[0]) : null;
  }
}
