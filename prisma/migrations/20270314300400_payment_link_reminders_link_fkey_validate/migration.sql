-- ie-f: validates the key added NOT VALID in 20270314300300. The table is new, so there is next to nothing to check, and row writes go on
-- meanwhile.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270314300400_payment_link_reminders_link_fkey_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE payment_link_reminders VALIDATE CONSTRAINT payment_link_reminders_link_fkey;
COMMIT;
