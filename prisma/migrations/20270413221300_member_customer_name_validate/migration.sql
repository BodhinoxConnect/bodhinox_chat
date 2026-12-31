-- A03 (235): validates the check of 20270413221100 (every stored row passes: the column is new). Reads and writes go on.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413221300_member_customer_name_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE member_preferences VALIDATE CONSTRAINT member_preferences_customer_name_check;
COMMIT;
