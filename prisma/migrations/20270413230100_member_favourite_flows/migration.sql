-- A06 (123): the flows this member starred, oldest star first, at most 100 (src/lib/flows/settings.ts). Ids of flows that are gone
-- are ignored when reading and dropped at the next change. Additive: a constant default, no table rewrite. The table's policies
-- (a member writes only their own row) and grants cover it. The check is validated in 20270413230200.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413230100_member_favourite_flows, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE member_preferences ADD COLUMN favourite_flows uuid[] NOT NULL DEFAULT '{}';
ALTER TABLE member_preferences ADD CONSTRAINT member_preferences_favourite_flows_check
  CHECK (cardinality(favourite_flows) <= 100) NOT VALID;
COMMIT;
