-- A04: validates what 20270413224000 added NOT VALID. Row writes go on meanwhile.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413224100_scheduled_replies_repeat_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE scheduled_replies
  VALIDATE CONSTRAINT scheduled_replies_status_paused_check,
  VALIDATE CONSTRAINT scheduled_replies_ahead_check,
  VALIDATE CONSTRAINT scheduled_replies_repeat_check;
COMMIT;
