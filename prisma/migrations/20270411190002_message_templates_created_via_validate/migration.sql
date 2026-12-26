-- S9: validates the check added NOT VALID in 20270411190001 (reads the table, writes do not wait).
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270411190002_message_templates_created_via_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE message_templates VALIDATE CONSTRAINT message_templates_created_via_check;
COMMIT;
