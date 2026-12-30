-- v3.4-d: validates the check of 20270421300200 (every stored row passes: one kind was only added). VALIDATE CONSTRAINT holds SHARE UPDATE
-- EXCLUSIVE, so reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270421300300_contact_activity_deal_stage_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE contact_activity VALIDATE CONSTRAINT contact_activity_kind_check;
COMMIT;
