// RankingSnapshotRepository — owns `ranking_snapshots`. The header
// row for a materialized ranking list. Body rows live in
// ranking_entries (RankingEntryRepository).

import { Inject, Injectable } from '@nestjs/common';
import { randomUUID } from 'crypto';
import { Pool, PoolClient } from 'pg';

import { dateColumnToIso } from '../common/calendarDate';
import { POSTGRES_POOL } from '../config/postgres-pool';

export type Discipline = 'SINGLES' | 'DOUBLES';

export interface RankingSnapshotInsert {
  /**
   * The list this snapshot is a dated materialisation OF (migration 0012).
   * Resolved by RankingListRepository.resolve before the snapshot is written;
   * it is not optional, because a snapshot with no list is a list nobody can
   * find.
   *
   * The identity columns below are ALSO stored here, denormalised for query
   * locality, and a trigger refuses any row whose columns disagree with this
   * list. A composite foreign key cannot do that job: four of the six identity
   * columns are nullable, and a NULL anywhere in a MATCH SIMPLE key switches
   * the constraint off entirely. Measured -- see migration 0012.
   */
  listId: string;
  policyName: string;
  policyVersion: string;
  asOfDate: string;
  /**
   * The governing body whose list this is — 'FED', 'FED-SOUTH',
   * 'FED-SOUTH-D1'. Part of the snapshot's identity: without it every
   * list a federation publishes collapses onto its single `policyName` and
   * the section list overwrites the national one.
   */
  bodyId: string;
  /** Omit for a list that is not split by discipline. */
  discipline?: Discipline;
  /** NTRP band or level split; omit for juniors, who split by age instead. */
  levelCode?: string;
  ageCategoryCode?: string;
  gender?: string;
  entryCount: number;
  rollingPeriodDays: number;

  /**
   * Which regeneration of this dated list this row is (migration 0013).
   * Defaults to 1. The caller passes `supersedeCurrent(...).revision + 1`; it
   * is not derived here because superseding the previous revision and minting
   * the next one have to happen in one transaction the caller owns.
   */
  revision?: number;

  /**
   * The snapshot this one's movement was computed against — the previous
   * CURRENT snapshot of the same list. All three `prior*` fields travel
   * together: a CHECK refuses a row carrying some of them.
   */
  priorSnapshotId?: string;
  priorAsOfDate?: string;
  priorPolicyVersion?: string;

  /**
   * The list's publication cadence as it stood at generation, copied from
   * `ranking_lists.cadence_days`. Copied rather than joined so that correcting
   * a list's cadence later cannot retroactively reclassify a delta that has
   * already been published. Undefined means the cadence is unknown, and
   * `cadenceGap` is then null rather than false.
   */
  cadenceDays?: number;

  /**
   * For an edition of a DERIVED list (migration 0016): the source edition it
   * was filtered from -- that exact revision, so a derived rank can always be
   * traced to the body it came from. Omitted for a list computed from awards.
   */
  derivedFromSnapshotId?: string;
}

export interface RankingSnapshotRow {
  snapshotId: string;
  listId: string;
  policyName: string;
  policyVersion: string;
  asOfDate: string;
  bodyId: string;
  discipline: Discipline | null;
  levelCode: string | null;
  ageCategoryCode: string | null;
  gender: string | null;
  generatedAt: string;
  entryCount: number;
  rollingPeriodDays: number;

  /** 1 for a first generation; incremented by each regeneration. */
  revision: number;
  /** Non-null once a later revision has replaced this one. */
  supersededAt: string | null;

  priorSnapshotId: string | null;
  priorAsOfDate: string | null;
  priorPolicyVersion: string | null;
  cadenceDays: number | null;

