-- 0016_derived_lists.sql
--
-- A DERIVED list (ČTS U16 = the U18 list filtered to players aged 16 or under)
-- becomes a list of its own, published beside the list it is derived from.
-- R3 of the design notes (gap G8).
--
-- Before this, `AggregateService` computed every derived ranking a policy
-- declared and `SnapshotsService.generate` threw the result away: the U16 list
-- existed for the length of one function call.
--
-- ---------------------------------------------------------------------------
-- Identity
-- ---------------------------------------------------------------------------
-- A derived list's identity is the ordinary six columns, with the TARGET age
-- category: (policy, body, discipline, level, U16, gender). Lineage is NOT part
-- of identity. Under one policy and body there is one U16 list; the question
-- this migration records is where its entries come from, and that is a fact
-- about the list, not a second list.
--
-- It follows that a native U16 generation and a derived one resolve onto the
-- SAME row. The generator refuses that collision in both directions rather than
-- letting the two writers take turns publishing editions of one list from two
-- different award pools -- see SnapshotsService.
--
-- ---------------------------------------------------------------------------
-- Lineage is immutable
-- ---------------------------------------------------------------------------
-- `derived_from_list_id` is written when the list is created and never again.
-- Re-pointing it would re-file every edition already published as having come
-- from a different source, which is the same history rewrite 0012's identity
-- trigger refuses. A list whose lineage is wrong is retired and a new policy
-- declaration publishes the right one.
--
-- `ranking_snapshots.derived_from_snapshot_id` names the exact source edition
-- (the revision, not just the date) a derived edition was filtered from, so a
-- reader can always say which U18 body a U16 rank came from. Both are written in
-- the generator's single transaction: a reader never sees a U18 edition without
-- its U16 extract, or the reverse.
--
-- RESTRICT on both foreign keys, as 0012 chose for the list FK: deleting a
-- source must not take its derived history with it as a side effect.
--
-- ---------------------------------------------------------------------------
-- Reversing this migration
-- ---------------------------------------------------------------------------
--   DROP TRIGGER IF EXISTS ranking_lists_lineage_immutable ON ranking_lists;
--   DROP FUNCTION IF EXISTS ranking_lists_refuse_lineage_change();
--   ALTER TABLE ranking_snapshots DROP COLUMN derived_from_snapshot_id;
--   ALTER TABLE ranking_lists DROP COLUMN derived_from_list_id;
--   DELETE FROM schema_migrations WHERE filename = '0016_derived_lists.sql';
--
-- Lossy only in the lineage itself: the derived lists and their editions stay,
-- as ordinary lists.

ALTER TABLE ranking_lists
  ADD COLUMN IF NOT EXISTS derived_from_list_id uuid
    REFERENCES ranking_lists (list_id) ON DELETE RESTRICT;

ALTER TABLE ranking_lists DROP CONSTRAINT IF EXISTS ranking_lists_not_derived_from_self;
ALTER TABLE ranking_lists
  ADD CONSTRAINT ranking_lists_not_derived_from_self
  CHECK (derived_from_list_id IS DISTINCT FROM list_id);

-- "Every list derived from this one": what retiring a source has to reach.
CREATE INDEX IF NOT EXISTS ranking_lists_derived_from
  ON ranking_lists (derived_from_list_id)
  WHERE derived_from_list_id IS NOT NULL;

ALTER TABLE ranking_snapshots
  ADD COLUMN IF NOT EXISTS derived_from_snapshot_id uuid
    REFERENCES ranking_snapshots (snapshot_id) ON DELETE RESTRICT;

-- A FOREIGN KEY creates no index on the referencing side, and RESTRICT has to
-- look for referencing rows on every delete of a snapshot.
CREATE INDEX IF NOT EXISTS ranking_snapshots_derived_from
  ON ranking_snapshots (derived_from_snapshot_id)
  WHERE derived_from_snapshot_id IS NOT NULL;

CREATE OR REPLACE FUNCTION ranking_lists_refuse_lineage_change() RETURNS trigger AS $$
BEGIN
  IF NEW.derived_from_list_id IS DISTINCT FROM OLD.derived_from_list_id THEN
    RAISE EXCEPTION
      'ranking_lists lineage is immutable (list %): derived_from_list_id % cannot become %',
      OLD.list_id, OLD.derived_from_list_id, NEW.derived_from_list_id
      USING ERRCODE = 'check_violation';
  END IF;

  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS ranking_lists_lineage_immutable ON ranking_lists;
CREATE TRIGGER ranking_lists_lineage_immutable
  BEFORE UPDATE ON ranking_lists
  FOR EACH ROW EXECUTE FUNCTION ranking_lists_refuse_lineage_change();
