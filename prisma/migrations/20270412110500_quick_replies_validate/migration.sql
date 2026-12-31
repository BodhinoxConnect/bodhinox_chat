-- A02: validates the check and the key added NOT VALID in 20270412110000 and 20270412110100. Row writes go on meanwhile.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270412110500_quick_replies_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE quick_replies
  VALIDATE CONSTRAINT quick_replies_files_check,
  VALIDATE CONSTRAINT quick_replies_owner_fkey;
COMMIT;
