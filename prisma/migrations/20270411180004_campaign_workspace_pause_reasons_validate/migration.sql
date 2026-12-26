-- S10b, S11: validates the check 20270411180003 added NOT VALID (a lighter lock, so reads and writes go on).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411180004_campaign_workspace_pause_reasons_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_pause_reason_check;
COMMIT;
