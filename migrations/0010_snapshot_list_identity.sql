-- 0010_snapshot_list_identity.sql
--
-- Give a ranking snapshot an identity that can express a real federation's
-- list universe, and make that identity work when parts of it are absent.
--
-- Number 0010 is RESERVED for this change in
-- the design notes (task T2). 0011-0013 are
-- reserved for T3/T4/T5 and are not taken here even though they are unused.
--
-- ---------------------------------------------------------------------------
-- The defect (B2, measured 2026-09-06)
-- ---------------------------------------------------------------------------
-- 0004 declared UNIQUE (policy_name, policy_version, as_of_date,
-- age_category_code, gender). `policy_name` resolves per ORGANISATION
-- (policies.service.ts resolvePolicy: the tournament's
-- unifiedTournamentId.organisation.organisationId) — one value per federation.
-- So every national federation list, at every level of the section/district hierarchy, in
-- either discipline, at any NTRP band, shares policy_name = 'FED', and the
-- entire universe collapses to 4 age groups x 2 genders = 8 keys per
-- as_of_date.
--
-- RankingSnapshotRepository.insert is ON CONFLICT ... DO UPDATE, so this is not
-- a refusal — the Southern B16s Singles list SILENTLY OVERWRITES the National
-- B16s Singles list. The header is updated in place and the body is left as a
-- union of both (fixed separately, see B3).
--
-- Three axes are missing from the key:
--
--   body_id     which governing body's list this is. Hierarchical and opaque
--               to this schema: 'FED', 'FED-SOUTH', 'FED-SOUTH-D1'.
--               Kept as text rather than a FK because rankings does not own
--               the body registry and must not gain a cross-service write
--               dependency to materialise a list.
--
--   discipline  SINGLES | DOUBLES. NULL means "not split on this axis" — the
--               list covers every discipline. That is what today's generator
--               produces, so NULL is the honest value for existing rows, not a
--               missing one.
--
--   level_code  the NTRP band or level split ('3.5', '4.0', ...). NULL for
--               juniors, who are split by age instead. Same "not split on this
--               axis" reading as discipline.
--
-- ---------------------------------------------------------------------------
-- The latent defect, same table
-- ---------------------------------------------------------------------------
-- age_category_code and gender are NULLABLE, and a UNIQUE constraint treats
-- NULLs as DISTINCT — two rows that are NULL in the same place do not conflict
-- with each other. A category-less snapshot therefore inserted a duplicate row
-- on EVERY run and the ON CONFLICT clause never fired. Adding two more
-- nullable columns to the key widens that hole rather than closing it, so the
-- replacement index is NULLS NOT DISTINCT (PG15+).
--
-- Corrected 2026-09-06: an earlier revision of this comment said "prod and CI
-- are 17/18". Production is PostgreSQL **15.19**, measured on the shared
-- production cluster, and this repo's CI service is `postgres:15-alpine`
-- (both recorded in RANKING_LISTS_SCALE_AND_IDENTITY.md under T1). 17/18 is
-- what a developer's Homebrew cluster reports, which is the likely origin of
-- the claim. NULLS NOT DISTINCT is available on all three so nothing here
-- changes -- but the next version-gated migration may be less forgiving, and
-- CFS pins 18 while AMS pins 16, so "what the local box says" is never the
-- answer to what prod runs.
--
-- ---------------------------------------------------------------------------
-- Backfill and data loss
-- ---------------------------------------------------------------------------
-- body_id is backfilled from policy_name and then made NOT NULL. That is not a
-- placeholder: policy_name IS the organisation abbreviation for every
-- provider-scoped policy, so 'ACME'/'BETA' rows describe the body that
-- produced them, and 'BASIC' rows describe a list generated under the default
-- policy with no body scoping. Every historical row has a truthful answer.
--
-- discipline and level_code are left NULL: no pre-existing snapshot was split
-- on either axis, and NULL is the value that says so.
--
-- The dedupe step below DELETES rows, which cascades to ranking_entries. It
-- can only match rows that are duplicates under the OLD key with NULLs
-- collapsed — i.e. exactly the rows the latent defect produced, which are
-- repeated materialisations of the same list from the same awards. The newest
-- generated_at survives. Without it the unique index cannot be built at all.
-- Row counts are reported by the RAISE NOTICE so a deploy log records what was
-- removed rather than losing it silently.

