-- 0012_ranking_lists.sql
--
-- A ranking LIST becomes an entity with its own row and its own surrogate key,
-- and a snapshot becomes a dated materialisation OF a list.
--
-- Number 0012 is RESERVED for this change in
-- the design notes (task T7, decision 4).
-- 0013 (T4, movement columns) and 0014 (T5, current_rankings) stay free.
--
-- ---------------------------------------------------------------------------
-- Why
-- ---------------------------------------------------------------------------
-- 0010 gave a SNAPSHOT an eight-column identity: (policy_name, policy_version,
-- body_id, discipline, level_code, age_category_code, gender, as_of_date). A
-- LIST is that tuple minus as_of_date -- and nothing in the schema named that
-- concept. "The previous snapshot of the same list" (which movement needs) and
-- the grain of a per-person current-rankings projection were therefore both a
-- seven-column self-join whose nullable columns need IS NOT DISTINCT FROM at
-- every call site. One call site that writes `=` instead silently matches
-- nothing, and a projection keyed on the wrong grain is wrong rather than slow.
--
-- policy_version is deliberately NOT part of list identity. Federations revise
-- their rules annually and a player still regards "the 18s national list" as
-- one list; the version stays recorded on each snapshot. See "the consequence"
-- below -- it changes what a regeneration under a new version does.
--
-- A display_name is NOT identity either. body_id is the identifier; "Federation
-- South -- Boys 16s" is a mutable label. Renaming must never fork a list,
-- which is exactly what a concatenated text key would have done.
--
-- ---------------------------------------------------------------------------
-- Keep the identity columns on ranking_snapshots, or drop them for the FK?
-- ---------------------------------------------------------------------------
-- KEPT, denormalised, with a trigger that makes disagreement impossible.
--
-- The case for dropping them is that two copies of the same fact can diverge.
-- The case for keeping them is query locality: every read path already selects
-- them (the person-history join returns the snapshot header wholesale), and the
-- 0010 browse index (body_id, as_of_date DESC) is on this table.
--
-- What settles it is that the divergence can be closed cheaply, in the
-- database, while the locality cannot be bought back. The obvious closer -- a
-- composite FK from the snapshot's identity columns to the list's -- does NOT
-- work, and that was measured rather than assumed (PostgreSQL 17.10, local;
-- the semantics are MATCH SIMPLE, unchanged since 9.x):
--
--   * MATCH SIMPLE (the default): if ANY column of the key is NULL the
--     constraint is not checked at all. A snapshot naming a body that exists in
--     no list row INSERTED successfully with discipline NULL. Four of the six
--     identity columns are nullable and are NULL in the common case, so the FK
--     would be inert exactly where it is needed.
--
--   * MATCH FULL: rejects any mix of NULL and non-NULL key values -- i.e. it
--     rejects the NORMAL shape of a junior list (body and age set, discipline
--     and level_code NULL): "MATCH FULL does not allow mixing of null and
--     nonnull key values".
--
-- So the agreement is enforced by a BEFORE ROW trigger instead (section 7). It
-- refuses a disagreeing write rather than silently rewriting it: a snapshot
-- whose columns disagree with its list is a caller bug, and correcting it in
-- place would hide the bug and publish a row nobody asked for.
--
-- This is the same argument 0010 made for the discipline CHECK: the generator
-- is not the only possible writer. An admin backfill and the future
-- published-list ingest both write this table.
--
-- ---------------------------------------------------------------------------
-- The consequence: policy_version leaves the snapshot's KEY
-- ---------------------------------------------------------------------------
-- The unique index becomes (list_id, as_of_date). policy_version stays as a
-- recorded column but no longer separates two rows, so regenerating the same
-- dated list under a new policy version now REPLACES the snapshot instead of
-- creating a second one beside it. That follows from the decision above: if the
-- version does not identify the list, two versions of the same date are two
-- generations of one thing, not two things. The dated history of a list is what
-- carries the version change forward; T4's revision is what will carry the
-- history of regenerations.
--
-- Section 5 collapses any pre-existing rows that differ only by policy_version,
-- keeping the newest generated_at, because the new index cannot be built over
-- them. Its RAISE NOTICE puts the count in the deploy log.
--
-- ---------------------------------------------------------------------------
-- Ending a list
-- ---------------------------------------------------------------------------
-- ended_at is written EXPLICITLY, by an admin, and by nothing else. "No
-- snapshot for N cadence periods" is a derived staleness question and must stay
-- a query, not a write: a federation skipping a publication week is not the
-- same event as a list being retired, and a schema that conflates them cannot
-- tell them apart afterwards.
--
-- An identity change does not end a list either -- it produces a DIFFERENT row,
-- because identity is the unique key. The old row stays, with its history, and
-- section 7's second trigger refuses an in-place identity edit so that an
-- UPDATE cannot silently migrate a list's history onto a new identity.
--
-- ---------------------------------------------------------------------------
-- Reversing this migration
-- ---------------------------------------------------------------------------
-- No information is lost, so it reverses exactly. `scripts/migrate.cjs` is
-- forward-only by design, so the reverse is recorded here rather than executed:
--
--   DROP TRIGGER IF EXISTS ranking_lists_identity_immutable ON ranking_lists;
--   DROP TRIGGER IF EXISTS ranking_snapshots_identity_agrees ON ranking_snapshots;
--   DROP FUNCTION IF EXISTS ranking_lists_refuse_identity_change();
--   DROP FUNCTION IF EXISTS ranking_snapshots_identity_matches_list();
--   DROP INDEX IF EXISTS ranking_snapshots_list_as_of;
--   CREATE UNIQUE INDEX ranking_snapshots_identity
--     ON ranking_snapshots (policy_name, policy_version, body_id, discipline,
--                           level_code, age_category_code, gender, as_of_date)
--     NULLS NOT DISTINCT;
--   ALTER TABLE ranking_snapshots DROP CONSTRAINT ranking_snapshots_list_fk;
--   ALTER TABLE ranking_snapshots DROP COLUMN list_id;
--   DROP TABLE ranking_lists;
--   DELETE FROM schema_migrations WHERE filename = '0012_ranking_lists.sql';
--
-- The snapshots keep every identity column throughout, which is why the reverse
-- is a pure DDL undo: ranking_lists is derived from them and can be rebuilt by
-- re-running this file. The one thing the reverse cannot restore is a row
-- section 5 deleted as a policy_version duplicate -- same class of one-way step
-- as 0010's dedupe, and logged the same way.

