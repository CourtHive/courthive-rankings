-- 0013_snapshot_movement.sql
--
-- Movement -- week-over-week rank change -- becomes a RECORDED fact, and a
-- snapshot gains a REVISION so recomputing one stops destroying the numbers a
-- published movement was derived from.
--
-- Number 0013 is RESERVED for this change in
-- the design notes (task T4, decision 3).
-- 0014 (T5, current_rankings) stays free.
--
-- ---------------------------------------------------------------------------
-- Why movement cannot be derived at read time
-- ---------------------------------------------------------------------------
-- Today there is no movement anywhere: no column, no endpoint. The obvious
-- shape -- "join this week's entry to last week's and subtract" -- is not
-- available, because generate() REPLACES a snapshot's body. Recompute a past
-- week and every delta anyone ever published against it silently becomes a
-- different number, with nothing recording which numbers were true when. A
-- published "up 7 places" that cannot be reproduced is a number a federation
-- cannot defend, and rank movement is read by players, not by machines.
--
-- So the delta is computed once, inside the transaction that writes the body,
-- against the snapshot that was current at the time, and stored.
--
-- ---------------------------------------------------------------------------
-- Revision: a new snapshot_id, not a counter beside (list_id, as_of_date)
-- ---------------------------------------------------------------------------
-- The prompt left this open. It is decided here as: a regeneration MINTS A NEW
-- snapshot_id, the previous row is marked superseded_at, and both stay.
--
-- The alternative -- a revision counter on a stable snapshot_id, body replaced
-- in place -- does not do the job it is being added for. The point of a
-- revision is that "a recompute does not destroy published history"; a counter
-- that only records HOW MANY times the body was overwritten still overwrites
-- it. Every prior rank a movement was computed from is still gone.
--
-- Minting a new id also makes an existing claim true for the first time.
-- 0011/#90 put `Cache-Control: public, max-age=31536000, immutable` on
-- GET /rankings/snapshots/:snapshotId, and snapshots.controller.ts documents
-- the lie in its own header comment: the content at that URL could change under
-- a recompute, and the ETag over generated_at was the mitigation. After this
-- migration a snapshot_id addresses one immutable body for good. That is the
-- strongest argument for the new-id form, and it is why #90 wrote "the real fix
-- is snapshot revisions, which T4 owns".
--
-- What it does to the unique index (the prompt asks explicitly):
--
--   BEFORE   UNIQUE (list_id, as_of_date)                    -- 0012
--   AFTER    UNIQUE (list_id, as_of_date) WHERE superseded_at IS NULL
--            UNIQUE (list_id, as_of_date, revision)
--
-- The partial index is the one that carries 0012's guarantee forward unchanged:
-- a list still has exactly ONE snapshot per date. It just says "one CURRENT
-- one" instead of "one row". The full index makes revision numbering
-- non-negotiable rather than advisory, so two writers cannot both mint
-- revision 4.
--
-- Superseding is an UPDATE of superseded_at BEFORE the new row is inserted, so
-- the partial unique index is never transiently violated. That ordering is why
-- supersession is a timestamp rather than a `superseded_by uuid` FK pointing at
-- the successor: the FK's target has to exist first, which forces the insert
-- ahead of the update and puts two current rows in the table between the two
-- statements. A unique INDEX cannot be deferred (only a unique CONSTRAINT can,
-- and a constraint cannot be partial), so that window is a hard failure rather
-- than a tolerable one. The successor is not lost by leaving it out -- it is
-- (list_id, as_of_date, revision + 1).
--
-- ---------------------------------------------------------------------------
-- Where each fact lives: the pair on the snapshot, the person on the entry
-- ---------------------------------------------------------------------------
-- Decision 3 says "store prior_snapshot_id, prior_rank, rank_delta on the
-- entry". Two of those three land on the entry here; prior_snapshot_id lands on
-- the SNAPSHOT instead, and this is the one place this migration departs from
-- the letter of the plan.
--
-- The reason is that prior_snapshot_id is INVARIANT across a snapshot's body.
-- "The previous snapshot of the same list" is one row for the whole list, not
-- one per person -- a player missing from it is NEW to the list (prior_rank
-- NULL), which is a different fact from having been compared against some
-- older week. Writing an invariant 16-byte uuid onto every entry is ~3.3 GB a
-- year at the national-federation cadence this design is sized for (~160M entries/year), and
-- it is two copies of one fact that can disagree -- the divergence class
-- architectural-standards A11 and 0012's own header both argue against.
--
-- Nothing is lost at the read model. findByPersonWithSnapshots and
-- findCurrentByPerson already JOIN ranking_snapshots and already return its
-- columns wholesale (SNAPSHOT_JOIN_COLUMNS), so the profile read that renders
-- movement gets prior_snapshot_id for free, on the query it was already
-- running. The three fields decision 3 asks for arrive together at the caller;
-- only the storage is normalised.
--
-- ---------------------------------------------------------------------------
-- The policy-version boundary
-- ---------------------------------------------------------------------------
-- Decision 4: movement that spans a rules revision must be FLAGGED, never
-- silently presented, because part of such a change is an artefact of the rules
-- changing rather than of anyone playing. 0012 took policy_version out of list
-- identity, so a revised policy now REPLACES the dated snapshot and records the
-- new version -- and nothing else in the schema records that a boundary was
-- crossed.
--
-- prior_policy_version is stored and policy_version_changed is GENERATED from
-- it, so the flag cannot drift from the version it describes. It is NULL, not
-- false, when there is no prior snapshot: "no comparison was made" and "a
-- comparison was made and the rules were the same" are different answers, and
-- collapsing them to false is the fail-open shape architectural standard A3
-- rules out.
--
-- ---------------------------------------------------------------------------
-- The cadence gap
-- ---------------------------------------------------------------------------
-- "If the prior snapshot is not the expected cadence step, record that rather
-- than presenting a two-week delta as one week."
--
-- Nothing in the schema knew what a list's cadence WAS, so an expectation is
-- added: ranking_lists.cadence_days, nullable, admin metadata in the same class
-- as display_name -- 0012's immutability trigger guards the six identity
-- columns and leaves it editable. It is deliberately NOT inferred from a list's
-- own history: a modal interval computed over two snapshots is a guess, and a
-- guess is what would produce the false "one week" this is meant to prevent.
--
-- Both halves are recorded ON THE SNAPSHOT: prior_as_of_date (the fact) and
-- cadence_days (the expectation in force at generation). movement_interval_days
-- and cadence_gap are GENERATED from them, so the assessment is reproducible
-- for good -- an admin correcting a list's cadence next year does not silently
-- reclassify deltas that were already published. That is the same argument the
-- delta itself is stored for.
--
-- cadence_gap is NULL when there is no prior snapshot or no known cadence.
-- Recording a 14-day interval with no claim about it beats claiming "normal
-- step" on the strength of not knowing.
--
-- ---------------------------------------------------------------------------
-- Backfill
-- ---------------------------------------------------------------------------
-- Existing snapshots are revision 1 and current. Section 4 then backfills
-- movement across the snapshots that already exist, because their bodies ARE
-- what is published today -- so the derivation is honest exactly once, here,
-- and never again. Section 5 asserts it: every snapshot with a predecessor on
-- its list must carry prior_snapshot_id, and no entry may hold a prior_rank
-- that its prior snapshot does not actually contain.
--
-- COST NOTE. rank_delta and the three generated snapshot columns are STORED, so
-- ADD COLUMN rewrites both tables rather than being a catalogue-only change.
-- Production carries 4 lists / 4 snapshots today, so this is instant; at the
-- ~160M-row scale this design is sized for, this file wants a maintenance
-- window and the rewrite is the reason.
--
-- ---------------------------------------------------------------------------
-- Reversing this migration
-- ---------------------------------------------------------------------------
-- `scripts/migrate.cjs` is forward-only by design, so the reverse is recorded
-- rather than executed. It is a pure DDL undo -- every column added here is
-- derived from state that survives it, except the movement backfill itself,
-- which section 4 can recompute:
--
--   ALTER TABLE ranking_entries DROP COLUMN rank_delta;
--   ALTER TABLE ranking_entries DROP COLUMN prior_rank;
--   DROP INDEX IF EXISTS ranking_snapshots_list_as_of_current;
--   DROP INDEX IF EXISTS ranking_snapshots_list_as_of_revision;
--   CREATE UNIQUE INDEX ranking_snapshots_list_as_of
--     ON ranking_snapshots (list_id, as_of_date);   -- fails if any list has
--                                                   -- more than one revision
--   ALTER TABLE ranking_snapshots
--     DROP COLUMN cadence_gap, DROP COLUMN policy_version_changed,
--     DROP COLUMN movement_interval_days, DROP COLUMN cadence_days,
--     DROP COLUMN prior_policy_version, DROP COLUMN prior_as_of_date,
--     DROP COLUMN prior_snapshot_id, DROP COLUMN superseded_at,
--     DROP COLUMN revision;
--   ALTER TABLE ranking_lists DROP COLUMN cadence_days;
--   DELETE FROM schema_migrations WHERE filename = '0013_snapshot_movement.sql';
--
-- The one step that is NOT reversible is the 0012 index: once a list has two
-- revisions of one date, restoring UNIQUE (list_id, as_of_date) requires
-- deleting the superseded ones. That is a decision, not a mechanical undo, so
-- it is left to whoever reverses rather than written here.

