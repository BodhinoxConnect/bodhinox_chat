-- A04: the checks of 20261117190100 that a paused reply and a repeat would break. Their wider twins stand and are validated
-- (20270413224000, 20270413224100): scheduled_replies_check was the 30 days, scheduled_replies_check1 Instagram's 7.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413224200_scheduled_replies_old_checks, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE scheduled_replies DROP CONSTRAINT scheduled_replies_status_check; -- additive-exception: scheduled_replies_status_paused_check is its validated superset
ALTER TABLE scheduled_replies DROP CONSTRAINT scheduled_replies_check; -- additive-exception: scheduled_replies_ahead_check holds the same for every message that does not repeat
ALTER TABLE scheduled_replies DROP CONSTRAINT scheduled_replies_check1; -- additive-exception: scheduled_replies_ahead_check holds the same for every message that does not repeat
COMMIT;
