-- ie-a: validates the key added NOT VALID in 20270313400300. The table is new, so there is next to nothing to check, and
-- row writes go on meanwhile.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270313400400_send_guard_ledger_contact_fkey_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE send_guard_ledger VALIDATE CONSTRAINT send_guard_ledger_contact_fkey;
COMMIT;
