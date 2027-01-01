-- Backlog 55: validates the key added NOT VALID in 20270427130100. The table is new, so there is next to nothing to check,
-- and row writes go on meanwhile.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270427130200_meta_lead_sheet_rows_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE meta_lead_sheet_rows VALIDATE CONSTRAINT meta_lead_sheet_rows_lead_fkey;
COMMIT;