-- --- 1. the cadence expectation ---------------------------------------------

-- Metadata, like display_name: mutable, outside the identity index, and
-- therefore untouched by 0012's ranking_lists_identity_immutable trigger.
-- NULL means "we do not know how often this list publishes", which is a
-- perfectly good answer and the one every existing row gets.
ALTER TABLE ranking_lists ADD COLUMN IF NOT EXISTS cadence_days int;

ALTER TABLE ranking_lists DROP CONSTRAINT IF EXISTS ranking_lists_cadence_days_check;
ALTER TABLE ranking_lists
  ADD CONSTRAINT ranking_lists_cadence_days_check
  CHECK (cadence_days IS NULL OR cadence_days > 0);

-- --- 2. revision and supersession -------------------------------------------

ALTER TABLE ranking_snapshots ADD COLUMN IF NOT EXISTS revision int NOT NULL DEFAULT 1;
-- NULL = this is the current revision of its (list, date). Set when a
-- regeneration mints the next one.
ALTER TABLE ranking_snapshots ADD COLUMN IF NOT EXISTS superseded_at timestamptz;

ALTER TABLE ranking_snapshots DROP CONSTRAINT IF EXISTS ranking_snapshots_revision_check;
ALTER TABLE ranking_snapshots
  ADD CONSTRAINT ranking_snapshots_revision_check CHECK (revision >= 1);

