// SnapshotsService — owns the snapshot generation + read API.
//
// `generate()` is called by the weekly cron (and ad-hoc admin) — it
// resolves the policy, runs the aggregator, persists header + entries.
// The other methods are pure read paths over `ranking_snapshots` +
// `ranking_entries`.

import { BadRequestException, ConflictException, Inject, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { clampPage, ENTRY_PAGE_LIMITS, PageEnvelope, Paged, SNAPSHOT_PAGE_LIMITS } from '../../common/pagination';
import { POSTGRES_POOL } from '../../config/postgres-pool';
import { AggregateService } from '../aggregate/aggregate.service';
import { PoliciesService } from '../policies/policies.service';
import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { RankingEntryRepository, RankingEntryRow } from '../../storage/RankingEntryRepository';
import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { RankingListIdentity, RankingListRepository, RankingListRow } from '../../storage/RankingListRepository';
import {
  Discipline,
  RankingSnapshotQuery,
  RankingSnapshotRepository,
  RankingSnapshotRow,
} from '../../storage/RankingSnapshotRepository';

export interface GenerateSnapshotArgs {
  asOfDate: string;
  ageCategoryCode?: string;
  gender?: string;

  /**
   * The governing body publishing this list — 'FED', 'FED-SOUTH',
   * 'FED-SOUTH-D1'. Defaults to the resolved policy name, which is the
   * organisation abbreviation and therefore the federation itself.
   *
   * This is the column that stops a section list overwriting the national one:
   * `policyName` resolves per organisation, so before 0010 every list a
   * federation published shared a single identity and the last one generated
   * won.
   */
  bodyId?: string;

  /** SINGLES | DOUBLES; omit for a list that is not split by discipline. */
  discipline?: Discipline;

  /** NTRP band or level split; omit for juniors, who split by age instead. */
  levelCode?: string;

  /**
   * Human label for the list -- 'Federation South -- Boys 16s'. Metadata, NOT
   * identity: supplying a different one renames the list, it does not fork it,
   * and omitting it leaves whatever label is already stored.
   */
  displayName?: string;

  /**
   * How often this list is expected to publish, in days -- 7 for a weekly list,
   * 28 or 30 for a monthly one. Metadata on the LIST, like `displayName`, and
   * COALESCEd: omitting it keeps whatever is stored rather than clearing it.
   *
   * It is the expectation a cadence gap is measured against. With no cadence
   * recorded, a snapshot still stores the interval to its predecessor but makes
   * no claim about whether that interval was normal -- because it cannot.
   */
  cadenceDays?: number;

  /**
   * Explicit award scope, overriding the default derived from `bodyId`. See
   * AggregateArgs.providerIds.
   */
  providerIds?: string[];

  /**
   * Optional tournament record used purely to resolve the policy. In the
   * common case the caller passes nothing and the policies service
   * returns the default basic policy.
   */
  tournamentRecord?: any;

  /**
   * Restrict the snapshot to awards issued by these authorities.
   * Forwarded to the aggregator; see AggregateArgs.authorityFilter.
   */
  authorityFilter?: string[];

  /**
   * Per-authority multipliers applied to each award's point components
   * before aggregation. Forwarded to AggregateArgs.authorityWeights.
   */
  authorityWeights?: Record<string, number>;
}

/**
 * What `generate` returns: the edition of the requested list, and -- when the
 * policy derives lists from it -- the derived editions published with it.
 */
export type GeneratedSnapshot = RankingSnapshotRow & { derived?: RankingSnapshotRow[] };

type ResolvedPolicy = Awaited<ReturnType<PoliciesService['resolvePolicy']>>;

@Injectable()
export class SnapshotsService {
  private readonly logger = new Logger(SnapshotsService.name);

  constructor(
    @Inject(POSTGRES_POOL) private readonly pool: Pool,
    private readonly policies: PoliciesService,
    private readonly aggregate: AggregateService,
    private readonly snapshots: RankingSnapshotRepository,
    private readonly entries: RankingEntryRepository,
    private readonly awards: PointAwardRepository,
    private readonly lists: RankingListRepository,
    private readonly current: CurrentRankingRepository,
  ) {}

  async generate(args: GenerateSnapshotArgs): Promise<GeneratedSnapshot> {
    const policy = await this.policies.resolvePolicy(args.tournamentRecord ?? {});
    // The body defaults to the policy name because `resolvePolicy` routes on
    // the organisation abbreviation — so an unqualified call still names the
    // federation, and only a caller asking for a SUB-body has to say so.
    const bodyId = args.bodyId ?? policy.policyName;
    const result = await this.aggregate.aggregate({
      policyDefinitions: policy.policyDefinitions,
      policyName: policy.policyName,
      policyVersion: policy.policyVersion,
      asOfDate: args.asOfDate,
      ageCategoryCode: args.ageCategoryCode,
      gender: args.gender,
      // Only forward the body as an award scope when the caller named one.
      // Defaulting the scope to `policy.policyName` would silently narrow
      // every existing caller's pool to a provider id that may never have
      // been stamped on an ingestion run.
      bodyId: args.bodyId,
      providerIds: args.providerIds,
      discipline: args.discipline,
      authorityFilter: args.authorityFilter,
      authorityWeights: args.authorityWeights,
    });

    const identity: RankingListIdentity = {
      policyName: policy.policyName,
      bodyId,
      discipline: args.discipline,
      levelCode: args.levelCode,
      ageCategoryCode: args.ageCategoryCode,
      gender: args.gender,
    };
    const edition = {
      policy,
      asOfDate: args.asOfDate,
      rollingPeriodDays: result.rollingPeriodDays,
      cadenceDays: args.cadenceDays,
    };

    // Log lines describing this generation, held until it commits. A rolled-back
    // generation published nothing, and a log claiming "regenerated" or "N
    // standings written" for it would describe a list nobody can read. Local to
    // the call: the service is a singleton and generations can overlap.
    const logs: (() => void)[] = [];

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const source = await this.publishEdition(client, logs, {
        ...edition,
        identity,
        displayName: args.displayName,
        entries: result.entries,
      });

      // Each derived list (ČTS U16 = U18 filtered by age) is published in the
      // SAME transaction as the edition it was filtered from, so a reader never
      // sees a U18 edition without its U16 extract, or a U16 edition whose
      // source does not exist. Migration 0016. Identity differs from the
      // source's in the age category alone; the display name is the source's
      // and is not copied.
      const derived: RankingSnapshotRow[] = [];
      for (const list of result.derived) {
        const published = await this.publishEdition(client, logs, {
          ...edition,
          identity: { ...identity, ageCategoryCode: list.ageCategoryCode },
          derivedFrom: { listId: source.listId, snapshotId: source.snapshotId, name: list.name },
          entries: list.entries,
        });
        derived.push(published);
      }

      await client.query('COMMIT');

      logs.forEach((line) => line());
      return derived.length ? { ...source, derived } : source;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Write one dated edition of one list, inside the caller's transaction:
   * resolve the list, supersede the revision this replaces, insert the snapshot
   * and its body, record movement, refresh `current_rankings`.
   *
   * Shared by a list computed from awards and by every list derived from it, so
   * a derived list gets the same revision, movement and projection semantics as
   * its source rather than a second copy of them.
   */
  private async publishEdition(
    client: PoolClient,
    logs: (() => void)[],
    input: {
      policy: ResolvedPolicy;
      identity: RankingListIdentity;
      asOfDate: string;
      rollingPeriodDays: number;
      cadenceDays?: number;
      displayName?: string;
      derivedFrom?: { listId: string; snapshotId: string; name: string };
      entries: any[];
    },
  ): Promise<RankingSnapshotRow> {
    const { policy, identity, asOfDate } = input;
    const label = describeList(identity);

    // Resolve the LIST first, in the same transaction (migration 0012). A
    // snapshot is one dated materialisation of a list, so the list has to
    // exist before the snapshot can name it, and both have to commit
    // together or a crash leaves a list with no history or a snapshot
    // pointing at nothing.
    const list = await this.lists.resolve(client, identity, {
      displayName: input.displayName,
      cadenceDays: input.cadenceDays,
      derivedFromListId: input.derivedFrom?.listId,
    });

    // One list, one source of entries. A native generation landing on a derived
    // list, a derived one landing on a native list, or a list derived from two
    // sources would each publish editions of ONE list from two different award
    // pools, alternating with whoever ran last. Refused, and the transaction
    // with it -- the source edition included, so nothing half-publishes.
    const expectedSource = input.derivedFrom?.listId ?? null;
    if (list.derivedFromListId !== expectedSource) {
      throw new ConflictException(
        list.derivedFromListId
          ? `ranking list ${list.listId} (${label}) is derived from list ${list.derivedFromListId}` +
              (expectedSource ? `, not from ${expectedSource}` : `; generate its source instead, which publishes it`)
          : `ranking list ${list.listId} (${label}) is computed from awards, and the policy also derives it ` +
              `(${input.derivedFrom?.name}) from list ${expectedSource}; one list cannot have both sources`,
      );
    }

    if (list.created) {
      const origin = input.derivedFrom ? `, derived from list ${input.derivedFrom.listId}` : '';
      logs.push(() =>
        this.logger.log(`new ranking list ${list.listId}: ${label} under policy ${policy.policyName}${origin}`),
      );
    }

    if (list.endedAt) {
      // A retired list is receiving a snapshot again. Reopen it rather than
      // publishing under a list the schema says is closed -- but say so: the
      // likely causes are an admin ending the wrong list and a scheduled job
      // that nobody told about the retirement, and both are invisible if
      // this is done quietly.
      logs.push(() =>
        this.logger.warn(
          `ranking list ${list.listId} was ended at ${list.endedAt} and is being reopened by a snapshot for ${asOfDate}`,
        ),
      );
      await this.lists.reopen(client, list.listId);
    }

    // The snapshot this generation's movement is measured against: the
    // newest CURRENT snapshot of THIS list strictly before this date. Since
    // migration 0012 that is one indexed range scan on list_id -- not the
    // seven-column self-join with IS NOT DISTINCT FROM traps it used to be,
    // and not a tuple re-derived here.
    const previous = await this.snapshots.findPrevious(client, list.listId, asOfDate);

    // Retire the revision this generation replaces, if there is one, BEFORE
    // inserting its successor -- `ranking_snapshots_list_as_of_current` admits
    // one live row per (list, date) and a partial unique index cannot be
    // deferred to commit.
    const replaced = await this.snapshots.supersedeCurrent(client, list.listId, asOfDate);

    const snapshot = await this.snapshots.insert(client, {
      listId: list.listId,
      policyName: policy.policyName,
      policyVersion: policy.policyVersion,
      asOfDate,
      // A regeneration MINTS A NEW snapshot_id rather than overwriting the
      // body under the old one. That is what makes movement reproducible --
      // the ranks a published delta was computed from survive the recompute --
      // and it is what finally makes `Cache-Control: immutable` on
      // GET /snapshots/:id true rather than aspirational.
      revision: (replaced?.revision ?? 0) + 1,
      priorSnapshotId: previous?.snapshotId,
      priorAsOfDate: previous?.asOfDate,
      // Recorded so the boundary is a stored fact rather than a read-time
      // comparison. Decision 4: movement across a rules revision is partly an
      // artefact of the rules changing, and must be flagged, never presented
      // silently. Nothing else in the schema records that a boundary existed.
      priorPolicyVersion: previous?.policyVersion,
      // The expectation in force NOW, copied onto the row, so that correcting
      // a list's cadence next year cannot reclassify a delta published today.
      cadenceDays: list.cadenceDays ?? undefined,
      // Taken from the resolved LIST, not from the request, so the denormalised
      // identity columns cannot disagree with the list they belong to. The
      // database refuses a disagreement anyway (migration 0012's trigger);
      // deriving them here means the generator never asks it to.
      bodyId: list.bodyId,
      discipline: list.discipline ?? undefined,
      levelCode: list.levelCode ?? undefined,
      ageCategoryCode: list.ageCategoryCode ?? undefined,
      gender: list.gender ?? undefined,
      entryCount: input.entries.length,
      rollingPeriodDays: input.rollingPeriodDays,
      derivedFromSnapshotId: input.derivedFrom?.snapshotId,
    });

    const entryInserts = input.entries.map((entry: any, index: number) => ({
      snapshotId: snapshot.snapshotId,
      rank: entry.rank ?? index + 1,
      personId: entry.personId,
      totalPoints: entry.totalPoints,
      // `countingResults` on the entry is the contributing awards; the column
      // stores how many of them there were.
      countingResults: entry.countingResults?.length ?? 0,
      bucketTotals: resolveBucketTotals(entry),
      meetsMinimum: !!entry.meetsMinimum,
    }));

    this.warnOnMissingBucketTotals(entryInserts, policy.policyDefinitions);

    // The body goes onto a snapshot_id that did not exist a statement ago, so
    // there is nothing to union with and nothing to delete first. That is the
    // second thing revisions buy: B3 -- regeneration leaving people who
    // dropped off the list still on it, while entry_count was overwritten
    // with the new, smaller count -- is now structurally impossible rather
    // than prevented by remembering to delete.
    const inserted = await this.entries.bulkInsert(client, entryInserts);

    // Movement, recorded inside the SAME transaction as the body it describes.
    // Deriving it at read time is what migration 0013 exists to stop: a delta
    // computed later is measured against whatever the prior snapshot says
    // THEN, and a published movement that cannot be reproduced is a number a
    // federation cannot defend.
    const moved = previous ? await this.entries.applyPriorRanks(client, snapshot.snapshotId, previous.snapshotId) : 0;

    // The per-person projection, refreshed in the SAME transaction as the body
    // it summarises (migration 0014). Not a follow-up job: a projection
    // refreshed afterwards is wrong in between, and "wrong for a moment" on
    // the route a player refreshes is just wrong.
    //
    // It is a no-op for a BACKDATED generation — re-issuing last month's list
    // must not move anybody's current standing backwards — and the guard for
    // that lives in SQL, so it holds for every writer rather than only this
    // one.
    const projected = await this.current.applyForSnapshot(client, snapshot.snapshotId);

    logs.push(() => {
      if (replaced) {
        this.logger.log(
          `regenerated ${label} for ${asOfDate}: revision ${replaced.revision} -> ` +
            `${snapshot.revision}; snapshot ${replaced.snapshotId} superseded by ${snapshot.snapshotId} ` +
            `(${replaced.entryCount} -> ${inserted} entries)`,
        );
      }
      this.logMovement(snapshot, previous, inserted, moved);
      if (projected.applied) {
        // `removed` is the count that matters operationally: those are people
        // who were on this list and are not any more. A sudden large number is
        // either a real cull or a scoping bug in the aggregator, and both are
        // worth being able to see after the fact.
        this.logger.log(
          `current_rankings for list ${list.listId}: ${projected.written} standing(s) written, ` +
            `${projected.removed} removed`,
        );
      } else {
        this.logger.log(
          `current_rankings untouched: ${asOfDate} is not the newest published date on list ${list.listId}`,
        );
      }
    });

    return snapshot;
  }

  /**
   * Retire a list: `POST /rankings/lists/:listId/end`. Writes `ended_at` and
   * nothing else -- no snapshot is touched, and a retired list's history stays
   * readable.
   *
   * Ending a SOURCE list ends every list derived from it, at the same moment:
   * a derived list is published only by its source's generation, so it cannot
   * outlive it. Ending a DERIVED list on its own is refused: the next source
   * generation would reopen it, so the request could not mean what it says.
   * To stop publishing a derived list, remove it from the policy's
   * `derivedRankings`, or end its source.
   */
  async endList(listId: string, at?: string): Promise<{ list: RankingListRow; derived: RankingListRow[] }> {
    if (at !== undefined && Number.isNaN(Date.parse(at))) {
      throw new BadRequestException(`endedAt is not a timestamp: ${at}`);
    }
    const existing = await this.lists.find(listId);
    if (!existing) throw new NotFoundException(`ranking list not found: ${listId}`);
    if (existing.derivedFromListId) {
      throw new ConflictException(
        `ranking list ${listId} is derived from list ${existing.derivedFromListId} and is published by its ` +
          `generation; end the source list, or remove the derived ranking from the policy`,
      );
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const list = (await this.lists.end(client, listId, at)) as RankingListRow;
      const derived = await this.lists.endDerivedFrom(client, listId, list.endedAt as string);
      await client.query('COMMIT');
      this.logger.log(
        `ranking list ${listId} ended at ${list.endedAt}` +
          (derived.length
            ? `, with ${derived.length} derived list(s): ${derived.map((d) => d.listId).join(', ')}`
            : ''),
      );
      return { list, derived };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Say what movement this generation recorded, and say loudly when the delta
   * it just published is qualified.
   *
   * A policy-version boundary and a cadence gap are both cases where the
   * numbers are correct and the OBVIOUS reading of them is wrong -- part of the
   * change is the rules moving, or the window is two weeks and not one. The
   * columns carry that to a client, but a generation run that quietly crosses a
   * rules revision is exactly the event an operator wants to have seen without
   * going looking (architectural standard A2: a fail-soft that does not surface
   * is a fail-silent).
   */
  private logMovement(
    snapshot: RankingSnapshotRow,
    previous: RankingSnapshotRow | null,
    inserted: number,
    moved: number,
  ): void {
    if (!previous) {
      this.logger.log(
        `snapshot ${snapshot.snapshotId} has no predecessor on list ${snapshot.listId}: ` +
          `${inserted} entr${inserted === 1 ? 'y' : 'ies'}, no movement recorded`,
      );
      return;
    }

    this.logger.log(
      `snapshot ${snapshot.snapshotId}: ${moved}/${inserted} entries carry a prior rank from ` +
        `${previous.snapshotId} (${previous.asOfDate}, ${snapshot.movementIntervalDays} day interval); ` +
        `${inserted - moved} new to the list`,
    );

    if (snapshot.policyVersionChanged) {
      this.logger.warn(
        `movement on list ${snapshot.listId} for ${snapshot.asOfDate} SPANS A POLICY REVISION ` +
          `(${previous.policyVersion} -> ${snapshot.policyVersion}): part of every delta in this snapshot is ` +
          `an artefact of the rules changing and must not be presented as movement alone`,
      );
    }

    if (snapshot.cadenceGap) {
      this.logger.warn(
        `movement on list ${snapshot.listId} for ${snapshot.asOfDate} spans ${snapshot.movementIntervalDays} days ` +
          `against an expected cadence of ${snapshot.cadenceDays}: this delta covers more than one publication ` +
          `period and must not be presented as one`,
      );
    }
  }

  /**
   * A bucketed POLICY whose entries yield no bucket totals is the exact failure
   * that emptied this column once already, silently. Keyed off the policy
   * rather than off `entry.bucketBreakdown`: whenever a breakdown is present
   * the derivation always succeeds, so a breakdown-keyed check could never
   * report dirty. What must stay visible is the aggregator ceasing to emit
   * either shape while the policy still declares buckets.
   */
  private warnOnMissingBucketTotals(inserts: { bucketTotals: unknown }[], policyDefinitions: any): void {
    const countingBuckets = policyDefinitions?.rankingPoints?.aggregationRules?.countingBuckets;
    if (!Array.isArray(countingBuckets) || !countingBuckets.length) return;
    if (!inserts.length) return;

    const missing = inserts.filter((insert) => insert.bucketTotals === undefined).length;
    if (!missing) return;

    this.logger.warn(
      `bucket_totals missing for ${missing}/${inserts.length} entries although the policy declares ` +
        `${countingBuckets.length} counting bucket(s) — the aggregator emitted neither bucketTotals nor bucketBreakdown`,
    );
  }

  /**
   * List snapshot headers. Paged — every filter here is optional, so the
   * unpaged form answered a parameterless GET with every header ever generated.
   */
  async list(query: RankingSnapshotQuery, page: PageEnvelope = {}): Promise<Paged<RankingSnapshotRow>> {
    const { limit, offset } = clampPage(page, SNAPSHOT_PAGE_LIMITS);
    const [data, total] = await Promise.all([
      this.snapshots.list({ ...query, limit, offset }),
      this.snapshots.countList(query),
    ]);
    return { data, pagination: { limit, offset, total } };
  }

  /**
   * One list: the header, and a page of its body in rank order.
   *
   * `entries` is a PAGE, not the whole list — `pagination.total` and the
   * header's own `entryCount` both say how big the list actually is. The
   * unpaged form was ~8 MB of JSON for a large national list, on a `@Public()`
   * route, buffered a second time in the proxy.
   */
  async get(
    snapshotId: string,
    page: PageEnvelope = {},
  ): Promise<{ snapshot: RankingSnapshotRow; entries: RankingEntryRow[]; pagination: Paged<never>['pagination'] }> {
    const snapshot = await this.snapshots.find(snapshotId);
    if (!snapshot) throw new NotFoundException(`snapshot not found: ${snapshotId}`);
    const { limit, offset } = clampPage(page, ENTRY_PAGE_LIMITS);
    const entries = await this.entries.findPageInSnapshot(snapshotId, { limit, offset });
    // `entry_count` is written by `generate` in the same transaction as the
    // body, so it is the total without a second count query.
    return { snapshot, entries, pagination: { limit, offset, total: snapshot.entryCount } };
  }

  async getPersonInSnapshot(
    snapshotId: string,
    personId: string,
  ): Promise<{ snapshot: RankingSnapshotRow; entry: RankingEntryRow; tournamentResults: any[] }> {
    const snapshot = await this.snapshots.find(snapshotId);
    if (!snapshot) throw new NotFoundException(`snapshot not found: ${snapshotId}`);
    const entry = await this.entries.findOneInSnapshot(snapshotId, personId);
    if (!entry) throw new NotFoundException(`person ${personId} not in snapshot ${snapshotId}`);
    // tournamentResults breakdown comes from the awards table — every
    // award that contributed to this person's entry within the snapshot's
    // rolling window.
    const tournamentResults = await this.awards.findByPersonId(personId);
    return { snapshot, entry, tournamentResults };
  }
}

/** Log-line description of a list; every axis it is split on. */
function describeList(identity: RankingListIdentity): string {
  const axes = [identity.ageCategoryCode, identity.gender, identity.discipline, identity.levelCode].filter(Boolean);
  return axes.length ? `${identity.bodyId} ${axes.join('/')}` : identity.bodyId;
}

/**
 * `bucketTotals` is the summary view of `bucketBreakdown`. factory emits both as
 * of the RankingListEntry reconciliation; the pinned 6.37.0 emits only the
 * breakdown, so derive the summary whenever it is absent.
 *
 * Returns undefined rather than {} when a policy defines no buckets, so the
 * repository stores NULL instead of an empty object that would read like a
 * computed result.
 */
function resolveBucketTotals(entry: any): Record<string, number> | undefined {
  if (entry?.bucketTotals) return entry.bucketTotals;

  const breakdown = entry?.bucketBreakdown;
  if (!Array.isArray(breakdown) || !breakdown.length) return undefined;

  const totals: Record<string, number> = {};
  for (const [index, bucket] of breakdown.entries()) {
    // Mirrors the factory's positional fallback for an unnamed bucket.
    const name = bucket?.bucketName ?? `bucket-${index}`;
    totals[name] = (totals[name] ?? 0) + (bucket?.bucketTotal ?? 0);
  }
  return totals;
}