-- --- 1. identity columns -----------------------------------------------------

ALTER TABLE ranking_snapshots ADD COLUMN IF NOT EXISTS body_id    text;
ALTER TABLE ranking_snapshots ADD COLUMN IF NOT EXISTS discipline text;
ALTER TABLE ranking_snapshots ADD COLUMN IF NOT EXISTS level_code text;

UPDATE ranking_snapshots SET body_id = policy_name WHERE body_id IS NULL;

ALTER TABLE ranking_snapshots ALTER COLUMN body_id SET NOT NULL;

-- A list is one discipline or it is not split by discipline; nothing else is a
-- discipline. Enforced in the database because the generator is not the only
-- possible writer (admin backfills, a future published-list ingest).
ALTER TABLE ranking_snapshots DROP CONSTRAINT IF EXISTS ranking_snapshots_discipline_check;
ALTER TABLE ranking_snapshots
  ADD CONSTRAINT ranking_snapshots_discipline_check
  CHECK (discipline IS NULL OR discipline IN ('SINGLES', 'DOUBLES'));

-- --- 2. collapse the duplicates the old NULL-distinct key allowed ------------

DO $$
DECLARE
  removed bigint;
BEGIN
  WITH ranked AS (
    SELECT snapshot_id,
           row_number() OVER (
             PARTITION BY policy_name, policy_version, body_id, discipline,
                          level_code, age_category_code, gender, as_of_date
             ORDER BY generated_at DESC, snapshot_id DESC
           ) AS n
      FROM ranking_snapshots
  )
  DELETE FROM ranking_snapshots rs
   USING ranked
   WHERE rs.snapshot_id = ranked.snapshot_id
     AND ranked.n > 1;

  GET DIAGNOSTICS removed = ROW_COUNT;
  IF removed > 0 THEN
    RAISE NOTICE '0010: removed % superseded duplicate snapshot header(s) (entries cascaded)', removed;
  END IF;
END $$;

-- --- 3. replace the identity key --------------------------------------------

-- Dropped by column list, not by name: the 0004 constraint is unnamed in the
-- DDL, so its name is Postgres's truncated auto-generated one
-- (ranking_snapshots_policy_name_policy_version_as_of_date_age_key at 63
-- characters). Matching on the column list survives a database where the
-- truncation landed differently or the constraint was ever renamed by hand.
DO $$
DECLARE
  target text;
BEGIN
  SELECT conname INTO target
    FROM pg_constraint
   WHERE conrelid = 'ranking_snapshots'::regclass
     AND contype = 'u'
     AND conkey::int[] = ARRAY(
           SELECT attnum::int FROM pg_attribute
            WHERE attrelid = 'ranking_snapshots'::regclass
              AND attname IN ('policy_name', 'policy_version', 'as_of_date',
                              'age_category_code', 'gender')
            ORDER BY attnum
         );
  IF target IS NOT NULL THEN
    EXECUTE format('ALTER TABLE ranking_snapshots DROP CONSTRAINT %I', target);
    RAISE NOTICE '0010: dropped superseded unique constraint %', target;
  END IF;
END $$;

-- A unique INDEX rather than a table constraint: NULLS NOT DISTINCT is
-- available on both, but the index form is what ON CONFLICT (<column list>)
-- infers against, and the repository's upsert names the columns rather than a
-- constraint. as_of_date moves to the end so the leading columns
-- (policy, version, body) also serve "every list this body publishes".
CREATE UNIQUE INDEX IF NOT EXISTS ranking_snapshots_identity
  ON ranking_snapshots (
    policy_name, policy_version, body_id, discipline, level_code,
    age_category_code, gender, as_of_date
  )
  NULLS NOT DISTINCT;

-- "Every list this body published on this date", the section-list browse.
CREATE INDEX IF NOT EXISTS ranking_snapshots_body_as_of
  ON ranking_snapshots (body_id, as_of_date DESC);
