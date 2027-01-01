-- Backlog 179: validates the check 20270427100000 added NOT VALID (a lighter lock, so reads and writes go on).
-- If this fails: prisma migrate resolve --rolled-back 20270427100400_tickets_source_key_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE tickets VALIDATE CONSTRAINT tickets_source_key_check;
COMMIT;