-- --- 1. the entity -----------------------------------------------------------

CREATE TABLE IF NOT EXISTS ranking_lists (
  list_id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),

  -- Identity. Mirrors ranking_snapshots' columns EXCEPT policy_version.
  policy_name       text NOT NULL,
  body_id           text NOT NULL,
  discipline        text,
  level_code        text,
  age_category_code text,
  gender            text,

  -- Metadata. Mutable, and deliberately outside the identity index.
  display_name      text,
  created_at        timestamptz NOT NULL DEFAULT now(),
  ended_at          timestamptz,

  CONSTRAINT ranking_lists_discipline_check
    CHECK (discipline IS NULL OR discipline IN ('SINGLES', 'DOUBLES'))
);

-- NULLS NOT DISTINCT for the same reason 0010 needed it: four of the six
-- columns are nullable, "not split on this axis" is a real value, and under the
-- default NULLS DISTINCT two category-less lists would never conflict, so
-- resolve-or-create would mint a new list on every generation run.
CREATE UNIQUE INDEX IF NOT EXISTS ranking_lists_identity
  ON ranking_lists (policy_name, body_id, discipline, level_code, age_category_code, gender)
  NULLS NOT DISTINCT;

-- "Every list this body publishes" -- the section browse, without reaching into
-- ranking_snapshots at all, which is the point of having the entity.
CREATE INDEX IF NOT EXISTS ranking_lists_body ON ranking_lists (body_id);

