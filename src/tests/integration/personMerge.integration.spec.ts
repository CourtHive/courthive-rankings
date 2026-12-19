// The personMerged repair, against a REAL Postgres.
//
// courthive-persons merges two person records and emits `personMerged`. Until
// this module existed, courthive-rankings consumed nothing: `rewriteAfterMerge`
// was implemented on BOTH `PointAwardRepository` and `RankingEntryRepository`
// and had zero callers, so a merge left this service holding awards, published
// entries and — since migration 0014 — a current-standings projection, all
// filed under an id nobody holds.
//
// WHY A DATABASE AND NOT A MOCK (architectural standard A11). Everything this
// spec asserts is a property of the data or of the transaction, and none of it
// is visible from SQL text:
//
//   * whether `current_rankings` follows `ranking_entries` when the entries
//     move out from under it. It does not — no FK, no trigger — which is the
//     defect T5 warned about and the reason this repair spans three tables.
//   * whether the composite PK on `ranking_entries` actually collides when
//     both people are already on one list, and what survives when it does.
//   * whether the three rewrites are ONE transaction. The only way to know is
//     to fail one partway and look at the other two.
//
// A mocked repository suite would pass with every one of those broken.

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { randomUUID } from 'crypto';
import { Pool } from 'pg';

import { createScratchDatabase, refreshCurrentRankings, Scratch, seedIngestionRun, seedSnapshot } from './harness';
import { MergeRepairService } from '../../modules/merge-subscriber/merge-repair.service';
import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { MatchResultRepository } from '../../storage/MatchResultRepository';
import { PointAwardRepository } from '../../storage/PointAwardRepository';

