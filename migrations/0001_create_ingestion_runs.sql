-- 0001_create_ingestion_runs.sql
--
-- Every inbound tournament record produces one ingestion_runs row. The
-- same `tournament_id` can be re-ingested (corrections, policy changes);
-- when that happens, the older run gets `superseded_by = <new run id>`
-- and downstream aggregation filters by `superseded_by IS NULL` so only
-- the currently-active run contributes to ranking snapshots.
--
-- `identity_status`:
--   'resolved' — every participant resolved cleanly via courthive-persons
--   'pending'  — at least one participant was minted with provisional id
--                or returned as a fuzzy candidate awaiting review
--   'flagged'  — operator intervention required before any aggregation

CREATE TABLE IF NOT EXISTS ingestion_runs (
  ingestion_run_id  uuid PRIMARY KEY,
  tournament_id     text NOT NULL,
  source            text NOT NULL,
  source_ref        text,
  policy_name       text NOT NULL,
  policy_version    text NOT NULL,
  ingested_at       timestamptz NOT NULL DEFAULT now(),
  identity_status   text NOT NULL DEFAULT 'resolved',
  superseded_by     uuid REFERENCES ingestion_runs(ingestion_run_id)
);

CREATE INDEX IF NOT EXISTS ingestion_runs_active
  ON ingestion_runs (tournament_id, policy_name, policy_version)
  WHERE superseded_by IS NULL;

CREATE INDEX IF NOT EXISTS ingestion_runs_tournament_idx
  ON ingestion_runs (tournament_id);
