-- 0004_create_ranking_snapshots.sql
--
-- Materialized snapshot header for `(policy, version, asOfDate, category,
-- gender)`. The body lives in ranking_entries (1:N). Snapshots are
-- recomputed from point_awards on cron — never partially updated. The
-- UNIQUE constraint enforces idempotency of the weekly aggregator.

CREATE TABLE IF NOT EXISTS ranking_snapshots (
  snapshot_id         uuid PRIMARY KEY,
  policy_name         text NOT NULL,
  policy_version      text NOT NULL,
  as_of_date          date NOT NULL,
  age_category_code   text,
  gender              text,
  generated_at        timestamptz NOT NULL DEFAULT now(),
  entry_count         int NOT NULL,
  rolling_period_days int NOT NULL,
  UNIQUE (policy_name, policy_version, as_of_date, age_category_code, gender)
);

CREATE INDEX IF NOT EXISTS ranking_snapshots_as_of_date
  ON ranking_snapshots (as_of_date DESC);
