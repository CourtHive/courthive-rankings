// MergeRepairService — what `personMerged` actually costs this service.
//
// When courthive-persons merges two person records, everything rankings has
// filed under the deprecated id is now filed under a name nobody holds. FOUR
// tables carry a person_id and all four must move together:
//
//   point_awards      the durable facts. Moving these is what makes the NEXT
//                     aggregation produce a correct combined list.
//   ranking_entries   the published bodies. Moving these makes the history
//                     already published reachable from the surviving id.
//   current_rankings  the projection migration 0014 added, keyed
//                     (person_id, list_id). It is NOT derived at read time, so
//                     it does not follow the entries by itself.
//   match_results     who beat whom (migration 0018), on either side, for the
//                     headToHead tiebreak. Left behind, a merged player's
//                     meetings are split across two ids and a tie the
//                     survivor should win by head-to-head is left level.
//
// A fourth table, `persons_observed`, is touched only to FILL A GAP: if the
// survivor has no observation of their own, the deprecated one moves across, and
// an existing survivor row is never overwritten. It carries no standing, so it
// is not one of the four — but it is the only place this service holds a name
// or a birth date, and losing it makes the survivor render as `(Person …)` on
// the public page and vanish from age-filtered derived lists.
//
// current_rankings is the one that makes this a transaction rather than three
// statements. `RankingEntryRepository.rewriteAfterMerge` moves entries out from
// under the projection: left alone, the deprecated id keeps its standings and
// the survivor never gains them, so a profile page shows a rank nobody holds
// and a list shows a person who is not on it. The obligation was written onto
// `rewriteAfterMerge` by T5 precisely because there was no caller to write it
// into. This is that caller.
//
// ONE TRANSACTION, and the reason is not tidiness. A crash between the awards
// rewrite and the projection refresh leaves the service in a state no later
// event repairs: the merge event has been consumed, so a reconnect with
// `?since=` will not replay it, and nothing else recomputes the projection
// until that list is next generated. Half a merge is worse than none, because
// none is visible.
//
// WHAT THIS DELIBERATELY DOES NOT DO is invent a combined standing. See
// `repair` below.

import { Inject, Injectable, Logger } from '@nestjs/common';
import { Pool, PoolClient } from 'pg';

import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { MatchResultRepository } from '../../storage/MatchResultRepository';
import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { POSTGRES_POOL } from '../../config/postgres-pool';

export interface MergeArgs {
  survivorId: string;
  deprecatedId: string;
}

export interface MergeRepairResult {
  /** `point_awards` rows moved onto the survivor. */
  awardsRewritten: number;
  /** `ranking_entries` rows moved onto the survivor. */
  entriesRewritten: number;
  /** `match_results` sides (winner or loser) moved onto the survivor. */
  matchResultsRewritten: number;
  /**
   * `match_results` rows DELETED because the two merged ids had played each
   * other: after the merge that is a match against oneself, which no
   * head-to-head comparison can use.
   */
  selfMatchesDropped: number;
  /**
   * `ranking_entries` rows DROPPED because both people already held an entry in
   * the same snapshot. See `repair` — this is a count that needs re-aggregation
   * to resolve, not an error.
   */
  entriesDropped: number;
  /** Lists whose standings were rebuilt from their current snapshot. */
  listsRefreshed: number;
  /** Standings written or rewritten across those lists. */
  standingsWritten: number;
  /** Standings removed across those lists — people no longer in the body. */
  standingsRemoved: number;
  /**
   * Standings still filed under the deprecated id after the refresh, swept.
   * Expected to be ZERO; anything else means the projection had drifted from
   * `ranking_entries` before the merge arrived, which is worth knowing.
   */
  staleStandingsSwept: number;
  /**
   * True when the deprecated id held this service's only observation of the
   * person and it was moved onto the survivor. False when the survivor already
   * had one (nothing to do, and nothing overwritten) or when neither did.
   */
  observationMoved: boolean;
}

@Injectable()
export class MergeRepairService {
  private readonly logger = new Logger(MergeRepairService.name);

  constructor(
    @Inject(POSTGRES_POOL) private readonly pool: Pool,
    private readonly awards: PointAwardRepository,
    private readonly entries: RankingEntryRepository,
    private readonly current: CurrentRankingRepository,
    private readonly matchResults: MatchResultRepository,
  ) {}

