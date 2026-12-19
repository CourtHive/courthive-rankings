// Movement as a RECORDED fact, and snapshot revisions — migration 0013 (T4).
//
// Drives the REAL `SnapshotsService.generate` against a REAL Postgres with the
// REAL repositories, stubbing only the two collaborators that reach outside the
// database: policy resolution (which talks to CFS) and the factory aggregator.
// The transaction, the supersession, the header insert, the bulk insert and the
// prior-rank UPDATE are all genuine.
//
// WHY NONE OF THIS CAN BE A MOCK (architectural standard A11). Every claim
// below is a claim about what Postgres does:
//
//   * `rank_delta` is a GENERATED column. Its value is the database's
//     arithmetic, not a number this code computed and could assert against
//     itself.
//   * `movement_interval_days`, `policy_version_changed` and `cadence_gap` are
//     likewise generated, including their three-valued NULL behaviour — a mock
//     would happily report `false` where the schema says `null`, which is the
//     difference between "the rules held" and "nothing was compared".
//   * `ranking_snapshots_list_as_of_current` is a PARTIAL unique index. That
//     inserting before superseding fails, and that superseding first does not,
//     is a property of index maintenance, and is exactly why supersession is a
//     timestamp rather than a `superseded_by` foreign key.
//   * The control at the end builds the schema as it stood at 0012 and shows a
//     regeneration DESTROYING the body a published movement was computed from.
//     A fresh chain can never reproduce the state a migration migrates from.

import { Pool } from 'pg';

import { RankingSnapshotRepository } from '../../storage/RankingSnapshotRepository';
import { SnapshotsService } from '../../modules/snapshots/snapshots.service';
import { RankingEntryRepository } from '../../storage/RankingEntryRepository';
import { PointAwardRepository } from '../../storage/PointAwardRepository';
import { RankingListRepository } from '../../storage/RankingListRepository';
import { CurrentRankingRepository } from '../../storage/CurrentRankingRepository';
import { createScratchDatabase, Scratch } from './harness';
import { AwardsService } from '../../modules/awards/awards.service';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const AT_0012 = '0012_ranking_lists.sql';

function entry(personId: string, rank: number) {
  return {
    personId,
    rank,
    totalPoints: 1000 - rank,
    meetsMinimum: true,
    countingResults: [{ points: 500 }],
  };
}

/**
 * The service wired to real repositories over `pool`. `state.entries` is what
 * the next generation produces — a week of results — and `state.policyVersion`
 * is the federation revising its rules under the same list.
 */
function serviceOver(pool: Pool) {
  const state = { entries: [] as any[], policyVersion: '1.0.0' };
  const policies: any = {
    resolvePolicy: vi.fn(async () => ({
      policyName: 'FED',
      policyVersion: state.policyVersion,
      policyDefinitions: { rankingPoints: {} },
    })),
  };
  const aggregate: any = {
    aggregate: vi.fn(async () => ({ entries: state.entries, derived: [], rollingPeriodDays: 365 })),
  };
  const entries = new RankingEntryRepository(pool);
  const service = new SnapshotsService(
    pool,
    policies,
    aggregate,
    new RankingSnapshotRepository(pool),
    entries,
    new PointAwardRepository(pool),
    new RankingListRepository(pool),
    new CurrentRankingRepository(pool),
  );
  return { service, state, entries, awards: new AwardsService(new PointAwardRepository(pool), entries) };
}

/** The body of one snapshot as { personId: { rank, priorRank, rankDelta } }. */
async function movementIn(service: SnapshotsService, snapshotId: string) {
  const { entries } = await service.get(snapshotId, { limit: 500 });
  return Object.fromEntries(
    entries.map((e) => [e.personId, { rank: e.rank, priorRank: e.priorRank, rankDelta: e.rankDelta }]),
  );
}