describe('MergeRepairService — a merge repairs three tables in one transaction', () => {
  let scratch: Scratch;
  let pool: Pool;
  let entries: RankingEntryRepository;
  let awards: PointAwardRepository;
  let current: CurrentRankingRepository;
  let repair: MergeRepairService;

  beforeAll(async () => {
    scratch = await createScratchDatabase('personmerge');
    pool = scratch.pool;
    entries = new RankingEntryRepository(pool);
    awards = new PointAwardRepository(pool);
    current = new CurrentRankingRepository(pool);
    repair = new MergeRepairService(pool, awards, entries, current, new MatchResultRepository(pool));
  }, 60000);

  afterEach(async () => {
    vi.restoreAllMocks();
    // Every test builds its own list, snapshot and people. Truncating between
    // them keeps a leftover projection row from one test answering another
    // test's "the deprecated id holds nothing" assertion for the wrong reason.
    await pool.query(
      'TRUNCATE current_rankings, ranking_entries, point_awards, persons_observed, match_results CASCADE',
    );
    await pool.query('TRUNCATE ranking_snapshots, ranking_lists, tournament_records, ingestion_runs CASCADE');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  it('moves match results on both sides, and drops the matches the two ids played each other (R5)', async () => {
    const survivorId = randomUUID();
    const deprecatedId = randomUUID();
    const runId = await seedIngestionRun(pool);
    const match = (matchUpId: string, winner: string, loser: string) =>
      pool.query(
        `INSERT INTO match_results (ingestion_run_id, match_up_id, tournament_id, event_type,
                                    winner_person_id, loser_person_id, end_date)
         VALUES ($1, $2, 'T-HARNESS', 'SINGLES', $3, $4, '2026-06-01')`,
        [runId, matchUpId, winner, loser],
      );
    await match('m-1', deprecatedId, 'p-x');
    await match('m-2', 'p-y', deprecatedId);
    await match('m-3', survivorId, deprecatedId); // becomes a match against oneself

    const result = await repair.repair({ survivorId, deprecatedId });

    expect(result).toMatchObject({ matchResultsRewritten: 2, selfMatchesDropped: 1 });
    const { rows } = await pool.query(
      `SELECT match_up_id, winner_person_id, loser_person_id FROM match_results ORDER BY match_up_id`,
    );
    expect(rows).toEqual([
      { match_up_id: 'm-1', winner_person_id: survivorId, loser_person_id: 'p-x' },
      { match_up_id: 'm-2', winner_person_id: 'p-y', loser_person_id: survivorId },
    ]);

    // Idempotent: a replayed event finds nothing left to move.
    expect(await repair.repair({ survivorId, deprecatedId })).toMatchObject({
      matchResultsRewritten: 0,
      selfMatchesDropped: 0,
    });
  }, 60000);

  it('moves awards, entries and standings onto the survivor, and leaves NOTHING on the deprecated id', async () => {
    const { survivorId, deprecatedId, snapshotId, listId } = await seedMergeFixture(pool, {
      // Only the deprecated id is ranked. This is the plain case: the survivor
      // inherits a standing they did not have.
      entriesBy: { deprecated: { rank: 5, totalPoints: 800 } },
      awardsBy: { deprecated: [400, 400], survivor: [150] },
    });

    // The state that makes the assertions below mean something: before the
    // repair, the standing IS on the deprecated id and the survivor has none.
    expect(await current.findByPerson(deprecatedId)).toHaveLength(1);
    expect(await current.findByPerson(survivorId)).toHaveLength(0);

    const result = await repair.repair({ survivorId, deprecatedId });

    expect(result).toMatchObject({
      awardsRewritten: 2,
      entriesRewritten: 1,
      entriesDropped: 0,
      listsRefreshed: 1,
      staleStandingsSwept: 0,
    });

    // 1. point_awards — moved, and the provisional resolution settled ON THE
    // ROWS THAT MOVED. The survivor's own pre-existing award keeps whatever
    // resolution it had: a merge resolves the deprecated id, and says nothing
    // about how the survivor's own rows were resolved.
    const survivorAwards = await awards.findByPersonId(survivorId);
    expect(survivorAwards).toHaveLength(3);
    const moved = survivorAwards.filter((a) => a.points === 400);
    expect(moved).toHaveLength(2);
    expect(moved.every((a) => a.personResolution === 'resolved')).toBe(true);
    expect(survivorAwards.find((a) => a.points === 150)?.personResolution).toBe('pending');
    expect(await awards.findByPersonId(deprecatedId)).toHaveLength(0);

    // 2. ranking_entries — the published body now names the survivor.
    const body = await entries.findPageInSnapshot(snapshotId, { limit: 100 });
    expect(body.map((e) => e.personId)).toContain(survivorId);
    expect(body.map((e) => e.personId)).not.toContain(deprecatedId);

    // 3. current_rankings — THE ONE THAT DOES NOT FOLLOW BY ITSELF. No FK, no
    // trigger; without the explicit refresh the deprecated id keeps the
    // standing and the survivor never gains it.
    const survivorStandings = await current.findByPerson(survivorId);
    expect(survivorStandings).toHaveLength(1);
    expect(survivorStandings[0]).toMatchObject({ listId, snapshotId, rank: 5, totalPoints: 800 });
    expect(await current.findByPerson(deprecatedId)).toHaveLength(0);

    // And the read a profile page actually issues, which is the point of all
    // three: the survivor's standing is reachable, the deprecated id's is not.
    const survivorProfile = await entries.findCurrentByPerson(survivorId);
    expect(survivorProfile).toHaveLength(1);
    expect(survivorProfile[0].entry.rank).toBe(5);
    expect(survivorProfile[0].snapshot.listId).toBe(listId);
    expect(await entries.findCurrentByPerson(deprecatedId)).toHaveLength(0);
  }, 60000);

  it('drops the deprecated entry on a collision, and does NOT invent a combined rank', async () => {
    // Both people already on the same list — the composite PK
    // (snapshot_id, person_id) cannot hold both after the rewrite.
    const { survivorId, deprecatedId, snapshotId } = await seedMergeFixture(pool, {
      entriesBy: {
        survivor: { rank: 2, totalPoints: 1200 },
        deprecated: { rank: 7, totalPoints: 500 },
      },
      awardsBy: { survivor: [1200], deprecated: [500] },
    });

    const result = await repair.repair({ survivorId, deprecatedId });

    expect(result.entriesDropped).toBe(1);

    const body = await entries.findPageInSnapshot(snapshotId, { limit: 100 });
    const survivorEntry = body.find((e) => e.personId === survivorId);
    expect(body.filter((e) => e.personId === deprecatedId)).toHaveLength(0);

    // The survivor keeps exactly what they had. NOT 1,700 (summing double-counts
    // any tournament both ids were credited with) and NOT rank 7. A correct
    // combined standing is only ever the output of re-aggregating the merged
    // award pool, which the awards move below sets up.
    expect(survivorEntry).toMatchObject({ rank: 2, totalPoints: 1200 });

    const standings = await current.findByPerson(survivorId);
    expect(standings).toHaveLength(1);
    expect(standings[0]).toMatchObject({ rank: 2, totalPoints: 1200 });
    expect(await current.findByPerson(deprecatedId)).toHaveLength(0);

    // The awards from BOTH ids are now on the survivor, so the next generation
    // of this list produces the combined entry this repair deliberately did not.
    const pooled = await awards.findByPersonId(survivorId);
    expect(pooled.map((a) => a.points).sort((a, b) => a - b)).toEqual([500, 1200]);
  }, 60000);

  it('is ONE transaction — a failure partway leaves all three tables untouched', async () => {
    const { survivorId, deprecatedId, snapshotId } = await seedMergeFixture(pool, {
      entriesBy: { deprecated: { rank: 4, totalPoints: 950 } },
      awardsBy: { deprecated: [950] },
    });

    // Fail at the LAST step, after the awards and entries have already been
    // rewritten inside the transaction. If these were three independent
    // statements, the first two would be committed and the merge would be
    // permanently half-applied — and unrepairable, because the SSE resume point
    // means the event is never replayed.
    const boom = vi
      .spyOn(current, 'applyForSnapshot')
      .mockRejectedValue(new Error('projection refresh exploded'));

    await expect(repair.repair({ survivorId, deprecatedId })).rejects.toThrow(/projection refresh exploded/);
    expect(boom).toHaveBeenCalled();

    // All three tables as they were.
    expect(await awards.findByPersonId(deprecatedId)).toHaveLength(1);
    expect(await awards.findByPersonId(survivorId)).toHaveLength(0);
    const body = await entries.findPageInSnapshot(snapshotId, { limit: 100 });
    expect(body.map((e) => e.personId)).toEqual([deprecatedId]);
    expect(await current.findByPerson(deprecatedId)).toHaveLength(1);
    expect(await current.findByPerson(survivorId)).toHaveLength(0);

    // And the repair is still applicable once the cause is gone — nothing about
    // the failed attempt has to be undone by hand.
    boom.mockRestore();
    const result = await repair.repair({ survivorId, deprecatedId });
    expect(result.entriesRewritten).toBe(1);
    expect(await current.findByPerson(survivorId)).toHaveLength(1);
  }, 60000);

  it('REFUSES a self-merge, which would otherwise delete the person entirely', async () => {
    // Not a hypothetical. `rewriteAfterMerge`'s collision DELETE is
    // "delete the deprecated rows in any snapshot the survivor is also in" —
    // with one id playing both parts that matches every row the person has, and
    // the UPDATE that follows finds nothing to put back.
    const { survivorId, snapshotId } = await seedMergeFixture(pool, {
      entriesBy: { survivor: { rank: 3, totalPoints: 700 } },
      awardsBy: { survivor: [700] },
    });

    await expect(repair.repair({ survivorId, deprecatedId: survivorId })).rejects.toThrow(/same id/);

    const body = await entries.findPageInSnapshot(snapshotId, { limit: 100 });
    expect(body).toHaveLength(1);
    expect(await current.findByPerson(survivorId)).toHaveLength(1);
  }, 60000);

  it('REFUSES an event missing either id rather than rewriting rows to undefined', async () => {
    const { survivorId, deprecatedId } = await seedMergeFixture(pool, {
      entriesBy: { deprecated: { rank: 1, totalPoints: 100 } },
      awardsBy: { deprecated: [100] },
    });

    await expect(repair.repair({ survivorId, deprecatedId: '' })).rejects.toThrow(/both ids are required/);
    await expect(repair.repair({ survivorId: '', deprecatedId })).rejects.toThrow(/both ids are required/);

    // `person_id` is `text` (migration 0008), so an empty string is a perfectly
    // valid value for it — the database would accept the rewrite and the rows
    // would land under an id nothing can ever look up again.
    expect(await current.findByPerson(deprecatedId)).toHaveLength(1);
    expect(await awards.findByPersonId(deprecatedId)).toHaveLength(1);
  }, 60000);

  it('is idempotent — a replayed event changes nothing further', async () => {
    // The producer replays from `?since=` and its own merge_events log, so a
    // reconnect can deliver an event this service has already applied.
    const { survivorId, deprecatedId } = await seedMergeFixture(pool, {
      entriesBy: { deprecated: { rank: 6, totalPoints: 610 } },
      awardsBy: { deprecated: [610] },
    });

    const first = await repair.repair({ survivorId, deprecatedId });
    const second = await repair.repair({ survivorId, deprecatedId });

    expect(first.entriesRewritten).toBe(1);
    expect(second.entriesRewritten).toBe(0);
    expect(second.awardsRewritten).toBe(0);

    const standings = await current.findByPerson(survivorId);
    expect(standings).toHaveLength(1);
    expect(standings[0]).toMatchObject({ rank: 6, totalPoints: 610 });
    expect(await current.findByPerson(deprecatedId)).toHaveLength(0);
  }, 60000);

  it('rebuilds the projection from the list CURRENT snapshot, not from an older one it also touched', async () => {
    // The deprecated id is on two dated snapshots of one list. Both bodies must
    // move; only the newer one may supply the standing. Rebuilding from the
    // older would publish a superseded rank as current — the failure
    // `applyForSnapshot`'s `is_current` guard exists to prevent, reached here
    // through a path that guard was not written for.
    const { survivorId, deprecatedId, listId, snapshotId, olderSnapshotId } = await seedMergeFixture(pool, {
      entriesBy: { deprecated: { rank: 3, totalPoints: 900 } },
      awardsBy: { deprecated: [900] },
      olderEntry: { rank: 42, totalPoints: 100 },
    });

    await repair.repair({ survivorId, deprecatedId });

    const olderBody = await entries.findPageInSnapshot(olderSnapshotId as string, { limit: 100 });
    expect(olderBody.map((e) => e.personId)).toEqual([survivorId]);

    const standings = await current.findByPerson(survivorId);
    expect(standings).toHaveLength(1);
    expect(standings[0]).toMatchObject({ listId, snapshotId, rank: 3 });
  }, 60000);

  it('clears a projection row that has drifted from ranking_entries, by both mechanisms', async () => {
    // Drift — a `current_rankings` row with no matching entry — is the state
    // this repair inherits from before it existed. Two different things clear
    // it, and both are asserted because they cover different rows:
    //
    //   * on a list whose CURRENT snapshot is affected, `applyForSnapshot`'s
    //     DELETE removes it. That only happens because `affectedSnapshotIds`
    //     unions `current_rankings` — reading `ranking_entries` alone would
    //     never name that list.
    //   * on a snapshot that is NOT its list's current one, `applyForSnapshot`
    //     is correctly a no-op, and only the final sweep catches the row.
    const { survivorId, deprecatedId } = await seedMergeFixture(pool, {
      entriesBy: { deprecated: { rank: 1, totalPoints: 100 } },
      awardsBy: { deprecated: [100] },
    });

    // A second list, current snapshot, no entry for anyone — a standing that
    // cites a body it is not in.
    const currentOrphan = await seedSnapshot(pool, { asOfDate: '2026-09-01', bodyId: `DRIFT-A-${survivorId}` });
    await insertStanding(pool, currentOrphan, deprecatedId);

    // A third list with two live snapshots; the drifted row cites the OLDER.
    const staleOrphan = await seedSnapshot(pool, { asOfDate: '2026-07-01', bodyId: `DRIFT-B-${survivorId}` });
    const { rows: listRows } = await pool.query(`SELECT list_id FROM ranking_snapshots WHERE snapshot_id = $1`, [
      staleOrphan,
    ]);
    await seedSnapshot(pool, {
      asOfDate: '2026-08-01',
      listId: listRows[0].list_id,
      bodyId: `DRIFT-B-${survivorId}`,
    });
    await insertStanding(pool, staleOrphan, deprecatedId);

    const result = await repair.repair({ survivorId, deprecatedId });

    // Only the row on the non-current snapshot needs the sweep; the other was
    // already gone by the time it ran.
    expect(result.staleStandingsSwept).toBe(1);
    expect(await current.findByPerson(deprecatedId)).toHaveLength(0);
  }, 60000);

  it('moves the observation onto a survivor who has none — the person keeps their name', async () => {
    // `persons_observed` is the ONLY place this service holds a name or a birth
    // date. `BundleService` LEFT JOINs it, so a survivor without one renders as
    // "(Person <id>)" on the public page, and `AggregateService` reads birth
    // dates from it, so an age-filtered derived list silently omits them. Both
    // degrade at the next generation rather than at the merge, which is what
    // makes the cause hard to find.
    const { survivorId, deprecatedId } = await seedMergeFixture(pool, {
      entriesBy: { deprecated: { rank: 9, totalPoints: 300 } },
      awardsBy: { deprecated: [300] },
      observe: ['deprecated'],
    });

    const result = await repair.repair({ survivorId, deprecatedId });

    expect(result.observationMoved).toBe(true);
    const { rows } = await pool.query(
      `SELECT person_id, standard_given_name FROM persons_observed WHERE person_id = ANY($1::text[])`,
      [[survivorId, deprecatedId]],
    );
    // A MOVE, not a copy: person_id is the PRIMARY KEY, so exactly one row
    // survives and it is the survivor's.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ person_id: survivorId, standard_given_name: 'deprecated' });
  }, 60000);

  it('NEVER overwrites an observation the survivor already has', async () => {
    // The line this repair will not cross. Which name and birth date win when
    // two people merge is courthive-persons' call, not ours — so where the
    // survivor is already known, their row is left exactly as it was and the
    // deprecated one is simply dropped with the merge.
    const { survivorId, deprecatedId } = await seedMergeFixture(pool, {
      entriesBy: { deprecated: { rank: 9, totalPoints: 300 } },
      awardsBy: { deprecated: [300] },
      observe: ['deprecated', 'survivor'],
    });

    const result = await repair.repair({ survivorId, deprecatedId });

    expect(result.observationMoved).toBe(false);
    const { rows } = await pool.query(`SELECT standard_given_name FROM persons_observed WHERE person_id = $1`, [
      survivorId,
    ]);
    expect(rows[0].standard_given_name).toBe('survivor');
  }, 60000);

  it('leaves last_observed_at alone — a merge is not an observation', async () => {
    // Restamping it would claim this service had seen the person today, on a
    // row whose content is exactly as old as it always was. `last_observed_at`
    // is what tells an operator how stale a name is.
    const { survivorId, deprecatedId } = await seedMergeFixture(pool, {
      entriesBy: { deprecated: { rank: 9, totalPoints: 300 } },
      awardsBy: { deprecated: [300] },
      observe: ['deprecated'],
    });
    await pool.query(`UPDATE persons_observed SET last_observed_at = '2024-01-01T00:00:00Z' WHERE person_id = $1`, [
      deprecatedId,
    ]);

    await repair.repair({ survivorId, deprecatedId });

    const { rows } = await pool.query(
      `SELECT last_observed_at = '2024-01-01T00:00:00Z'::timestamptz AS unchanged
         FROM persons_observed WHERE person_id = $1`,
      [survivorId],
    );
    expect(rows[0].unchanged).toBe(true);
  }, 60000);
});

interface FixtureArgs {
  entriesBy: { survivor?: { rank: number; totalPoints: number }; deprecated?: { rank: number; totalPoints: number } };
  awardsBy: { survivor?: number[]; deprecated?: number[] };
  /** Adds an EARLIER snapshot of the same list carrying the deprecated id. */
  olderEntry?: { rank: number; totalPoints: number };
  /** Which ids get a `persons_observed` row. */
  observe?: ('survivor' | 'deprecated')[];
}

/**
 * One list, its current snapshot, two people, and the projection refreshed the
 * way `SnapshotsService.generate` refreshes it.
 *
 * The projection is built by calling the PRODUCTION repository (through the
 * harness helper), never by inserting `current_rankings` rows by hand — a
 * fixture that writes the projection itself would prove something about the
 * fixture, and would hide the very coupling this spec is about.
 */
async function seedMergeFixture(pool: Pool, args: FixtureArgs) {
  const suffix = randomUUID().slice(0, 8);
  const survivorId = `survivor-${suffix}`;
  const deprecatedId = `deprecated-${suffix}`;

  const snapshotId = await seedSnapshot(pool, { asOfDate: '2026-09-01', bodyId: `MERGE-${suffix}` });
  const { rows } = await pool.query(`SELECT list_id FROM ranking_snapshots WHERE snapshot_id = $1`, [snapshotId]);
  const listId: string = rows[0].list_id;

  let olderSnapshotId: string | undefined;
  if (args.olderEntry) {
    olderSnapshotId = await seedSnapshot(pool, { asOfDate: '2026-08-01', listId, bodyId: `MERGE-${suffix}` });
    await insertEntry(pool, olderSnapshotId, deprecatedId, args.olderEntry);
  }

  for (const who of ['survivor', 'deprecated'] as const) {
    const entry = args.entriesBy[who];
    if (entry) await insertEntry(pool, snapshotId, who === 'survivor' ? survivorId : deprecatedId, entry);
  }

  const runId = await seedIngestionRun(pool, { providerId: 'MERGECO', tournamentId: `T-${suffix}` });
  for (const who of ['survivor', 'deprecated'] as const) {
    for (const points of args.awardsBy[who] ?? []) {
      await insertAward(pool, runId, who === 'survivor' ? survivorId : deprecatedId, points);
    }
  }

  for (const who of args.observe ?? []) {
    await pool.query(
      `INSERT INTO persons_observed (person_id, sex, standard_family_name, standard_given_name)
       VALUES ($1, 'MALE', 'Merged', $2)`,
      [who === 'survivor' ? survivorId : deprecatedId, who],
    );
  }

  await pool.query(`UPDATE ranking_snapshots SET entry_count = (
                      SELECT count(*) FROM ranking_entries WHERE snapshot_id = ranking_snapshots.snapshot_id)
                    WHERE snapshot_id = ANY($1::uuid[])`, [[snapshotId, olderSnapshotId].filter(Boolean)]);

  // Older first, so the newer snapshot's refresh is the one that stands.
  if (olderSnapshotId) await refreshCurrentRankings(pool, olderSnapshotId);
  await refreshCurrentRankings(pool, snapshotId);

  return { survivorId, deprecatedId, snapshotId, olderSnapshotId, listId };
}

async function insertEntry(
  pool: Pool,
  snapshotId: string,
  personId: string,
  entry: { rank: number; totalPoints: number },
): Promise<void> {
  await pool.query(
    `INSERT INTO ranking_entries (snapshot_id, rank, person_id, total_points, counting_results, meets_minimum)
     VALUES ($1, $2, $3, $4, 1, true)`,
    [snapshotId, entry.rank, personId, entry.totalPoints],
  );
}

/**
 * A `current_rankings` row with no matching `ranking_entries` row — the drifted
 * shape. Written by hand deliberately: no production path produces it, which is
 * the point, and the repair still has to cope with rows that predate it.
 */
async function insertStanding(pool: Pool, snapshotId: string, personId: string): Promise<void> {
  await pool.query(
    `INSERT INTO current_rankings (person_id, list_id, snapshot_id, rank, total_points, as_of_date, entry_count)
     SELECT $1, s.list_id, s.snapshot_id, 1, 100, s.as_of_date, 1
       FROM ranking_snapshots s WHERE s.snapshot_id = $2`,
    [personId, snapshotId],
  );
}

async function insertAward(pool: Pool, ingestionRunId: string, personId: string, points: number): Promise<void> {
  await pool.query(
    `INSERT INTO point_awards (
       award_id, ingestion_run_id, person_id, person_resolution, tournament_id, draw_id, event_type,
       points, range_accessor, end_date, policy_name, policy_version
     ) VALUES ($1, $2, $3, 'pending', 'T-MERGE', 'D-1', 'SINGLES', $4, 'winner', '2026-08-15', 'HARNESS', '1.0.0')`,
    [randomUUID(), ingestionRunId, personId, points],
  );
}
