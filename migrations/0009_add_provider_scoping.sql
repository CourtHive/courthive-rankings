-- 0009_add_provider_scoping.sql
--
-- Add provider identity to `ingestion_runs` so the rankings service can
-- serve per-provider rank lists instead of the single scope-by-everything
-- bundle it started with.
--
-- Background: every inbound tournament record carries its owning provider
-- as the organisation abbreviation at
-- `unifiedTournamentId.organisation.organisationId` (e.g. 'ACME',
-- 'BETA') — the same value used to route the ranking-points policy in
-- policies.service.ts. Until now that abbreviation was resolved for policy
-- selection and then discarded; nothing persisted which provider owned a
-- given ingestion run, so the bundle endpoint hard-coded ACME.
--
-- Why only ingestion_runs (not point_awards / ranking_snapshots):
-- provider ownership is a property of the ingestion run, and every
-- provider-scoped read already joins point_awards -> ingestion_runs (see
-- PointAwardRepository.findByPolicyAndWindow and BundleService's
-- accumulator query). Filtering by `ir.provider_id` through that existing
-- join keeps provider a single source of truth and avoids denormalising
-- the abbreviation onto millions of future award rows. ranking_snapshots
-- are materialised per (policy, category, gender) and are not yet consumed
-- by any provider-scoped surface; they are intentionally left unchanged.
--
-- provider_name is stored alongside so the bundle can echo a human label
-- ('Acme Open') without a second lookup or a hard-coded map.
--
-- Backfill: all existing rows predate multi-provider ingest and belong to
-- ACME, so they are stamped accordingly. The columns are left NULLABLE:
-- historical rows are covered by the backfill, and a future record that
-- somehow arrives without an organisation abbreviation should ingest as
-- provider-less rather than fail a NOT NULL constraint (it simply won't
-- surface under any provider scope). Ingest stamps the value going forward.
--
-- Idempotent: ADD COLUMN IF NOT EXISTS + CREATE INDEX IF NOT EXISTS, and
-- the schema_migrations gate in scripts/migrate.cjs guarantees single-run.

ALTER TABLE ingestion_runs ADD COLUMN IF NOT EXISTS provider_id   text;
ALTER TABLE ingestion_runs ADD COLUMN IF NOT EXISTS provider_name text;

-- Stamp the pre-existing single-provider corpus.
UPDATE ingestion_runs
   SET provider_id   = COALESCE(provider_id, 'ACME'),
       provider_name = COALESCE(provider_name, 'Acme Open')
 WHERE provider_id IS NULL;

-- Provider-scoped reads join point_awards -> ingestion_runs and filter on
-- provider_id (+ the superseded_by IS NULL active-run predicate).
CREATE INDEX IF NOT EXISTS ingestion_runs_provider_active
  ON ingestion_runs (provider_id)
  WHERE superseded_by IS NULL;
