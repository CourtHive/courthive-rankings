// RankingEntryRepository — owns `ranking_entries`. The ranked rows for
// a given snapshot. Composite PK (snapshot_id, person_id) keeps lookups
// inside a snapshot cheap; the ranking_entries_person index serves the
// cross-snapshot "where is this person currently ranked?" query.

import { buildUnnestInsert, UnnestColumn } from './unnestInsert';
import { Inject, Injectable } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { rowToSnapshot, RankingSnapshotRow } from './RankingSnapshotRepository';
import { POSTGRES_POOL } from '../config/postgres-pool';

export interface RankingEntryInsert {
  snapshotId: string;
  rank: number;
  personId: string;
  totalPoints: number;
  countingResults: number;
  bucketTotals?: Record<string, number>;
  meetsMinimum: boolean;
}

export interface RankingEntryRow {
  snapshotId: string;
  rank: number;
  personId: string;
  totalPoints: number;
  countingResults: number;
  bucketTotals: Record<string, number> | null;
  meetsMinimum: boolean;

  /**
   * Where this person stood in the snapshot this one was measured against
   * (migration 0013). Null means they were not in it — new to the list — or
   * that the list had no prior snapshot at all. Which of the two is answered by
   * the snapshot's `priorSnapshotId`, and the distinction is not cosmetic:
   * "arrived this week" and "the list has no history yet" render differently.
   */
  priorRank: number | null;
  /**
   * POSITIVE MEANS MOVED UP: rank 7 -> 3 is +4. Generated in the database as
   * `prior_rank - rank`, so it cannot disagree with the two numbers it is the
   * difference of, and it is null exactly when `priorRank` is.
   */
  rankDelta: number | null;
}

type Executor = Pool | PoolClient;

/**
 * One array parameter per column — see `unnestInsert.ts` for why the
 * one-parameter-per-cell form could not survive a list over 9,362 entries.
 *
 * `person_id` is `text`, not `uuid`: migration 0008 loosened it so federations
 * that mint numeric member IDs can be ranked without first routing
 * through persons resolution.
 */
const ENTRY_COLUMNS: readonly UnnestColumn<RankingEntryInsert>[] = [
  { name: 'snapshot_id', type: 'uuid', value: (entry) => entry.snapshotId },
  { name: 'rank', type: 'int', value: (entry) => entry.rank },
  { name: 'person_id', type: 'text', value: (entry) => entry.personId },
  { name: 'total_points', type: 'numeric', value: (entry) => entry.totalPoints },
  { name: 'counting_results', type: 'int', value: (entry) => entry.countingResults },
  // Serialised here rather than handed to pg as an object: `undefined` and
  // `null` must both reach the column as SQL NULL, and a policy with no buckets
  // is meant to store NULL rather than an empty object that would read like a
  // computed result (see SnapshotsService.resolveBucketTotals).
  {
    name: 'bucket_totals',
    type: 'jsonb',
    value: (entry) => (entry.bucketTotals == null ? null : JSON.stringify(entry.bucketTotals)),
  },
  { name: 'meets_minimum', type: 'bool', value: (entry) => entry.meetsMinimum },
];

/**
 * One row of a person's positional ranking history: where they stood, and the
 * list they stood on. `snapshot` is the link — `snapshot.snapshotId` addresses
 * the full list at `GET /rankings/snapshots/:snapshotId`.
 */
export interface PersonRankingRow {
  entry: RankingEntryRow;
  snapshot: RankingSnapshotRow;
}

export interface PageArgs {
  limit?: number;
  offset?: number;
}

/** Default page size for entry reads. Clamped by the service before it gets here. */
const DEFAULT_ENTRY_LIMIT = 500;

/**
 * Every `ranking_snapshots` column EXCEPT `snapshot_id`, prefixed for the join.
 *
 * Written out rather than `rs.*` on purpose. `ranking_entries` and
 * `ranking_snapshots` both carry `snapshot_id`; `rs.*` would emit it twice and
 * pg keeps whichever came last. The values are equal today because that is the
 * join condition, so the bug would be invisible — until a column is added to
 * both tables and the second one silently wins.
 *
 * The cost of writing it out is that a column added to the table and not to
 * this list is silently absent from every row these queries return, which had
 * already happened once: `list_id` arrived with migration 0012 and was never
 * added here, so `snapshot.listId` came back undefined on the person reads even
 * after T8 started GROUPING on it. Restored below.
 */
