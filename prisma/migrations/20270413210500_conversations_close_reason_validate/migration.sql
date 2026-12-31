-- A04: validates what 20270413210100 added NOT VALID. Row writes go on meanwhile.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413210500_conversations_close_reason_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE conversations
  VALIDATE CONSTRAINT conversations_close_reason_fkey;
COMMIT;
