-- Backlog 56: validates the checks of 20270429110000 (every stored row passes: a kind and a status were only added, and no
-- row has a pixel). VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270429110100_meta_ad_sales_goal_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE meta_ad_drafts VALIDATE CONSTRAINT meta_ad_drafts_kind_check;
ALTER TABLE meta_ad_drafts VALIDATE CONSTRAINT meta_ad_drafts_status_check;
ALTER TABLE meta_ad_drafts VALIDATE CONSTRAINT meta_ad_drafts_sales_check;
COMMIT;