  /**
   * Days between this snapshot and the one its movement was computed against.
   * Null when there was no prior. Generated in the database from
   * `as_of_date - prior_as_of_date`, so it cannot disagree with either.
   */
  movementIntervalDays: number | null;
  /**
   * True when the prior snapshot was generated under a DIFFERENT policy
   * version — part of every delta in this snapshot is then an artefact of the
   * rules changing rather than of anyone playing, and decision 4 says that must
   * be flagged rather than silently presented.
   *
   * Null, not false, when there was no prior: "nothing was compared" is not
   * "something was compared and the rules held".
   */
  policyVersionChanged: boolean | null;
  /**
   * True when the interval to the prior snapshot is not the list's expected
   * cadence — a two-week delta must not be presented as one week's movement.
   * Null when there is no prior or the list has no recorded cadence.
   */
  cadenceGap: boolean | null;

  /** The source edition this one was filtered from; null unless the list is derived. */
  derivedFromSnapshotId: string | null;
}

export interface RankingSnapshotQuery {
  /** The whole dated history of one list -- the cheapest form of this query. */
  listId?: string;
  policyName?: string;
  policyVersion?: string;
  bodyId?: string;
  discipline?: Discipline;
  levelCode?: string;
  ageCategoryCode?: string;
  gender?: string;
  asOfDate?: string;
  /**
   * Include revisions that a later regeneration has replaced. Off by default:
   * a browse must answer with the list as it stands, not with every attempt at
   * it. Migration 0013.
   */
  includeSuperseded?: boolean;
  /** Page size. Clamped by the caller (SnapshotsService) before it reaches here. */
  limit?: number;
  offset?: number;
}

type Executor = Pool | PoolClient;


export function rowToSnapshot(row: any): RankingSnapshotRow {
  return {
    snapshotId: row.snapshot_id,
    listId: row.list_id,
    policyName: row.policy_name,
    policyVersion: row.policy_version,
    asOfDate: dateColumnToIso(row.as_of_date) as string,
    bodyId: row.body_id,
    discipline: row.discipline,
    levelCode: row.level_code,
    ageCategoryCode: row.age_category_code,
    gender: row.gender,
    generatedAt: row.generated_at,
    entryCount: row.entry_count,
    rollingPeriodDays: row.rolling_period_days,
    revision: row.revision,
    supersededAt: row.superseded_at ?? null,
    priorSnapshotId: row.prior_snapshot_id ?? null,
    priorAsOfDate: dateColumnToIso(row.prior_as_of_date),
    priorPolicyVersion: row.prior_policy_version ?? null,
    cadenceDays: row.cadence_days ?? null,
    movementIntervalDays: row.movement_interval_days ?? null,
    policyVersionChanged: row.policy_version_changed ?? null,
    cadenceGap: row.cadence_gap ?? null,
    derivedFromSnapshotId: row.derived_from_snapshot_id ?? null,
  };
}

/**
 * Default page size for `list`. A header is small, but the number of them is
 * unbounded over time and this method is reachable from a `@Public()` route.
 */
const DEFAULT_LIST_LIMIT = 100;

/**
 * The WHERE clause for `list` and `countList`, built once.
 *
 * Two copies of this predicate would be a divergence waiting to happen: the
 * pagination envelope's `total` has to describe the same rows the page came
 * from, and a filter added to one copy and not the other is invisible until a
 * page count disagrees with the page.
 */
function buildListPredicate(query: RankingSnapshotQuery): { conditions: string[]; params: any[] } {
  const conditions: string[] = [];
  const params: any[] = [];
  const eq = (column: string, value: unknown) => {
    params.push(value);
    conditions.push(`${column} = $${params.length}`);
  };

  if (query.listId) eq('list_id', query.listId);
  if (query.policyName) eq('policy_name', query.policyName);
  if (query.policyVersion) eq('policy_version', query.policyVersion);
  if (query.bodyId) eq('body_id', query.bodyId);
  if (query.discipline !== undefined) eq('discipline', query.discipline);
  if (query.levelCode !== undefined) eq('level_code', query.levelCode);
  if (query.ageCategoryCode !== undefined) eq('age_category_code', query.ageCategoryCode);
  if (query.gender !== undefined) eq('gender', query.gender);
  if (query.asOfDate) eq('as_of_date', query.asOfDate);
  // Superseded revisions are history, not the list. A browse that returned them
  // by default would show one date twice with no way to tell which row a reader
  // is looking at — the same shape as the defect T8 fixed on the person read.
  if (!query.includeSuperseded) conditions.push('superseded_at IS NULL');

  return { conditions, params };
}

