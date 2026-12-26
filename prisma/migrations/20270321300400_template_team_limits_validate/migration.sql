-- v3.1-d: validates the two keys added NOT VALID in 20270321300200 and 20270321300300. The table is new, so there is next to nothing
-- to check, and row writes go on meanwhile.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270321300400_template_team_limits_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE template_team_limits
  VALIDATE CONSTRAINT template_team_limits_template_fkey,
  VALIDATE CONSTRAINT template_team_limits_team_fkey;
COMMIT;