const SNAPSHOT_JOIN_COLUMNS = [
  'rs.list_id',
  'rs.policy_name',
  'rs.policy_version',
  'rs.as_of_date',
  'rs.body_id',
  'rs.discipline',
  'rs.level_code',
  'rs.age_category_code',
  'rs.gender',
  'rs.generated_at',
  'rs.entry_count',
  'rs.rolling_period_days',
  // Migration 0013. The movement columns the ENTRY does not carry: they are
  // invariant across a snapshot's body, so they live on the header once rather
  // than on 20,805 rows. This join is what puts them back beside `prior_rank`
  // and `rank_delta` for the caller — the profile read that renders movement
  // was already selecting the header wholesale, so they arrive for free.
  'rs.revision',
  'rs.superseded_at',
  'rs.prior_snapshot_id',
  'rs.prior_as_of_date',
  'rs.prior_policy_version',
  'rs.cadence_days',
  'rs.movement_interval_days',
  'rs.policy_version_changed',
  'rs.cadence_gap',
].join(', ');

function rowToPersonRanking(row: any): PersonRankingRow {
  return { entry: rowToEntry(row), snapshot: rowToSnapshot(row) };
}

function rowToEntry(row: any): RankingEntryRow {
  return {
    snapshotId: row.snapshot_id,
    rank: row.rank,
    personId: row.person_id,
    totalPoints: Number(row.total_points),
    countingResults: row.counting_results,
    bucketTotals: row.bucket_totals,
    meetsMinimum: row.meets_minimum,
    priorRank: row.prior_rank ?? null,
    rankDelta: row.rank_delta ?? null,
  };
}

@Injectable()
export class RankingEntryRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  async bulkInsert(executor: Executor, entries: RankingEntryInsert[]): Promise<number> {
    if (entries.length === 0) return 0;