  /**
   * Move everything the deprecated id holds onto the survivor, atomically.
   *
   * ORDER: read the pre-state, rewrite the awards, rewrite the entries, rebuild
   * the projection for every affected list, sweep. `entriesDropped` is the part
   * that genuinely cannot move — it counts the rows `rewriteAfterMerge`'s
   * collision DELETE is about to remove, so counting it afterwards reports
   * zero every time. The snapshot set is read alongside it so both describe one
   * consistent pre-state; that one would in fact survive being read later,
   * because the set is a union over BOTH ids and the survivor still holds every
   * affected snapshot after the rewrite. Said out loud because the reverse was
   * assumed here first and the test disagreed.
   *
   * WHAT IT DOES NOT DO: combine two standings. When both people already held
   * an entry in one snapshot the composite PK collides, and
   * `RankingEntryRepository.rewriteAfterMerge` drops the deprecated row. That
   * is the only defensible move available here. Summing the two ranks is wrong
   * — the same tournament can appear in both people's results, so shared
   * results double-count — and keeping the better of the two is wrong for the
   * same reason plus arbitrarily. A correct combined entry exists only as the
   * output of re-aggregating the merged award pool, which is what moving
   * `point_awards` sets up and what the next generation of that list produces.
   * So the honest outcome is: the survivor keeps the standing they already had,
   * the deprecated standing disappears, `entriesDropped` says how many did, and
   * the log says which lists are now waiting on a re-aggregation.
   *
   * IDEMPOTENT. Every statement is "rows where person_id = deprecated", so a
   * replayed event finds nothing to move and the projection refresh recomputes
   * the same rows it already holds. That matters because the SSE producer
   * replays from `?since=` and its own `merge_events` log; a consumer that
   * could not survive seeing an event twice would corrupt on every reconnect.
   */
  async repair(args: MergeArgs): Promise<MergeRepairResult> {
    // A self-merge would be catastrophic rather than harmless: with
    // survivor === deprecated, the collision DELETE inside
    // `rewriteAfterMerge` matches every snapshot the person is in, and it
    // would delete their entire ranking history. Refuse it here rather than
    // trusting the producer never to emit one.
    if (!args.survivorId || !args.deprecatedId) {
      throw new Error(`merge repair: both ids are required (survivor=${args.survivorId} deprecated=${args.deprecatedId})`);
    }
    if (args.survivorId === args.deprecatedId) {
      throw new Error(`merge repair: survivor and deprecated are the same id (${args.survivorId})`);
    }

    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');

      const snapshotIds = await this.affectedSnapshotIds(client, args);
      const entriesDropped = await this.countColliding(client, args);
      const observationMoved = await this.moveObservationIfSurvivorHasNone(client, args);

      const awardsRewritten = await this.awards.rewriteAfterMerge(client, args);
      const entriesRewritten = await this.entries.rewriteAfterMerge(client, args);
      const matches = await this.matchResults.rewriteAfterMerge(client, args);

      // One rebuild per affected snapshot. `applyForSnapshot` is a no-op for a
      // snapshot that is not its list's current one (a superseded revision, or
      // a backdated generation), which is exactly right: `current_rankings`
      // only ever reflects the live snapshot, so a historical entry moving
      // between ids changes nothing there.
      let listsRefreshed = 0;
      let standingsWritten = 0;
      let standingsRemoved = 0;
      for (const snapshotId of snapshotIds) {
        const refreshed = await this.current.applyForSnapshot(client, snapshotId);
        if (!refreshed.applied) continue;
        listsRefreshed += 1;
        standingsWritten += refreshed.written;
        standingsRemoved += refreshed.removed;
      }

      // Belt and braces, and it earns its place. The refresh above deletes the
      // deprecated id's standing on every list it rebuilds, which covers every
      // list the deprecated id had an ENTRY on. A projection row without a
      // matching entry — drift, from before this repair existed — would be
      // invisible to that and would keep answering the profile read. The
      // invariant this method is for is "after a merge, the deprecated id holds
      // nothing anywhere", so assert it in SQL rather than infer it.
      const swept = await client.query(`DELETE FROM current_rankings WHERE person_id = $1`, [args.deprecatedId]);
      const staleStandingsSwept = swept.rowCount ?? 0;

      await client.query('COMMIT');

      const result: MergeRepairResult = {
        awardsRewritten,
        entriesRewritten,
        matchResultsRewritten: matches.rewritten,
        selfMatchesDropped: matches.selfMatchesDropped,
        entriesDropped,
        listsRefreshed,
        standingsWritten,
        standingsRemoved,
        staleStandingsSwept,
        observationMoved,
      };
      this.log(args, result);
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Every snapshot either person appears in.
   *
   * The union with `current_rankings` is not redundant with the entries half:
   * a projection row whose entry has gone missing names a list that still needs
   * rebuilding, and reading only `ranking_entries` would miss it. Both halves
   * are indexed — `ranking_entries_person` and `current_rankings`'s primary key.
   */
  private async affectedSnapshotIds(client: PoolClient, args: MergeArgs): Promise<string[]> {
    const { rows } = await client.query<{ snapshot_id: string }>(
      `SELECT DISTINCT snapshot_id FROM ranking_entries WHERE person_id = ANY($1::text[])
       UNION
       SELECT DISTINCT snapshot_id FROM current_rankings WHERE person_id = ANY($1::text[])`,
      [[args.survivorId, args.deprecatedId]],
    );
    return rows.map((row) => row.snapshot_id);
  }

  /**
   * How many of the deprecated id's entries the rewrite is about to drop —
   * counted before the DELETE inside `rewriteAfterMerge` removes the evidence.
   * Mirrors that DELETE's predicate exactly; if the two ever disagree this
   * number becomes a lie, which is why it is written next to the reason.
   */
  private async countColliding(client: PoolClient, args: MergeArgs): Promise<number> {
    const { rows } = await client.query<{ colliding: number }>(
      `SELECT count(*)::int AS colliding
         FROM ranking_entries d
        WHERE d.person_id = $1
          AND EXISTS (SELECT 1 FROM ranking_entries s
                       WHERE s.person_id = $2 AND s.snapshot_id = d.snapshot_id)`,
      [args.deprecatedId, args.survivorId],
    );
    return rows[0]?.colliding ?? 0;
  }

  /**
   * Move this service's observation of the person onto the survivor — but ONLY
   * when the survivor has none.
   *
   * FILL THE GAP, NEVER OVERWRITE. `persons_observed` is what a tournament
   * record said about an id at ingest time, and "which name and birth date win
   * when two people merge" is a question only courthive-persons is entitled to
   * answer. So this claims no naming authority: where the survivor already has
   * an observation it is left exactly as it was, and the deprecated row is
   * simply dropped. Where the survivor has none, moving the row asserts only
   * that the two ids describe the same human — which is precisely what the
   * merge itself asserts.
   *
   * WHY IT IS NOT ENOUGH TO LEAVE THE ROW WHERE IT IS. This table is the only
   * place rankings holds a name or a birth date. `BundleService` LEFT JOINs it,
   * so a survivor with no observation renders as `(Person <id>)` on the public
   * page; `AggregateService.buildParticipantContext` reads birth dates from it,
   * so an age-filtered derived list silently omits them. Both degrade at the
   * next generation, not at the merge, which is what makes the cause hard to
   * find. And "the next ingest will observe the survivor" is only true of a
   * person who plays again.
   *
   * The UPDATE is a move, not a copy: `person_id` is the PRIMARY KEY, so the
   * deprecated row cannot survive it, and no `ON CONFLICT` is needed because
   * the NOT EXISTS guard is what makes the target key free. `last_observed_at`
   * is deliberately untouched — the observation is as old as it always was, and
   * restamping it would claim we had seen this person today.
   */
  private async moveObservationIfSurvivorHasNone(client: PoolClient, args: MergeArgs): Promise<boolean> {
    const moved = await client.query(
      `UPDATE persons_observed
          SET person_id = $1
        WHERE person_id = $2
          AND NOT EXISTS (SELECT 1 FROM persons_observed s WHERE s.person_id = $1)`,
      [args.survivorId, args.deprecatedId],
    );
    return (moved.rowCount ?? 0) > 0;
  }

  /**
   * Say what the repair did, at a level an operator sees.
   *
   * A merge that moved nothing is the common case (most people are not ranked)
   * and is logged at debug. Anything that moved rows is logged, and the two
   * conditions that leave work behind — dropped collisions and a stranded
   * observation — are WARN, because both are states where the data is now
   * self-consistent and still not what a reader expects to see.
   */
  private log(args: MergeArgs, result: MergeRepairResult): void {
    const moved =
      result.awardsRewritten + result.entriesRewritten + result.standingsWritten + result.matchResultsRewritten;
    const summary =
      `merge ${args.deprecatedId} -> ${args.survivorId}: ` +
      `${result.awardsRewritten} award(s), ${result.entriesRewritten} entry(ies), ` +
      `${result.matchResultsRewritten} match side(s), ${result.selfMatchesDropped} self-match(es) dropped, ` +
      `${result.listsRefreshed} list(s) refreshed (${result.standingsWritten} written, ` +
      `${result.standingsRemoved} removed)`;
    if (moved === 0 && result.entriesDropped === 0) {
      this.logger.debug(`${summary} — nothing to move`);
    } else {
      this.logger.log(summary);
    }

    if (result.entriesDropped > 0) {
      this.logger.warn(
        `merge ${args.deprecatedId} -> ${args.survivorId}: dropped ${result.entriesDropped} entry(ies) where both ` +
          `people were already on the same list. The survivor keeps their own standing; a correct combined one ` +
          `requires re-aggregating those lists.`,
      );
    }
    if (result.staleStandingsSwept > 0) {
      this.logger.warn(
        `merge ${args.deprecatedId} -> ${args.survivorId}: swept ${result.staleStandingsSwept} current_rankings ` +
          `row(s) with no matching entry — the projection had drifted from ranking_entries before this merge.`,
      );
    }
    if (result.observationMoved) {
      this.logger.log(
        `merge ${args.deprecatedId} -> ${args.survivorId}: moved the persons_observed row onto the survivor, ` +
          `who had none. Names and birth dates follow the person rather than the retired id.`,
      );
    }
  }
}
