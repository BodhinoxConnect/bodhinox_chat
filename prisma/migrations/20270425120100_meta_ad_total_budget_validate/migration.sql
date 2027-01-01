-- Backlog 65: validates the checks of 20270425120000 (every stored row passes: one status was only added, and each has a
-- daily budget). VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270425120100_meta_ad_total_budget_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE meta_ad_drafts VALIDATE CONSTRAINT meta_ad_drafts_status_check;
ALTER TABLE meta_ad_drafts VALIDATE CONSTRAINT meta_ad_drafts_budget_check;
COMMIT;