-- --- 2. the foreign key column ----------------------------------------------

ALTER TABLE ranking_snapshots ADD COLUMN IF NOT EXISTS list_id uuid;

-- --- 3. backfill: one list per distinct identity among existing snapshots ----

-- GROUP BY treats NULLs as equal (unlike a UNIQUE constraint), so this yields
-- exactly one row per identity, including the category-less ones.
-- created_at is the first time we ever materialised that list rather than now():
-- a list that has published since August did not come into existence today.
INSERT INTO ranking_lists (
  policy_name, body_id, discipline, level_code, age_category_code, gender, created_at
)
SELECT policy_name, body_id, discipline, level_code, age_category_code, gender, min(generated_at)
  FROM ranking_snapshots
 GROUP BY policy_name, body_id, discipline, level_code, age_category_code, gender
ON CONFLICT DO NOTHING;

UPDATE ranking_snapshots rs
   SET list_id = l.list_id
  FROM ranking_lists l
 WHERE rs.list_id IS NULL
   AND rs.policy_name = l.policy_name
   AND rs.body_id = l.body_id
   AND rs.discipline        IS NOT DISTINCT FROM l.discipline
   AND rs.level_code        IS NOT DISTINCT FROM l.level_code
   AND rs.age_category_code IS NOT DISTINCT FROM l.age_category_code
   AND rs.gender            IS NOT DISTINCT FROM l.gender;

-- --- 4. no snapshot may be left without a list ------------------------------

-- A snapshot with a NULL list_id after this point is silent data loss: it is a
-- list nobody can find, and the SET NOT NULL below would fail with an error
-- naming the column rather than the number of rows. Fail here instead, loudly,
-- inside the migration's transaction, so a deploy log says how many and the
-- database is left untouched.
DO $$
DECLARE
  orphans bigint;
  lists   bigint;
  snaps   bigint;
BEGIN
  SELECT count(*) INTO orphans FROM ranking_snapshots WHERE list_id IS NULL;
  IF orphans > 0 THEN
    RAISE EXCEPTION '0012: % snapshot(s) did not land on a ranking_lists row', orphans;
  END IF;

  SELECT count(*) INTO lists FROM ranking_lists;
  SELECT count(*) INTO snaps FROM ranking_snapshots;
  RAISE NOTICE '0012: % snapshot(s) resolved onto % list(s)', snaps, lists;
END $$;

ALTER TABLE ranking_snapshots ALTER COLUMN list_id SET NOT NULL;

-- RESTRICT, not CASCADE: deleting a list must not take a decade of published
-- lists with it as a side effect. Retiring a list is ended_at.
ALTER TABLE ranking_snapshots DROP CONSTRAINT IF EXISTS ranking_snapshots_list_fk;
ALTER TABLE ranking_snapshots
  ADD CONSTRAINT ranking_snapshots_list_fk
  FOREIGN KEY (list_id) REFERENCES ranking_lists (list_id) ON DELETE RESTRICT;

-- --- 5. collapse rows that differ only by policy_version --------------------

-- The new key is (list_id, as_of_date); the old one carried policy_version, so
-- two generations of one dated list under two versions are two rows today and
-- one row afterwards. Newest generated_at survives, entries cascade, and the
-- count reaches the deploy log rather than disappearing.
DO $$
DECLARE
  removed bigint;
BEGIN
  WITH ranked AS (
    SELECT snapshot_id,
           row_number() OVER (
             PARTITION BY list_id, as_of_date
             ORDER BY generated_at DESC, snapshot_id DESC
           ) AS n
      FROM ranking_snapshots
  )
  DELETE FROM ranking_snapshots rs
   USING ranked
   WHERE rs.snapshot_id = ranked.snapshot_id
     AND ranked.n > 1;

  GET DIAGNOSTICS removed = ROW_COUNT;
  IF removed > 0 THEN
    RAISE NOTICE '0012: removed % snapshot(s) that differed only by policy_version (entries cascaded)', removed;
  END IF;