    // ON CONFLICT keeps the call idempotent if the caller retries after a
    // partial failure between header insert and entries insert.
    const { sql, params } = buildUnnestInsert({
      table: 'ranking_entries',
      columns: ENTRY_COLUMNS,
      rows: entries,
      onConflict: `ON CONFLICT (snapshot_id, person_id) DO UPDATE SET
                     rank = EXCLUDED.rank,
                     total_points = EXCLUDED.total_points,
                     counting_results = EXCLUDED.counting_results,
                     bucket_totals = EXCLUDED.bucket_totals,
                     meets_minimum = EXCLUDED.meets_minimum`,
    });
    const result = await executor.query(sql, params);
    return result.rowCount ?? entries.length;
  }

  /**
   * Remove every entry belonging to a snapshot. Called by
   * `SnapshotsService.generate` inside the generate transaction, immediately
   * before the new body is written.
   *
   * Regeneration used to upsert the header (reusing `snapshot_id`) and then
   * upsert the entries, with nothing deleting the old ones. A person who
   * dropped off the list stayed on it forever, while `entry_count` on the
   * header was overwritten with the new — smaller — count, so header and body
   * disagreed and neither said so.
   */
  async deleteForSnapshot(executor: Executor, snapshotId: string): Promise<number> {
    const result = await executor.query(`DELETE FROM ranking_entries WHERE snapshot_id = $1`, [snapshotId]);
    return result.rowCount ?? 0;
  }

  /**
   * Record how far each person moved: copy their rank in the prior snapshot
   * onto this one's entries. `rank_delta` is a GENERATED column, so writing
   * `prior_rank` is the whole of it and the two can never disagree.
   *
   * Called by `SnapshotsService.generate` inside the generate transaction,
   * immediately after the body is written — which is the point of the whole
   * change. Movement CANNOT be derived at read time: a regeneration used to
   * replace a snapshot's body in place, so a delta computed after the fact was
   * measured against numbers that may since have been overwritten, and a
   * published movement became unreproducible. Migration 0013 keeps superseded
   * revisions for the same reason.
   *
   * ONE indexed statement, not a self-join over identity columns and not a
   * per-person round trip. Both sides of the join are the PRIMARY KEY
   * (snapshot_id, person_id), so a 20,805-entry list is two index scans and a
   * merge, and nothing is materialised in this process.
   *
   * A person absent from the prior snapshot is simply not updated: their
   * `prior_rank` stays NULL, which is what "new to this list" means. That is
   * deliberately not the same as "no prior snapshot" — the snapshot's own
   * `prior_snapshot_id` separates those two, and they read differently.
   */
  async applyPriorRanks(executor: Executor, snapshotId: string, priorSnapshotId: string): Promise<number> {
    const result = await executor.query(
      `UPDATE ranking_entries e
          SET prior_rank = p.rank
         FROM ranking_entries p
        WHERE e.snapshot_id = $1
          AND p.snapshot_id = $2
          AND p.person_id = e.person_id`,
      [snapshotId, priorSnapshotId],
    );
    return result.rowCount ?? 0;
  }

  /**
   * A person's positional ranking history: every list they have appeared on, at
   * every date, newest first — each row carrying the snapshot header it belongs
   * to so the caller can name the list and link to it.
   *
   * THIS REPLACES AN N+1 THAT THE QUERY WAS ALREADY PAYING FOR. The previous
   * form joined `ranking_snapshots` purely to `ORDER BY rs.as_of_date` and then
   * returned `re.*` only, discarding every column of the table it had just
   * joined. `AwardsService.listRankings` then re-fetched each header one at a
   * time. A player on four weekly lists over three years is ~624 sequential
   * round trips to render one profile panel; the join that removes all of them
   * was in the query the whole time.
   *
   * `snapshot_id` is the ORDER BY tiebreak. Several lists share an `as_of_date`
   * — that is the normal case, since a federation publishes its whole universe
   * on one day — so without it the order is not total and LIMIT/OFFSET paging
   * would skip and repeat rows.
   */
  async findByPersonWithSnapshots(personId: string, page: PageArgs = {}): Promise<PersonRankingRow[]> {
    const { rows } = await this.pool.query(
      `SELECT re.*, ${SNAPSHOT_JOIN_COLUMNS}
         FROM ranking_entries re
         JOIN ranking_snapshots rs ON rs.snapshot_id = re.snapshot_id
        WHERE re.person_id = $1
          AND rs.superseded_at IS NULL
        ORDER BY rs.as_of_date DESC, rs.snapshot_id
        LIMIT $2 OFFSET $3`,
      [personId, page.limit ?? DEFAULT_ENTRY_LIMIT, page.offset ?? 0],
    );
    return rows.map(rowToPersonRanking);
  }

  /**
   * How many history rows this person has, for the pagination envelope.
   *
   * It joins `ranking_snapshots` for one reason: `superseded_at`. Since
   * migration 0013 a regeneration keeps the revision it replaced, so counting
   * `ranking_entries` alone would report rows the page above deliberately does
   * not return, and the envelope would promise a page that never arrives. The
   * predicate has to be the same on both halves — the same reason `list` and
   * `countList` on the snapshot repository build theirs from one function.
   */
  async countByPerson(personId: string): Promise<number> {
    const { rows } = await this.pool.query(
      `SELECT count(*)::int AS total
         FROM ranking_entries re
         JOIN ranking_snapshots rs ON rs.snapshot_id = re.snapshot_id
        WHERE re.person_id = $1
          AND rs.superseded_at IS NULL`,
      [personId],
    );
    return rows[0]?.total ?? 0;
  }

  /**
   * Where this person stands *now* — one row per list they are currently on.
   *
   * READS THE PROJECTION (migration 0014). `current_rankings` is keyed
   * (person_id, list_id), so this is a range scan over the handful of rows that
   * answer the question, plus a primary-key lookup per row for the snapshot
   * header and the entry columns the projection deliberately does not carry.
   * O(lists), where every earlier form was O(history).
   *
   * WHAT IT REPLACED, and why the projection rather than a better query:
   *
   *   SELECT DISTINCT ON (rs.list_id) … FROM ranking_entries re
   *     JOIN ranking_snapshots rs ON rs.snapshot_id = re.snapshot_id
   *    WHERE re.person_id = $1
   *    ORDER BY rs.list_id, rs.as_of_date DESC, rs.snapshot_id
   *
   * That collected, joined and sorted every entry the person had ever had in
   * order to return one row per list — ~624 rows to produce four for a player
   * on four weekly lists over three years, against a table growing ~160M
   * rows/year. No index removes that: the work is proportional to history
   * because the query is defined over history.
   *
   * TWO SEMANTIC CHANGES, both deliberate, both what "current" should always
   * have meant:
   *
   *   * A person who has DROPPED OFF a list no longer appears. The old form
   *     returned their most recent entry on that list however old it was, so
   *     someone who fell off in August was still presented as currently ranked
   *     in December. The projection holds the newest snapshot's body, so they
   *     are simply gone — see B3 for the same defect in the table itself.
   *   * A SUPERSEDED revision can never win. It could not before either, after
   *     #93(courthive-rankings) and 0013's filter, but here it is structural:
   *     the projection only ever points at the live snapshot.
   *
   * The row shape is unchanged, so every caller and both public mounts keep
   * working: `bucket_totals`, `counting_results` and `meets_minimum` are not
   * carried by the projection (bucket_totals alone is ~51% of entry row width)
   * and are fetched from `ranking_entries` by its PRIMARY KEY
   * (snapshot_id, person_id) — a bounded lookup per list, not a scan.
   */
  async findCurrentByPerson(personId: string): Promise<PersonRankingRow[]> {
    const { rows } = await this.pool.query(
      `SELECT re.*, ${SNAPSHOT_JOIN_COLUMNS}
         FROM current_rankings cr
         JOIN ranking_entries re
           ON re.snapshot_id = cr.snapshot_id AND re.person_id = cr.person_id
         JOIN ranking_snapshots rs ON rs.snapshot_id = cr.snapshot_id
        WHERE cr.person_id = $1
        ORDER BY cr.rank, cr.list_id`,
      [personId],
    );
    return rows.map(rowToPersonRanking);
  }

  /**
   * The rank each of `personIds` holds in one snapshot. People absent from the
   * snapshot are absent from the map -- unranked, which a quality-win profile
   * treats as its policy says (no bonus, or a default rank).
   */
  async ranksIn(executor: Executor, snapshotId: string, personIds: string[]): Promise<Map<string, number>> {
    const ranks = new Map<string, number>();
    if (!personIds.length) return ranks;
    const { rows } = await executor.query(
      `SELECT person_id, rank FROM ranking_entries WHERE snapshot_id = $1 AND person_id = ANY($2::text[])`,
      [snapshotId, personIds],
    );
    for (const row of rows) ranks.set(row.person_id, Number(row.rank));
    return ranks;
  }

  async findOneInSnapshot(snapshotId: string, personId: string): Promise<RankingEntryRow | null> {
    const { rows } = await this.pool.query(
      `SELECT * FROM ranking_entries WHERE snapshot_id = $1 AND person_id = $2`,
      [snapshotId, personId],
    );
    return rows[0] ? rowToEntry(rows[0]) : null;
  }

  /**
   * One page of a list's body, in rank order.
   *
   * Paged, not unbounded. The unpaged form fed `GET /rankings/snapshots/:id`,
   * which is `@Public()` through the CFS proxy: a real national Boys' 18 list is
   * 20,805 entries, so a single anonymous request materialised ~8 MB of JSON in
   * the rankings service and then, because the proxy buffered it, again in the
   * mutation server's heap.
   *
   * `rank` is unique within a snapshot in practice but is not constrained to
   * be, so `person_id` is the tiebreak that makes the order total and paging
   * stable. Served by the `(snapshot_id, rank)` index from migration 0011.
   *
   * THERE IS NO UNPAGED SIBLING, deliberately. `findAllInSnapshot` survived T3
   * as an "internal only, never behind a route" escape hatch and then went
   * uncalled by anything but its own tests — an unbounded `SELECT *` sitting on
   * a repository whose every other read is bounded, one autocomplete away from
   * a controller. A caller that genuinely wants a whole body pages this with
   * `entry_count` from the header; a caller that wants the SIZE reads that
   * header and issues no body query at all.
   */
  async findPageInSnapshot(snapshotId: string, page: PageArgs = {}): Promise<RankingEntryRow[]> {
    const { rows } = await this.pool.query(
      `SELECT * FROM ranking_entries
        WHERE snapshot_id = $1
        ORDER BY rank ASC, person_id
        LIMIT $2 OFFSET $3`,
      [snapshotId, page.limit ?? DEFAULT_ENTRY_LIMIT, page.offset ?? 0],
    );
    return rows.map(rowToEntry);
  }

  /**
   * Called by the merge-subscriber on `personMerged`. Rewrites entries
   * in-place. The composite PK can collide if both the deprecated and
   * survivor already have entries in the same snapshot — in that case
   * we drop the deprecated entry (the survivor is the canonical record
   * and re-aggregation will regenerate a correct combined entry).
   *
   * WHOEVER WIRES THIS UP must also deal with `current_rankings`, in the same
   * transaction. The projection (migration 0014) is keyed on `person_id`, and
   * this method moves entries out from under it: the deprecated id would keep
   * its standings and the survivor would not gain them, so a profile would show
   * a rank nobody holds. `CurrentRankingRepository.applyForSnapshot` rebuilds a
   * list's standings from its snapshot and is the intended repair; a merge that
   * spans many lists wants one call per affected list, or a re-aggregation.
   *
   * There is no production caller for this method today — only the merge
   * subscriber that has not been built — which is precisely why the obligation
   * is written here rather than left to be rediscovered.
   */
  async rewriteAfterMerge(
    executor: Executor,
    args: { survivorId: string; deprecatedId: string },
  ): Promise<number> {
    // First delete deprecated rows that would conflict with survivor rows
    // already present in the same snapshot.
    await executor.query(
      `DELETE FROM ranking_entries
       WHERE person_id = $1
         AND snapshot_id IN (SELECT snapshot_id FROM ranking_entries WHERE person_id = $2)`,
      [args.deprecatedId, args.survivorId],
    );
    const result = await executor.query(
      `UPDATE ranking_entries SET person_id = $1 WHERE person_id = $2`,
      [args.survivorId, args.deprecatedId],
    );
    return result.rowCount ?? 0;
  }
}