-- --- 3. what this snapshot was compared against -----------------------------

-- ON DELETE SET NULL rather than RESTRICT: deleting an old snapshot must not be
-- blocked by a later one pointing back at it, and losing the pointer degrades
-- to "no prior recorded" rather than to a wrong prior. prior_rank on the
-- entries is unaffected -- it is the number that was published, and it stays
-- true whatever happens to the row it came from.
ALTER TABLE ranking_snapshots
  ADD COLUMN IF NOT EXISTS prior_snapshot_id uuid
  REFERENCES ranking_snapshots (snapshot_id) ON DELETE SET NULL;

-- Denormalised from the prior snapshot so the interval below can be GENERATED.
-- A generated column may only read columns of its own row, and that constraint
-- is the point: the interval is then arithmetic the database performs, not a
-- number an application remembered to keep in step.
ALTER TABLE ranking_snapshots ADD COLUMN IF NOT EXISTS prior_as_of_date date;
ALTER TABLE ranking_snapshots ADD COLUMN IF NOT EXISTS prior_policy_version text;

-- The expectation in force AT GENERATION, copied from ranking_lists.cadence_days.
-- Copied rather than joined for the same reason: an admin correcting the
-- cadence must not retroactively reclassify a delta that has already been
-- published under the old expectation.
ALTER TABLE ranking_snapshots ADD COLUMN IF NOT EXISTS cadence_days int;

-- --- 4. backfill movement over the snapshots that already exist -------------

