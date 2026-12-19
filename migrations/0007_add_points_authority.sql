-- 0007_add_points_authority.sql
--
-- Adds the issuing authority of each point award (ATP, WTA, ITF,
-- ITF_JUNIOR, TENNIS_EUROPE, …) as a denormalized column copied from
-- the source RankingPolicy at award time. Federated rank lists — most
-- notably Tennis Europe consuming ATP + ITF alongside its own events —
-- need to scope and weight awards by source authority without joining
-- back to policy metadata. Storing the authority on the award row keeps
-- the aggregator's hot path a single-table read.
--
-- Default 'UNSPECIFIED' covers legacy rows ingested before the field
-- existed. Backfill below upgrades them from policy_name patterns.

ALTER TABLE point_awards
  ADD COLUMN IF NOT EXISTS points_authority text NOT NULL DEFAULT 'UNSPECIFIED';

-- Backfill historical rows from their policy_name. Patterns mirror the
-- canonical CourtHive ranking policy fixtures (PIF ATP, PIF WTA, ITF
-- World Tennis Tour, ITF World Tennis Tour Juniors).
UPDATE point_awards
   SET points_authority = 'ATP'
 WHERE points_authority = 'UNSPECIFIED'
   AND policy_name ILIKE '%ATP%';

UPDATE point_awards
   SET points_authority = 'WTA'
 WHERE points_authority = 'UNSPECIFIED'
   AND policy_name ILIKE '%WTA%';

UPDATE point_awards
   SET points_authority = 'ITF_JUNIOR'
 WHERE points_authority = 'UNSPECIFIED'
   AND policy_name ILIKE '%ITF%Junior%';

UPDATE point_awards
   SET points_authority = 'ITF'
 WHERE points_authority = 'UNSPECIFIED'
   AND policy_name ILIKE '%ITF%';

-- Federated snapshot hot path: scope to authorities + date window.
CREATE INDEX IF NOT EXISTS point_awards_authority
  ON point_awards (points_authority, end_date DESC);
