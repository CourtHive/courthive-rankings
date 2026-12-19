-- 0008_person_id_to_text.sql
--
-- Loosen person_id from UUID to TEXT on the three person-keyed tables.
--
-- The original schema assumed every personId would be a UUID minted by
-- courthive-persons — a flow that hasn't shipped uniformly across all
-- federations. ACME (Acme Open) tournaments produced by external
-- registration systems use numeric member IDs (4-7 digit
-- strings); other federations use yet other formats. Forcing UUID at the
-- rankings boundary made the service unable to accept production data
-- from any source that hasn't routed through persons resolution first.
--
-- TEXT is the smallest change that accepts arbitrary string identifiers
-- without changing application semantics: existing UUID values continue
-- to compare and join unchanged (PostgreSQL accepts UUID-format text in
-- TEXT columns), new sources just contribute their native ID format.
-- Person identity collisions across federations stay a downstream
-- concern (the merge-subscriber's job, when person_resolution='pending').
--
-- Idempotent: ALTER COLUMN TYPE on an already-TEXT column is a no-op in
-- Postgres. The schema_migrations gate in scripts/migrate.cjs also
-- guarantees this only runs once anyway.

ALTER TABLE point_awards     ALTER COLUMN person_id TYPE text USING person_id::text;
ALTER TABLE persons_observed ALTER COLUMN person_id TYPE text USING person_id::text;
ALTER TABLE ranking_entries  ALTER COLUMN person_id TYPE text USING person_id::text;