-- Each existing snapshot's predecessor is the previous as_of_date on the same
-- list. One pass with lag() over (PARTITION BY list_id ORDER BY as_of_date)
-- rather than a per-row lookup -- and list_id is the surrogate key 0012 added
-- precisely so this is a partition rather than a seven-column self-join with
-- NULL-equality traps. The 0012 unique index is still in force here (section 8
-- replaces it), so there is exactly one row per (list, date) and lag() has one
-- unambiguous predecessor to return.
WITH chain AS (
  SELECT snapshot_id,
         lag(snapshot_id)    OVER w AS prior_snapshot_id,
         lag(as_of_date)     OVER w AS prior_as_of_date,
         lag(policy_version) OVER w AS prior_policy_version
    FROM ranking_snapshots
  WINDOW w AS (PARTITION BY list_id ORDER BY as_of_date)
)
UPDATE ranking_snapshots rs
   SET prior_snapshot_id    = chain.prior_snapshot_id,
       prior_as_of_date     = chain.prior_as_of_date,
       prior_policy_version = chain.prior_policy_version
  FROM chain
 WHERE chain.snapshot_id = rs.snapshot_id
   AND chain.prior_snapshot_id IS NOT NULL
   AND rs.prior_snapshot_id IS NULL;

-- --- 5. the movement columns on the body ------------------------------------

-- NULL means this person was not in the prior snapshot -- new to the list -- or
-- there was no prior snapshot at all. Which of the two is answered by the
-- snapshot's prior_snapshot_id, one join away, and the distinction matters:
-- "arrived this week" and "the list has no history yet" render differently.
ALTER TABLE ranking_entries ADD COLUMN IF NOT EXISTS prior_rank int;

-- POSITIVE MEANS MOVED UP: rank 7 -> 3 is +4. Ranks count downward and movement
-- reads upward, and a sign convention that has to be remembered is one that
-- gets inverted in a template eventually. Generated, so it cannot disagree with
-- the two numbers it is the difference of, and NULL exactly when prior_rank is.
ALTER TABLE ranking_entries
  ADD COLUMN IF NOT EXISTS rank_delta int GENERATED ALWAYS AS (prior_rank - rank) STORED;

-- Backfill from each snapshot's now-known predecessor. Both sides of the join
-- are the PRIMARY KEY (snapshot_id, person_id).
UPDATE ranking_entries e
   SET prior_rank = p.rank
  FROM ranking_snapshots rs
  JOIN ranking_entries p ON p.snapshot_id = rs.prior_snapshot_id
 WHERE e.snapshot_id = rs.snapshot_id
   AND p.person_id = e.person_id
   AND e.prior_rank IS NULL;

-- --- 6. the derived assessments ---------------------------------------------

-- NULL, not false, when nothing was compared. "No comparison was made" and "a
-- comparison was made and nothing changed" are different answers; collapsing
-- them is what makes a flag fail open (architectural standard A3).
ALTER TABLE ranking_snapshots
  ADD COLUMN IF NOT EXISTS movement_interval_days int
  GENERATED ALWAYS AS (as_of_date - prior_as_of_date) STORED;

ALTER TABLE ranking_snapshots
  ADD COLUMN IF NOT EXISTS policy_version_changed boolean
  GENERATED ALWAYS AS (
    CASE WHEN prior_policy_version IS NULL THEN NULL
         ELSE prior_policy_version IS DISTINCT FROM policy_version END
  ) STORED;

ALTER TABLE ranking_snapshots
  ADD COLUMN IF NOT EXISTS cadence_gap boolean
  GENERATED ALWAYS AS (
    CASE WHEN prior_as_of_date IS NULL OR cadence_days IS NULL THEN NULL
         ELSE (as_of_date - prior_as_of_date) IS DISTINCT FROM cadence_days END
  ) STORED;

-- --- 7. the movement columns must agree with each other ---------------------

-- The three prior_* columns are one fact in three parts. A row carrying a
-- prior_as_of_date with no prior_snapshot_id is a movement whose provenance
-- cannot be checked, which is the state this whole migration exists to prevent.
ALTER TABLE ranking_snapshots DROP CONSTRAINT IF EXISTS ranking_snapshots_prior_complete_check;
ALTER TABLE ranking_snapshots
  ADD CONSTRAINT ranking_snapshots_prior_complete_check
  CHECK (
    (prior_snapshot_id IS NULL) = (prior_as_of_date IS NULL)
    AND (prior_snapshot_id IS NULL) = (prior_policy_version IS NULL)
  );