END $$;

-- --- 6. the snapshot key becomes (list, date) -------------------------------

DROP INDEX IF EXISTS ranking_snapshots_identity;

-- No NULLS NOT DISTINCT needed here: both columns are NOT NULL. The nullable
-- part of the identity now lives on ranking_lists, which is the whole point --
-- the NULL semantics are resolved once, at list resolution, instead of on every
-- snapshot write.
CREATE UNIQUE INDEX IF NOT EXISTS ranking_snapshots_list_as_of
  ON ranking_snapshots (list_id, as_of_date);

-- --- 7. the agreement the FK cannot enforce ---------------------------------

CREATE OR REPLACE FUNCTION ranking_snapshots_identity_matches_list() RETURNS trigger AS $$
DECLARE
  l ranking_lists%ROWTYPE;
BEGIN
  SELECT * INTO l FROM ranking_lists WHERE list_id = NEW.list_id;
  IF NOT FOUND THEN
    -- Unreachable while the FK holds; kept so the function is correct on its
    -- own terms rather than only in the presence of another constraint.
    RAISE EXCEPTION 'ranking_snapshots.list_id % names no ranking_lists row', NEW.list_id
      USING ERRCODE = 'foreign_key_violation';
  END IF;

  IF NEW.policy_name       IS DISTINCT FROM l.policy_name
     OR NEW.body_id           IS DISTINCT FROM l.body_id
     OR NEW.discipline        IS DISTINCT FROM l.discipline
     OR NEW.level_code        IS DISTINCT FROM l.level_code
     OR NEW.age_category_code IS DISTINCT FROM l.age_category_code
     OR NEW.gender            IS DISTINCT FROM l.gender
  THEN
    RAISE EXCEPTION
      'snapshot identity (%, %, %, %, %, %) disagrees with list % (%, %, %, %, %, %)',
      NEW.policy_name, NEW.body_id, NEW.discipline, NEW.level_code,
      NEW.age_category_code, NEW.gender, l.list_id, l.policy_name, l.body_id,
      l.discipline, l.level_code, l.age_category_code, l.gender
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ranking_snapshots_identity_agrees ON ranking_snapshots;
CREATE TRIGGER ranking_snapshots_identity_agrees
  BEFORE INSERT OR UPDATE ON ranking_snapshots
  FOR EACH ROW EXECUTE FUNCTION ranking_snapshots_identity_matches_list();

-- An identity change ENDS a list and starts a different one; it never migrates
-- an existing one. Without this, `UPDATE ranking_lists SET body_id = ...` would
-- silently re-file every snapshot ever published under the old body -- history
-- rewritten by one statement, with no row saying so. display_name, ended_at and
-- created_at stay editable: the label is not identity, and retiring a list is
-- the one state change a list HAS.
CREATE OR REPLACE FUNCTION ranking_lists_refuse_identity_change() RETURNS trigger AS $$
BEGIN
  IF NEW.policy_name       IS DISTINCT FROM OLD.policy_name
     OR NEW.body_id           IS DISTINCT FROM OLD.body_id
     OR NEW.discipline        IS DISTINCT FROM OLD.discipline
     OR NEW.level_code        IS DISTINCT FROM OLD.level_code
     OR NEW.age_category_code IS DISTINCT FROM OLD.age_category_code
     OR NEW.gender            IS DISTINCT FROM OLD.gender
  THEN
    RAISE EXCEPTION
      'ranking_lists identity is immutable (list %): an identity change is a NEW list, not an edit',
      OLD.list_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ranking_lists_identity_immutable ON ranking_lists;
CREATE TRIGGER ranking_lists_identity_immutable
  BEFORE UPDATE ON ranking_lists
  FOR EACH ROW EXECUTE FUNCTION ranking_lists_refuse_identity_change();
