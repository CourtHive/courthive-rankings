-- 0005_create_ranking_entries.sql
--
-- The ranked rows inside a snapshot. Composite PK on (snapshot_id,
-- person_id) keeps an individual snapshot small and the cross-snapshot
-- "where is this person ranked right now?" lookup cheap via
-- ranking_entries_person.
--
-- `bucket_totals` is a freeform jsonb of per-bucket subtotals from the
-- factory's AggregationRules (e.g., { "main": 1200, "consolation": 80 }).

CREATE TABLE IF NOT EXISTS ranking_entries (
  snapshot_id      uuid NOT NULL REFERENCES ranking_snapshots(snapshot_id) ON DELETE CASCADE,
  rank             int NOT NULL,
  person_id        uuid NOT NULL,
  total_points     numeric NOT NULL,
  counting_results int NOT NULL,
  bucket_totals    jsonb,
  meets_minimum    boolean NOT NULL,
  PRIMARY KEY (snapshot_id, person_id)
);

-- "All snapshots this person currently appears on" — TMX participant card.
CREATE INDEX IF NOT EXISTS ranking_entries_person ON ranking_entries (person_id);
