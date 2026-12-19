-- 0019_point_awards_tournament_series.sql
--
-- The tournament across its editions, on each point award. CODES Tournament gained `tournamentSeriesId`
-- (factory, 2026-10-25): the same value every year a tournament is held, where `tournament_id` is one
-- edition. factory's getTournamentPointAwards stamps it on the awards, and a counting bucket's
-- `bestPerSeries` reads it to count only the best result from each series (ITF Juniors Reg. 10: the best
-- result from up to two editions of the same J100-or-higher tournament). Aggregation runs on stored awards,
-- so the value has to be stored with them.
--
-- NULL for every existing row and for a tournament without a series: such an award is unaffected by
-- `bestPerSeries`. No backfill: the records ingested so far carry no series.
--
-- Reverse:
--   ALTER TABLE point_awards DROP COLUMN tournament_series_id;
--   DELETE FROM schema_migrations WHERE filename = '0019_point_awards_tournament_series.sql';

ALTER TABLE point_awards
  ADD COLUMN IF NOT EXISTS tournament_series_id text;
