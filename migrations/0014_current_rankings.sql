-- 0014_current_rankings.sql
--
-- "Where does this person stand right now" becomes a stored row instead of a
-- scan over everywhere they have ever stood.
--
-- Number 0014 is RESERVED for this change in
-- the design notes (task T5, decision 2).
-- It is the last reserved number in that plan.
--
-- ---------------------------------------------------------------------------
-- Why
-- ---------------------------------------------------------------------------
-- `RankingEntryRepository.findCurrentByPerson` answers the profile header with
-- DISTINCT ON (rs.list_id) over every ranking_entries row the person owns,
-- joined to ranking_snapshots. The read is O(history) to return O(lists): a
-- player on four weekly lists for three years has ~624 rows collected, joined
-- and sorted to produce four. `ranking_entries` grows ~160M rows/year at a large national federation's
-- cadence, and the answer is one row per list the person appears on.
--
-- So the answer is maintained where it is produced — inside the SAME
-- transaction as SnapshotsService.generate — and read by primary key.
--
-- ---------------------------------------------------------------------------
-- The grain, and the one rule that keeps it honest
-- ---------------------------------------------------------------------------
-- PRIMARY KEY (person_id, list_id). Settled by T7: `list_id` is a surrogate,
-- and policy_version is NOT part of it, so a federation's annual rules revision
-- does not split a player into two "current" rows. That was a live defect
-- (#93(courthive-rankings)) in the query this table replaces.
--
-- CURRENT VALUE ONLY. A row is the person's standing in the newest
-- non-superseded snapshot of that list, and nothing else is kept here. History
-- stays in ranking_entries and is queried on demand. The table has to stay
-- ~1.2M rows in steady state — one row per person per list they are on — and it
-- only does that if nothing ever appends. That property IS the feature; a
-- projection that accumulates is just a slower copy of the table it was meant
-- to summarise.
--
-- The rule that follows, and the one this migration exists to make impossible
-- to forget: A PERSON WHO DROPS OFF A LIST IS DELETED FROM IT. Not left at
-- their last known rank. That is defect B3's shape exactly — regeneration used
-- to leave people who fell off a list still on it — and it is worse here,
-- because this table is the thing a profile page reads.
--
-- ---------------------------------------------------------------------------
-- What a backdated generation must NOT do
-- ---------------------------------------------------------------------------
-- Generating an OLD date after a newer one exists (a late correction to last
-- month's list) must leave the projection alone: the current standing is still
-- the newest snapshot's. `CurrentRankingRepository.applyForSnapshot` carries
-- that guard in SQL rather than in the caller, so it holds for every writer —
-- the generator, an admin backfill, and the tests.
--
-- ---------------------------------------------------------------------------
-- What T4 changed that this depends on
-- ---------------------------------------------------------------------------
-- `snapshot_id` is NO LONGER STABLE. A regeneration mints a new one and marks
-- the previous row `superseded_at` (migration 0013). So:
--
--   * `snapshot_id` here is a FK to a specific REVISION, and re-issuing a list
--     repoints every row of it. ON DELETE CASCADE, because a projection row
--     whose snapshot is gone is not a fact any more.
--   * every read of "the newest snapshot of a list" must say
--     `superseded_at IS NULL`, or a superseded revision can win on as_of_date.
--   * `prior_rank` and `rank_delta` come along, so a profile renders movement
--     without touching ranking_entries at all.
--
-- ---------------------------------------------------------------------------
-- Reversing this migration
-- ---------------------------------------------------------------------------
-- Purely additive; the table is derived and can be rebuilt by re-running
-- section 2. `scripts/migrate.cjs` is forward-only by design, so:
--
--   DROP TABLE current_rankings;
--   DELETE FROM schema_migrations WHERE filename = '0014_current_rankings.sql';
--
-- Nothing else references it: `findCurrentByPerson` is the only reader, and it
-- falls back to no rows rather than to wrong ones.

-- --- 1. the projection -------------------------------------------------------

CREATE TABLE IF NOT EXISTS current_rankings (
  person_id     text NOT NULL,

  -- The list, not the snapshot, is the grain. ON DELETE CASCADE: deleting a
  -- list deletes the standings on it, which is not history loss — the history
  -- is in ranking_entries, under RESTRICT.
  list_id       uuid NOT NULL REFERENCES ranking_lists (list_id) ON DELETE CASCADE,

  -- The REVISION this standing came from (0013). Deleting it removes the row
  -- rather than leaving a standing that cites a snapshot nobody can fetch.
  snapshot_id   uuid NOT NULL REFERENCES ranking_snapshots (snapshot_id) ON DELETE CASCADE,

  rank          int NOT NULL,
  total_points  numeric NOT NULL,
  as_of_date    date NOT NULL,

  -- Denormalised from the snapshot header so a profile can say "12 of 8,431"
  -- without a second query. It is the header's own count, written in the same
  -- transaction as the body, so it cannot disagree with it.
  entry_count   int NOT NULL,

  -- Movement, carried from the entry (0013). NULL prior_rank = new to this
  -- list. GENERATED here for the same reason it is generated there: the delta
  -- and the two numbers it is the difference of cannot drift apart.
  prior_rank    int,
  rank_delta    int GENERATED ALWAYS AS (prior_rank - rank) STORED,

  -- Debugging aid only; never a correctness input. A row that looks stale is
  -- answered by comparing snapshot_id against the list's newest snapshot, not
  -- by trusting a timestamp.
  updated_at    timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (person_id, list_id)
);

-- The profile read is `WHERE person_id = $1`, which the PRIMARY KEY serves as a
-- leading-column range scan — the whole point of the table.

-- "Everyone currently on this list", and the predicate the refresh deletes by.
-- list_id is the SECOND PK column, so it is not otherwise indexed.
CREATE INDEX IF NOT EXISTS current_rankings_list ON current_rankings (list_id);

-- Serves the FK's own cascade check when a snapshot revision is deleted.
-- Without it, deleting one snapshot sequentially scans this table.
CREATE INDEX IF NOT EXISTS current_rankings_snapshot ON current_rankings (snapshot_id);

-- --- 2. backfill from the newest live snapshot of every list ----------------

-- One row per (person, list) by construction: the inner NOT EXISTS picks
-- exactly one snapshot per list — the newest that has not been superseded —
-- and (snapshot_id, person_id) is the PRIMARY KEY of ranking_entries, so a
-- person appears at most once within it.
--
-- `superseded_at IS NULL` on BOTH sides matters. Without it on the outer query
-- a superseded revision could supply the rows; without it in the NOT EXISTS a
-- superseded newer snapshot could suppress the live older one, leaving a list
-- with no current standings at all.
INSERT INTO current_rankings (
  person_id, list_id, snapshot_id, rank, total_points, as_of_date, entry_count, prior_rank
)
SELECT e.person_id, s.list_id, s.snapshot_id, e.rank, e.total_points, s.as_of_date,
       s.entry_count, e.prior_rank
  FROM ranking_snapshots s
  JOIN ranking_entries e ON e.snapshot_id = s.snapshot_id
 WHERE s.superseded_at IS NULL
   AND NOT EXISTS (
         SELECT 1 FROM ranking_snapshots n
          WHERE n.list_id = s.list_id
            AND n.superseded_at IS NULL
            AND n.as_of_date > s.as_of_date)
ON CONFLICT (person_id, list_id) DO NOTHING;

-- --- 3. prove the backfill ---------------------------------------------------

-- The backfill is another statement that fails by doing nothing: a wrong
-- predicate, a list whose only snapshot is superseded, an empty database — each
-- leaves an empty table that looks exactly like a correct one. So assert the
-- INVARIANT against an independent recomputation rather than a count, and
-- separately assert that the work was non-vacuous when there was work to do.
DO $$
DECLARE
  expected bigint;
  actual   bigint;
  mismatch bigint;
  lists    bigint;
BEGIN
  -- The recomputation has to express THE PROJECTION'S definition -- for each
  -- list, the newest live snapshot, then everyone in it -- and NOT the old
  -- query's "each person's newest entry on each list". The two differ for
  -- exactly the population this table exists to drop: somebody who was on a
  -- list in August and is not on it now HAS a newest entry, and must have no
  -- current standing. Recomputing the old way would RAISE on every database
  -- where a single player has ever fallen off a list, i.e. all of them.
  --
  -- It is still an INDEPENDENT check: it picks the snapshot first and joins
  -- second, where section 2 joins first and filters with NOT EXISTS.
  CREATE TEMP TABLE _expected_current ON COMMIT DROP AS
    WITH newest AS (
      SELECT DISTINCT ON (s.list_id) s.snapshot_id, s.list_id
        FROM ranking_snapshots s
       WHERE s.superseded_at IS NULL
       ORDER BY s.list_id, s.as_of_date DESC, s.snapshot_id
    )
    SELECT e.person_id, n.list_id, n.snapshot_id, e.rank
      FROM newest n
      JOIN ranking_entries e ON e.snapshot_id = n.snapshot_id;

  SELECT count(*) INTO expected FROM _expected_current;
  SELECT count(*) INTO actual   FROM current_rankings;

  -- Not merely the same COUNT: the same ROWS, with the same numbers on them,
  -- checked in BOTH directions so neither a missing nor a spurious row hides.
  SELECT count(*) INTO mismatch
    FROM (
      (SELECT person_id, list_id, snapshot_id, rank FROM current_rankings
       EXCEPT
       SELECT person_id, list_id, snapshot_id, rank FROM _expected_current)
      UNION ALL
      (SELECT person_id, list_id, snapshot_id, rank FROM _expected_current
       EXCEPT
       SELECT person_id, list_id, snapshot_id, rank FROM current_rankings)
    ) d;

  IF actual <> expected OR mismatch > 0 THEN
    RAISE EXCEPTION '0014: projection disagrees with ranking_entries -- % row(s) vs % expected, % row(s) not reproducible',
      actual, expected, mismatch;
  END IF;

  -- Non-vacuity: if any live list has a body, the projection must not be empty.
  -- This is what separates "correctly empty" from "silently did nothing" --
  -- a wrong predicate and an empty database leave identical tables behind.
  IF expected > 0 AND actual = 0 THEN
    RAISE EXCEPTION '0014: % current standing(s) were expected but the projection is empty', expected;
  END IF;

  SELECT count(DISTINCT list_id) INTO lists FROM _expected_current;
  RAISE NOTICE '0014: projection holds % current standing(s) across % live list(s)', actual, lists;
END $$;
