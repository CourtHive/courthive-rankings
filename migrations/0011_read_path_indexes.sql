-- 0011_read_path_indexes.sql
--
-- Indexes for the paged read path (T3, defect B4). No schema change: no column
-- is added, dropped or retyped, and no row is written. Number 0011 is RESERVED
-- for this change in the design notes.
-- 0012 and 0013 stay free for T4 and T5.
--
-- ---------------------------------------------------------------------------
-- Why the entries index
-- ---------------------------------------------------------------------------
-- `ranking_entries` is PRIMARY KEY (snapshot_id, person_id). Reading one list
-- in rank order therefore had no usable index: Postgres fetched every row for
-- the snapshot and sorted it. That was survivable only because the read was
-- unbounded anyway — the whole body was going to be materialised regardless.
--
-- Paging changes the shape of the cost. `ORDER BY rank LIMIT 500 OFFSET 20000`
-- against a sort means sorting all 20,805 rows to return 500 of them, on every
-- page, so paging a large national list would do that work 42 times instead of once
-- and be slower than the defect it replaced. With (snapshot_id, rank) the plan
-- becomes an index scan that stops when the page is full.
--
-- `person_id` is included as the third key column rather than an INCLUDE
-- payload because it is the ORDER BY tiebreak, not just a fetched value: `rank`
-- is not constrained UNIQUE within a snapshot, and an unstable order makes
-- OFFSET paging skip and repeat rows. As a key column it also makes the index
-- covering for findPageInSnapshot's ORDER BY.
--
-- ---------------------------------------------------------------------------
-- Why the person index is replaced
-- ---------------------------------------------------------------------------
-- 0005 created ranking_entries_person on (person_id). The person history query
-- joins to ranking_snapshots and orders by as_of_date, so the date cannot be
-- indexed here — it lives on the other table. What CAN be avoided is the heap
-- fetch: the history read needs every entry column, and a person on four
-- weekly lists for three years has ~624 rows to collect.
--
-- INCLUDE carries the payload in the index leaf without widening the key, so
-- the lookup can be index-only when the visibility map is set. bucket_totals is
-- deliberately EXCLUDED: it is jsonb, ~51% of the row width, and putting it in
-- every leaf would make the index bigger than the win.
--
-- Idempotent: IF NOT EXISTS / IF EXISTS throughout.

-- --- 1. list body, in rank order, one page at a time -------------------------

CREATE INDEX IF NOT EXISTS ranking_entries_snapshot_rank
  ON ranking_entries (snapshot_id, rank, person_id);

-- --- 2. person history, without the heap fetch -------------------------------

CREATE INDEX IF NOT EXISTS ranking_entries_person_covering
  ON ranking_entries (person_id)
  INCLUDE (snapshot_id, rank, total_points, counting_results, meets_minimum);

-- The 0005 index is a strict prefix of the one above with none of the payload,
-- so it can only cost writes and disk from here.
DROP INDEX IF EXISTS ranking_entries_person;

-- --- 3. snapshot header paging ----------------------------------------------

-- `list` orders by (as_of_date DESC, generated_at DESC, snapshot_id) under an
-- all-optional filter, which is exactly the parameterless browse that used to
-- return every header ever written.
CREATE INDEX IF NOT EXISTS ranking_snapshots_as_of_generated
  ON ranking_snapshots (as_of_date DESC, generated_at DESC, snapshot_id);

-- 0004's single-column index on as_of_date is a prefix of it.
DROP INDEX IF EXISTS ranking_snapshots_as_of_date;