-- A prior that is not earlier is not a prior. Without this a caller could point
-- a snapshot at itself or at next week and publish a delta with the sign
-- reversed, and every column above would be internally consistent about it.
ALTER TABLE ranking_snapshots DROP CONSTRAINT IF EXISTS ranking_snapshots_prior_earlier_check;
ALTER TABLE ranking_snapshots
  ADD CONSTRAINT ranking_snapshots_prior_earlier_check
  CHECK (prior_as_of_date IS NULL OR prior_as_of_date < as_of_date);

-- --- 8. the key becomes (list, date, revision) ------------------------------

DROP INDEX IF EXISTS ranking_snapshots_list_as_of;

-- 0012's guarantee, carried forward verbatim: one snapshot per list per date.
-- It now says one CURRENT snapshot, which is the same promise to every reader
-- that is not deliberately asking for history.
CREATE UNIQUE INDEX IF NOT EXISTS ranking_snapshots_list_as_of_current
  ON ranking_snapshots (list_id, as_of_date)
  WHERE superseded_at IS NULL;

-- Revision numbering is enforced, not advisory. This is also the index that
-- serves "every revision of this dated list, newest first".
CREATE UNIQUE INDEX IF NOT EXISTS ranking_snapshots_list_as_of_revision
  ON ranking_snapshots (list_id, as_of_date, revision);

-- No separate index for "the previous snapshot of this list": that query is
-- (list_id = $1 AND as_of_date < $2 AND superseded_at IS NULL) ORDER BY
-- as_of_date DESC LIMIT 1, which is a backwards range scan on
-- ranking_snapshots_list_as_of_current and stops at the first row.
--
-- Nor a partial copy of 0011's ranking_snapshots_as_of_generated for the
-- current-only browse. Superseded rows only ever exist where somebody
-- recomputed, so the partial index would carry essentially every row of the
-- full one and buy no selectivity -- two indexes, one write cost each, one
-- plan. Revisit if recomputes ever become routine rather than exceptional.

-- --- 9. prove the backfill --------------------------------------------------

-- Section 4 is the kind of statement that fails by doing nothing. A LATERAL
-- that matched no rows, a list whose snapshots all share one date, an
-- as_of_date stored as text somewhere upstream -- each leaves the table looking
-- exactly like a database that legitimately has no prior snapshots, and the
-- movement columns then stay silently empty forever. So assert the invariant
-- rather than the count: every snapshot that HAS an earlier sibling on its list
-- must now name one.
DO $$
DECLARE
  unlinked   bigint;
  linked     bigint;
  moved      bigint;
  impossible bigint;
BEGIN
  SELECT count(*) INTO unlinked
    FROM ranking_snapshots rs
   WHERE rs.prior_snapshot_id IS NULL
     AND EXISTS (SELECT 1 FROM ranking_snapshots p
                  WHERE p.list_id = rs.list_id AND p.as_of_date < rs.as_of_date);
  IF unlinked > 0 THEN
    RAISE EXCEPTION '0013: % snapshot(s) have an earlier snapshot on their list but no prior_snapshot_id', unlinked;
  END IF;

  -- A prior_rank that its prior snapshot does not contain would be a published
  -- movement against a number nobody ever held.
  SELECT count(*) INTO impossible
    FROM ranking_entries e
    JOIN ranking_snapshots rs ON rs.snapshot_id = e.snapshot_id
   WHERE e.prior_rank IS NOT NULL
     AND NOT EXISTS (SELECT 1 FROM ranking_entries p
                      WHERE p.snapshot_id = rs.prior_snapshot_id
                        AND p.person_id = e.person_id
                        AND p.rank = e.prior_rank);
  IF impossible > 0 THEN
    RAISE EXCEPTION '0013: % entr(y/ies) carry a prior_rank absent from their prior snapshot', impossible;
  END IF;

  SELECT count(*) INTO linked FROM ranking_snapshots WHERE prior_snapshot_id IS NOT NULL;
  SELECT count(*) INTO moved  FROM ranking_entries   WHERE prior_rank IS NOT NULL;
  RAISE NOTICE '0013: % snapshot(s) linked to a predecessor; % entr(y/ies) carry a prior rank', linked, moved;
END $$;
