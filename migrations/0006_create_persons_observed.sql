-- 0006_create_persons_observed.sql
--
-- Per-personId summary of identity context observed in ingested
-- tournament records. Populated by IngestService on each ingest
-- (UPSERT on conflict); read by AggregateService.participantContext
-- to compute ages for derivedRankings filters.
--
-- This table makes courthive-rankings self-sufficient — no runtime
-- dependency on a separate person service. Tournament records carry
-- person.birthDate / sex / names in the TODS schema; we capture them
-- here on first/most-recent observation so the aggregator has the
-- data it needs without re-parsing tournament_records JSON.

CREATE TABLE IF NOT EXISTS persons_observed (
  person_id            uuid PRIMARY KEY,
  birth_date           date,
  sex                  text,
  standard_family_name text,
  standard_given_name  text,
  nationality_code     text,
  last_observed_at     timestamptz NOT NULL DEFAULT now(),
  last_source_tournament_id text
);

CREATE INDEX IF NOT EXISTS persons_observed_birth_date_idx ON persons_observed (birth_date);
