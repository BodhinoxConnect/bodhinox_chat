-- A06: validates what 20270413230100 added NOT VALID. Row writes go on meanwhile.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413230200_member_favourite_flows_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE member_preferences VALIDATE CONSTRAINT member_preferences_favourite_flows_check;
COMMIT;
