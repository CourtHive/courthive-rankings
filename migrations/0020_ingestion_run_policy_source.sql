-- 0020_ingestion_run_policy_source.sql
--
-- Which policy scored an ingestion run, and the award window it declared.
--
-- A run recorded `policy_name` and `policy_version` only. That was enough while the policy was found by name in a
-- process-global registry hydrated from AMS's public catalog. It is not enough now that a tournament is scored by
-- its PROVIDER'S OWN policy (the design notes, slice 3; 2026-11-27): two providers may
-- each own a policy of one name, and a name says nothing about whose it is.
--
--   policy_id            the AMS policy row that scored the run (`ams.policy.policy_id`); NULL for the engine default
--   policy_owner_id      the AMS provider that owns that policy (the provider's uuid, not the abbreviation in
--                        `provider_id`); NULL for the engine default
--   rolling_period_days  the award window the scoring policy declared, resolved at ingest. The public bundle bounds
--                        its scan of `point_awards` by it, and used to look it up in the registry by bare name on an
--                        anonymous read path. NULL means "the default window", which is what every existing row
--                        resolved to: all were scored by the engine default, which declares none.
--
-- Measured on production 2026-12-11: 18 active runs, all "Basic Ranking Points" 1.0. Nothing to backfill.
-- Idempotent.

ALTER TABLE ingestion_runs
  ADD COLUMN IF NOT EXISTS policy_id           text,
  ADD COLUMN IF NOT EXISTS policy_owner_id     text,
  ADD COLUMN IF NOT EXISTS rolling_period_days integer;

COMMENT ON COLUMN ingestion_runs.policy_id IS
  'The AMS policy row that scored this run; NULL when the engine default scored it.';
