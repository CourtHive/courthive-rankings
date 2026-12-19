-- 0018_match_results.sql
--
-- Who beat whom: the input the `headToHead` tiebreak criterion needs. R5 of
-- the design notes (gap G7).
--
-- `point_awards` records what a player EARNED in a draw, not whom they played,
-- so a two-way tie on a list could never be broken by the result between the
-- two (RANKING_LISTS_PIPELINE.md open question 9). This table holds one row per
-- decided singles match, written in the ingest transaction beside the awards.
--
-- ---------------------------------------------------------------------------
-- Owned by a run, like the awards
-- ---------------------------------------------------------------------------
-- A row belongs to the ingestion run that read it, and a re-ingest supersedes
-- the run rather than deleting it -- so a reader joins `ingestion_runs` on
-- `superseded_by IS NULL`, exactly as the award pool does, and a corrected
-- result replaces the old one without either being edited in place. CASCADE
-- from the run, as point_awards (0003) has it.
--
-- ---------------------------------------------------------------------------
-- What is recorded
-- ---------------------------------------------------------------------------
-- Singles only, and only matches DECIDED ON COURT (completed or retired). A
-- walkover or a default says nothing about which of two players is better, and
-- a doubles result is between pairs. The person ids are canonical (after
-- courthive-persons resolution), the same ids the lists rank, and the merge
-- subscriber rewrites them like the other person-keyed tables -- a table it
-- missed would re-open the silent split #99 closed.
--
-- Reverse:
--   DROP TABLE match_results;
--   DELETE FROM schema_migrations WHERE filename = '0018_match_results.sql';

CREATE TABLE IF NOT EXISTS match_results (
  ingestion_run_id   uuid NOT NULL REFERENCES ingestion_runs (ingestion_run_id) ON DELETE CASCADE,
  match_up_id        text NOT NULL,
  tournament_id      text NOT NULL,
  event_type         text NOT NULL,
  age_category_code  text,
  gender             text,
  winner_person_id   text NOT NULL,
  loser_person_id    text NOT NULL,
  end_date           date NOT NULL,

  PRIMARY KEY (ingestion_run_id, match_up_id),

  -- A merge that folds both players into one person leaves a match against
  -- oneself, which no comparison can use; the merge repair deletes such rows,
  -- and this refuses any writer that would create one.
  CONSTRAINT match_results_two_people CHECK (winner_person_id <> loser_person_id)
);

-- Head-to-head reads every match in a window, then keys on the pair. The
-- window is the range; the run join filters on the primary key.
CREATE INDEX IF NOT EXISTS match_results_end_date ON match_results (end_date);

-- The merge repair rewrites by person id, on either side.
CREATE INDEX IF NOT EXISTS match_results_winner ON match_results (winner_person_id);
CREATE INDEX IF NOT EXISTS match_results_loser ON match_results (loser_person_id);