@Injectable()
export class RankingSnapshotRepository {
  constructor(@Inject(POSTGRES_POOL) private readonly pool: Pool) {}

  /**
   * Write a snapshot row. Migration 0013 made this a plain INSERT: it is never
   * an upsert any more, because a regeneration mints a NEW `snapshot_id` beside
   * the superseded one rather than overwriting it in place.
   *
   * That is what makes `Cache-Control: immutable` on GET /snapshots/:id true —
   * the body at a given id can no longer change — and what keeps a published
   * movement reproducible: the ranks a delta was computed from are still there
   * after a recompute.
   *
   * The caller must have superseded the current revision of the same
   * (list, date) first, in the same transaction. `ranking_snapshots_list_as_of_current`
   * is UNIQUE over (list_id, as_of_date) WHERE superseded_at IS NULL, so
   * forgetting to is a unique violation rather than a second live row. Two
   * generators racing on one dated list is likewise a violation and not a
   * silent interleave, which is the behaviour that was wanted: the previous
   * ON CONFLICT DO UPDATE let the loser's entry_count land on the winner's body.
   */
  async insert(executor: Executor, input: RankingSnapshotInsert): Promise<RankingSnapshotRow> {
    const snapshotId = randomUUID();
    const { rows } = await executor.query(
      `INSERT INTO ranking_snapshots (
         snapshot_id, policy_name, policy_version, as_of_date, body_id,
         discipline, level_code, age_category_code, gender,
         entry_count, rolling_period_days, list_id,
         revision, prior_snapshot_id, prior_as_of_date, prior_policy_version, cadence_days,
         derived_from_snapshot_id
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
       RETURNING *`,
      [
        snapshotId,
        input.policyName,
        input.policyVersion,
        input.asOfDate,
        input.bodyId,
        input.discipline ?? null,
        input.levelCode ?? null,
        input.ageCategoryCode ?? null,
        input.gender ?? null,
        input.entryCount,
        input.rollingPeriodDays,
        input.listId,
        input.revision ?? 1,
        input.priorSnapshotId ?? null,
        input.priorAsOfDate ?? null,
        input.priorPolicyVersion ?? null,
        input.cadenceDays ?? null,
        input.derivedFromSnapshotId ?? null,
      ],
    );
    return rowToSnapshot(rows[0]);
  }

  /**
   * The snapshot a new one for `asOfDate` should measure movement against: the
   * newest CURRENT snapshot of the same list strictly before that date.
   *
   * This is the query migration 0012 exists to make possible. Before `list_id`
   * it was a seven-column self-join whose four nullable columns need
   * IS NOT DISTINCT FROM at every call site, and a call site writing `=`
   * silently matched nothing — a list would simply never appear to have a
   * predecessor, and every entry on it would read as new.
   *
   * Superseded revisions are excluded: movement is measured against what was
   * PUBLISHED, and a revision that has been replaced was not, by the time this
   * generation runs. Served by `ranking_snapshots_list_as_of_current` as a
   * backwards range scan that stops on the first row.
   */
  async findPrevious(executor: Executor, listId: string, asOfDate: string): Promise<RankingSnapshotRow | null> {
    const { rows } = await executor.query(
      `SELECT * FROM ranking_snapshots
        WHERE list_id = $1
          AND as_of_date < $2
          AND superseded_at IS NULL
        ORDER BY as_of_date DESC
        LIMIT 1`,
      [listId, asOfDate],
    );
    return rows[0] ? rowToSnapshot(rows[0]) : null;
  }

