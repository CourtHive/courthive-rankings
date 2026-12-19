-- 0002_create_tournament_records.sql
--
-- Snapshot of the inbound TODS tournament record at ingestion time. The
-- pipeline keeps its own copy so it never has to reach back to CFS or
-- the federation source during re-aggregation. Once a row exists here +
-- in point_awards, the upstream source is free to delete its copy and
-- the pipeline remains operational.
--
-- 1:1 with ingestion_runs — the ingestion_run_id is the primary key.

CREATE TABLE IF NOT EXISTS tournament_records (
  ingestion_run_id  uuid PRIMARY KEY REFERENCES ingestion_runs(ingestion_run_id) ON DELETE CASCADE,
  tournament_id     text NOT NULL,
  end_date          date NOT NULL,
  record            jsonb NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS tournament_records_tid ON tournament_records (tournament_id);
CREATE INDEX IF NOT EXISTS tournament_records_end_date ON tournament_records (end_date);