describe('SnapshotsService.generate — movement and revisions (migration 0013)', () => {
  let scratch: Scratch;

  beforeAll(async () => {
    scratch = await createScratchDatabase('movement');
  });

  afterAll(async () => {
    await scratch?.drop();
  });

  afterEach(async () => {
    // ranking_lists is the parent of ranking_snapshots since 0012, and CASCADE
    // reaches down to the snapshots and their entries.
    await scratch.pool.query(`TRUNCATE ranking_lists CASCADE`);
  });

  describe('a normal cadence step', () => {
    it('records where each person stood last week and how far they moved', async () => {
      const run = serviceOver(scratch.pool);
      const args = { asOfDate: '2026-09-01', bodyId: 'FED', cadenceDays: 7 };

      run.state.entries = [entry('p-up', 7), entry('p-down', 1), entry('p-still', 4)];
      await run.service.generate(args);

      run.state.entries = [entry('p-up', 3), entry('p-down', 2), entry('p-still', 4)];
      const week2 = await run.service.generate({ ...args, asOfDate: '2026-09-08' });

      // POSITIVE IS UP. 7 -> 3 is four places gained, 1 -> 2 is one place lost.
      // The sign is the assertion most worth making: ranks count downward and
      // movement reads upward, so an inverted convention still type-checks and
      // still passes any test that only asserts a magnitude.
      expect(await movementIn(run.service, week2.snapshotId)).toEqual({
        'p-up': { rank: 3, priorRank: 7, rankDelta: 4 },
        'p-down': { rank: 2, priorRank: 1, rankDelta: -1 },
        'p-still': { rank: 4, priorRank: 4, rankDelta: 0 },
      });

      // rankDelta 0 is a real answer and must not read as absent — that is the
      // distinction the next test turns on.
      expect(week2.movementIntervalDays).toBe(7);
      expect(week2.policyVersionChanged).toBe(false);
      expect(week2.cadenceGap).toBe(false);
      expect(week2.priorAsOfDate).toBe('2026-09-01');
    });

    it('separates "new to this list" from "this list has no history"', async () => {
      const run = serviceOver(scratch.pool);
      const args = { asOfDate: '2026-09-01', bodyId: 'FED', cadenceDays: 7 };

      run.state.entries = [entry('p-1', 1)];
      const week1 = await run.service.generate(args);

      run.state.entries = [entry('p-1', 2), entry('p-new', 1)];
      const week2 = await run.service.generate({ ...args, asOfDate: '2026-09-08' });

      // The FIRST snapshot of a list: nothing was compared, so every movement
      // field is null and the snapshot says so with priorSnapshotId.
      expect(week1.priorSnapshotId).toBeNull();
      expect(week1.movementIntervalDays).toBeNull();
      expect(week1.policyVersionChanged).toBeNull();
      const first = await movementIn(run.service, week1.snapshotId);
      expect(first['p-1']).toEqual({ rank: 1, priorRank: null, rankDelta: null });

      // The second: a comparison WAS made, and p-new simply was not in it.
      // Same null on the entry, different meaning — and the snapshot is what
      // tells the two apart, which is why prior_snapshot_id lives there.
      expect(week2.priorSnapshotId).toBe(week1.snapshotId);
      expect(await movementIn(run.service, week2.snapshotId)).toEqual({
        'p-1': { rank: 2, priorRank: 1, rankDelta: -1 },
        'p-new': { rank: 1, priorRank: null, rankDelta: null },
      });
    });
  });

  describe('a skipped publication period', () => {
    it('records the interval and flags it against the list cadence', async () => {
      const run = serviceOver(scratch.pool);
      const args = { asOfDate: '2026-09-01', bodyId: 'FED-WEEKLY', cadenceDays: 7 };

      run.state.entries = [entry('p-1', 5)];
      await run.service.generate(args);

      // Two weeks later — the federation skipped a publication.
      run.state.entries = [entry('p-1', 1)];
      const skipped = await run.service.generate({ ...args, asOfDate: '2026-09-15' });

      expect(skipped.movementIntervalDays).toBe(14);
      expect(skipped.cadenceGap).toBe(true);
      // The delta itself is still correct and still published; what the flag
      // stops is presenting it as ONE week's movement.
      expect((await movementIn(run.service, skipped.snapshotId))['p-1']).toEqual({
        rank: 1,
        priorRank: 5,
        rankDelta: 4,
      });
    });

    it('CONTROL: the same list on cadence is not flagged', async () => {
      // Without this, `cadenceGap === true` above is satisfied by an expression
      // that flags everything.
      const run = serviceOver(scratch.pool);
      const args = { asOfDate: '2026-09-01', bodyId: 'FED-WEEKLY', cadenceDays: 7 };

      run.state.entries = [entry('p-1', 5)];
      await run.service.generate(args);
      run.state.entries = [entry('p-1', 4)];
      const onTime = await run.service.generate({ ...args, asOfDate: '2026-09-08' });

      expect(onTime.movementIntervalDays).toBe(7);
      expect(onTime.cadenceGap).toBe(false);
    });

    it('makes NO claim when the list has no recorded cadence', async () => {
      // Fail-closed on the CLAIM, not on the data (architectural standard A3):
      // the interval is recorded either way, but "14 days" is only a gap
      // relative to an expectation, and nobody has stated one.
      const run = serviceOver(scratch.pool);
      const args = { asOfDate: '2026-09-01', bodyId: 'FED-UNKNOWN-CADENCE' };

      run.state.entries = [entry('p-1', 5)];
      await run.service.generate(args);
      run.state.entries = [entry('p-1', 1)];
      const later = await run.service.generate({ ...args, asOfDate: '2026-09-15' });

      expect(later.cadenceDays).toBeNull();
      expect(later.movementIntervalDays).toBe(14);
      expect(later.cadenceGap).toBeNull();
    });
  });

  describe('a movement that spans a policy revision', () => {
    it('flags the boundary and records the version it was measured from', async () => {
      const run = serviceOver(scratch.pool);
      const args = { asOfDate: '2026-09-01', bodyId: 'FED', cadenceDays: 7 };

      run.state.entries = [entry('p-1', 9)];
      await run.service.generate(args);

      // The federation revises its rules. 0012 took policy_version out of list
      // identity, so this is the SAME list — and nothing else in the schema
      // records that the boundary was crossed.
      run.state.policyVersion = '2.0.0';
      run.state.entries = [entry('p-1', 2)];
      const revised = await run.service.generate({ ...args, asOfDate: '2026-09-08' });

      expect(revised.policyVersion).toBe('2.0.0');
      expect(revised.priorPolicyVersion).toBe('1.0.0');
      expect(revised.policyVersionChanged).toBe(true);
      // Seven places is what the numbers say; the flag is what stops it being
      // published as seven places of PLAY.
      expect((await movementIn(run.service, revised.snapshotId))['p-1'].rankDelta).toBe(7);
    });

    it('CONTROL: an unchanged policy version is not flagged', async () => {
      const run = serviceOver(scratch.pool);
      const args = { asOfDate: '2026-09-01', bodyId: 'FED', cadenceDays: 7 };

      run.state.entries = [entry('p-1', 9)];
      await run.service.generate(args);
      run.state.entries = [entry('p-1', 2)];
      const same = await run.service.generate({ ...args, asOfDate: '2026-09-08' });

      expect(same.policyVersionChanged).toBe(false);
    });
  });

  describe('a recompute of a date that has already been published', () => {
    it('mints a revision and leaves the published one, and its movement, intact', async () => {
      const run = serviceOver(scratch.pool);
      const args = { asOfDate: '2026-09-01', bodyId: 'FED', cadenceDays: 7 };

      run.state.entries = [entry('p-1', 1), entry('p-2', 2)];
      const week1 = await run.service.generate(args);

      run.state.entries = [entry('p-1', 2), entry('p-2', 1)];
      const week2 = await run.service.generate({ ...args, asOfDate: '2026-09-08' });
      const published = await movementIn(run.service, week2.snapshotId);
      expect(published).toEqual({
        'p-1': { rank: 2, priorRank: 1, rankDelta: -1 },
        'p-2': { rank: 1, priorRank: 2, rankDelta: 1 },
      });

      // A late result lands and week 2 is recomputed.
      run.state.entries = [entry('p-1', 1), entry('p-2', 2), entry('p-3', 3)];
      const reissued = await run.service.generate({ ...args, asOfDate: '2026-09-08' });

      expect(reissued.snapshotId).not.toBe(week2.snapshotId);
      expect(reissued.revision).toBe(2);
      // The re-issue measures against the same predecessor — the published
      // week 1 — not against the revision it replaced. Measuring against its
      // own previous revision would report movement nobody made.
      expect(reissued.priorSnapshotId).toBe(week1.snapshotId);
      expect(await movementIn(run.service, reissued.snapshotId)).toEqual({
        'p-1': { rank: 1, priorRank: 1, rankDelta: 0 },
        'p-2': { rank: 2, priorRank: 2, rankDelta: 0 },
        'p-3': { rank: 3, priorRank: null, rankDelta: null },
      });

      // THE POINT OF THE WHOLE MIGRATION: what was published is still exactly
      // what was published. Before revisions this body was deleted and rewritten
      // under the same snapshot_id, so the movement above became a number that
      // could not be reproduced from the database that produced it.
      const retired = await run.service.get(week2.snapshotId);
      expect(retired.snapshot.supersededAt).not.toBeNull();
      expect(retired.snapshot.revision).toBe(1);
      expect(await movementIn(run.service, week2.snapshotId)).toEqual(published);
    });

    it('refuses a second LIVE revision of one dated list, which is why supersede runs first', async () => {
      // The ordering in `generate` is load-bearing, not stylistic. A partial
      // unique index is maintained per statement and cannot be deferred to
      // COMMIT — a unique CONSTRAINT can be, but a constraint cannot be partial
      // — so inserting the successor before retiring its predecessor fails on
      // the transient second live row. That is also why supersession is a
      // timestamp and not a `superseded_by` FK: the FK's target would have to
      // exist first, forcing exactly the order that breaks.
      const run = serviceOver(scratch.pool);
      run.state.entries = [entry('p-1', 1)];
      const live = await run.service.generate({ asOfDate: '2026-09-01', bodyId: 'FED' });

      const snapshots = new RankingSnapshotRepository(scratch.pool);
      const header = {
        listId: live.listId,
        policyName: 'FED',
        policyVersion: '1.0.0',
        asOfDate: '2026-09-01',
        bodyId: 'FED',
        entryCount: 1,
        rollingPeriodDays: 365,
        revision: 2,
      };
      await expect(snapshots.insert(scratch.pool, header)).rejects.toThrow(/ranking_snapshots_list_as_of_current/);

      // CONTROL: the same insert succeeds once the live revision is retired, so
      // the refusal above is the index doing its job rather than the row being
      // malformed.
      await snapshots.supersedeCurrent(scratch.pool, live.listId, '2026-09-01');
      await expect(snapshots.insert(scratch.pool, header)).resolves.toBeDefined();
    });

    it('does not repoint a LATER snapshot at the revision that replaced its predecessor', async () => {
      // Week 3's movement was published against week 2 revision 1. Recomputing
      // week 2 afterwards must not rewrite what week 3 said: the delta a player
      // was shown stays the delta the database can account for.
      const run = serviceOver(scratch.pool);
      const args = { bodyId: 'FED', cadenceDays: 7 };

      run.state.entries = [entry('p-1', 3)];
      await run.service.generate({ ...args, asOfDate: '2026-09-01' });
      run.state.entries = [entry('p-1', 2)];
      const week2 = await run.service.generate({ ...args, asOfDate: '2026-09-08' });
      run.state.entries = [entry('p-1', 1)];
      const week3 = await run.service.generate({ ...args, asOfDate: '2026-09-15' });
      expect(week3.priorSnapshotId).toBe(week2.snapshotId);

      run.state.entries = [entry('p-1', 9)];
      const week2v2 = await run.service.generate({ ...args, asOfDate: '2026-09-08' });
      expect(week2v2.snapshotId).not.toBe(week2.snapshotId);

      const week3After = await run.service.get(week3.snapshotId);
      expect(week3After.snapshot.priorSnapshotId).toBe(week2.snapshotId);
      expect((await movementIn(run.service, week3.snapshotId))['p-1']).toEqual({
        rank: 1,
        priorRank: 2,
        rankDelta: 1,
      });
    });

    it('keeps a superseded revision out of the current and historical read paths', async () => {
      // The same defect class T8 fixed, arriving from the other direction: two
      // rows for one list, both labelled current, on a route the CFS proxy
      // publishes with @Public().
      const run = serviceOver(scratch.pool);
      const args = { asOfDate: '2026-09-01', bodyId: 'FED', cadenceDays: 7 };

      run.state.entries = [entry('p-1', 7)];
      const first = await run.service.generate(args);
      run.state.entries = [entry('p-1', 3)];
      const reissued = await run.service.generate(args);

      const current = await run.awards.listCurrent('p-1');
      expect(current).toHaveLength(1);
      expect(current[0].entry.rank).toBe(3);
      expect(current[0].snapshot.snapshotId).toBe(reissued.snapshotId);

      // And the paged history agrees with its own envelope: the superseded row
      // is excluded from both halves, so `total` cannot promise a page that is
      // never returned.
      const history = await run.awards.listRankings('p-1');
      expect(history.pagination.total).toBe(1);
      expect(history.data).toHaveLength(1);
      expect(history.data[0].snapshot.snapshotId).toBe(reissued.snapshotId);

      // The retired revision is still addressable by id, and still says 7 —
      // hidden from the browse, not deleted.
      expect((await run.service.get(first.snapshotId)).entries[0].rank).toBe(7);
      const browse = await run.service.list({ listId: reissued.listId });
      expect(browse.data.map((s) => s.snapshotId)).toEqual([reissued.snapshotId]);
      const withHistory = await run.service.list({ listId: reissued.listId, includeSuperseded: true });
      expect(withHistory.data).toHaveLength(2);
      expect(withHistory.pagination.total).toBe(2);
    });
  });

  describe('CONTROL at migration 0012 — what this change is fixing', () => {
    it('a regeneration DESTROYED the body a published movement was computed from', async () => {
      // The premise of the whole task, shown happening rather than asserted.
      // Built at the 0012 schema, because a fresh chain cannot reproduce the
      // state a migration migrates from (harness `through`).
      //
      // The statements below are the pre-0013 generate path: upsert the header
      // on (list_id, as_of_date) reusing snapshot_id, delete the entries,
      // reinsert. Reproduced here rather than imported, because the current
      // repository can no longer emit them.
      const old = await createScratchDatabase('movement_v0012', { through: AT_0012 });
      try {
        const listId = (
          await old.pool.query(
            `INSERT INTO ranking_lists (policy_name, body_id, age_category_code, gender)
             VALUES ('FED', 'FED', 'U18', 'MALE') RETURNING list_id`,
          )
        ).rows[0].list_id;

        const upsertHeader = async (entryCount: number) =>
          (
            await old.pool.query(
              `INSERT INTO ranking_snapshots (
                 snapshot_id, policy_name, policy_version, as_of_date, body_id,
                 age_category_code, gender, entry_count, rolling_period_days, list_id
               ) VALUES (gen_random_uuid(), 'FED', '1.0.0', '2026-09-08', 'FED', 'U18', 'MALE', $1, 365, $2)
               ON CONFLICT (list_id, as_of_date)
               DO UPDATE SET entry_count = EXCLUDED.entry_count, generated_at = now()
               RETURNING snapshot_id`,
              [entryCount, listId],
            )
          ).rows[0].snapshot_id;

        const writeBody = async (snapshotId: string, ranks: [string, number][]) => {
          await old.pool.query(`DELETE FROM ranking_entries WHERE snapshot_id = $1`, [snapshotId]);
          for (const [personId, rank] of ranks) {
            await old.pool.query(
              `INSERT INTO ranking_entries (snapshot_id, rank, person_id, total_points, counting_results, meets_minimum)
               VALUES ($1, $2, $3, 500, 1, true)`,
              [snapshotId, rank, personId],
            );
          }
        };

        const published = await upsertHeader(2);
        await writeBody(published, [
          ['p-1', 1],
          ['p-2', 2],
        ]);

        // A movement published from this: p-1 is first. Now recompute.
        const reissued = await upsertHeader(2);
        await writeBody(reissued, [
          ['p-1', 5],
          ['p-2', 1],
        ]);

        // Same row. The numbers the published movement was computed from are
        // gone, and nothing in the database records that they ever existed.
        expect(reissued).toBe(published);
        const rows = (
          await old.pool.query(`SELECT person_id, rank FROM ranking_entries ORDER BY rank`)
        ).rows;
        expect(rows).toEqual([
          { person_id: 'p-2', rank: 1 },
          { person_id: 'p-1', rank: 5 },
        ]);
        const snapshots = (await old.pool.query(`SELECT count(*)::int AS n FROM ranking_snapshots`)).rows[0].n;
        expect(snapshots).toBe(1);

        // And the columns that would have recorded the movement do not exist.
        const columns = (
          await old.pool.query(
            `SELECT column_name FROM information_schema.columns
              WHERE table_name IN ('ranking_snapshots', 'ranking_entries')
                AND column_name IN ('revision', 'superseded_at', 'prior_snapshot_id', 'prior_rank', 'rank_delta')`,
          )
        ).rows;
        expect(columns).toEqual([]);
      } finally {
        await old.drop();
      }
    });
  });
});