  /**
   * The newest CURRENT snapshot of a list dated on or before `date` -- the
   * edition that was published as of that day. Quality-win ranks are read from
   * it (R4): an opponent's rank as of tournament start, never one published
   * after the tournament began.
   */
  async findLatestOnOrBefore(executor: Executor, listId: string, date: string): Promise<RankingSnapshotRow | null> {
    const { rows } = await executor.query(
      `SELECT * FROM ranking_snapshots
        WHERE list_id = $1
          AND as_of_date <= $2
          AND superseded_at IS NULL
        ORDER BY as_of_date DESC
        LIMIT 1`,
      [listId, date],
    );
    return rows[0] ? rowToSnapshot(rows[0]) : null;
  }

  /** The live revision of one dated list, or null if it has never been generated. */
  async findCurrent(executor: Executor, listId: string, asOfDate: string): Promise<RankingSnapshotRow | null> {
    const { rows } = await executor.query(
      `SELECT * FROM ranking_snapshots
        WHERE list_id = $1 AND as_of_date = $2 AND superseded_at IS NULL`,
      [listId, asOfDate],
    );
    return rows[0] ? rowToSnapshot(rows[0]) : null;
  }

  /**
   * Retire the current revision of one dated list and return it, so the caller
   * knows which revision number the replacement takes.
   *
   * Called BEFORE the replacement is inserted, never after. The partial unique
   * index admits exactly one row per (list, date) with `superseded_at IS NULL`,
   * and a unique INDEX cannot be deferred to commit — a unique CONSTRAINT can,
   * but a constraint cannot be partial — so inserting first would fail on the
   * transient second live row rather than at COMMIT. That ordering is also why
   * supersession is a timestamp and not a `superseded_by` FK: the FK's target
   * would have to exist first, which forces exactly the order that breaks.
   */
  async supersedeCurrent(executor: Executor, listId: string, asOfDate: string): Promise<RankingSnapshotRow | null> {
    const { rows } = await executor.query(
      `UPDATE ranking_snapshots
          SET superseded_at = now()
        WHERE list_id = $1 AND as_of_date = $2 AND superseded_at IS NULL
        RETURNING *`,
      [listId, asOfDate],
    );
    return rows[0] ? rowToSnapshot(rows[0]) : null;
  }

  async find(snapshotId: string): Promise<RankingSnapshotRow | null> {
    const { rows } = await this.pool.query(`SELECT * FROM ranking_snapshots WHERE snapshot_id = $1`, [snapshotId]);
    return rows[0] ? rowToSnapshot(rows[0]) : null;
  }

  async list(query: RankingSnapshotQuery = {}): Promise<RankingSnapshotRow[]> {
    const { conditions, params } = buildListPredicate(query);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';

    // LIMIT/OFFSET are always applied. Every filter on this method is optional,
    // so before B4 was fixed a parameterless GET on a @Public() route returned
    // every snapshot header ever generated. `snapshot_id` is the tiebreak:
    // (as_of_date, generated_at) is not unique, and a non-deterministic order
    // makes OFFSET paging silently skip and repeat rows.
    params.push(query.limit ?? DEFAULT_LIST_LIMIT);
    const limitParam = `$${params.length}`;
    params.push(query.offset ?? 0);
    const offsetParam = `$${params.length}`;

    const { rows } = await this.pool.query(
      `SELECT * FROM ranking_snapshots ${where}
        ORDER BY as_of_date DESC, generated_at DESC, snapshot_id
        LIMIT ${limitParam} OFFSET ${offsetParam}`,
      params,
    );
    return rows.map(rowToSnapshot);
  }

  /** Total matching rows, for the pagination envelope. Same predicate as `list`. */
  async countList(query: RankingSnapshotQuery = {}): Promise<number> {
    const { conditions, params } = buildListPredicate(query);
    const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const { rows } = await this.pool.query(`SELECT count(*)::int AS total FROM ranking_snapshots ${where}`, params);
    return rows[0]?.total ?? 0;
  }
}
