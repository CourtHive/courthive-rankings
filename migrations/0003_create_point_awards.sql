-- 0003_create_point_awards.sql
--
-- The durable awards. One row per (participant, scoring-relevant draw
-- result) — emitted by `scaleEngine.getTournamentPointAwards()` and
-- persisted transactionally with the source `tournament_records` row.
--
-- Awards are durable in the sense that they are the only input to the
-- sliding-window aggregator. tournament_records is only read on
-- re-processing (policy change, source correction). Once awards are
-- written, the pipeline can produce snapshots without ever touching
-- the source record again.
--
-- person_resolution = 'pending' covers awards minted against a
-- provisional personId or one returned as a fuzzy candidate. The
-- merge-subscriber background worker rewrites these to the canonical
-- survivor on `personMerged` events from courthive-persons.

CREATE TABLE IF NOT EXISTS point_awards (
  award_id              uuid PRIMARY KEY,
  ingestion_run_id      uuid NOT NULL REFERENCES ingestion_runs(ingestion_run_id) ON DELETE CASCADE,
  person_id             uuid NOT NULL,
  person_resolution     text NOT NULL DEFAULT 'resolved',

  tournament_id         text NOT NULL,
  event_id              text,
  draw_id               text NOT NULL,
  structure_id          text,
  event_type            text NOT NULL,
  draw_type             text,
  stage                 text,
  stage_sequence        int,

  -- Category at award time. Cross-category aggregation happens at list
  -- generation, not here, so the award stays anchored to its native
  -- category code/gender.
  age_category_code     text,
  gender                text,
  category_name         text,
  rating_type           text,

  points                numeric NOT NULL,
  position_points       numeric NOT NULL DEFAULT 0,
  per_win_points        numeric NOT NULL DEFAULT 0,
  quality_win_points    numeric NOT NULL DEFAULT 0,
  bonus_points          numeric NOT NULL DEFAULT 0,
  line_points           numeric NOT NULL DEFAULT 0,

  win_count             int NOT NULL DEFAULT 0,
  range_accessor        text NOT NULL,

  start_date            date,
  end_date              date NOT NULL,

  level                 int,
  profile_name          text,
  policy_name           text NOT NULL,
  policy_version        text NOT NULL,

  created_at            timestamptz NOT NULL DEFAULT now()
);

-- Aggregator hot path: read all awards in a window for a policy + category.
CREATE INDEX IF NOT EXISTS point_awards_lookup
  ON point_awards (policy_name, policy_version, age_category_code, gender, end_date DESC);

-- Per-person history view (TMX participant card).
CREATE INDEX IF NOT EXISTS point_awards_person
  ON point_awards (person_id, end_date DESC);

-- merge-subscriber sweep + manual-review tooling want the pending subset
-- without scanning the whole table.
CREATE INDEX IF NOT EXISTS point_awards_pending
  ON point_awards (person_resolution)
  WHERE person_resolution = 'pending';
