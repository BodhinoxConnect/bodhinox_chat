-- Backlog 341: the limits of one-time codes made by a flow or a campaign also hold in the database: 1 to 50 percent (basis
--   points) and an end at most 168 hours after the code was made, with a day to spare for clocks that differ.
--   Coupons made by an admin and the codes of cart reminders and win-back messages are not limited by it.
-- Additive: a check that is not yet validated (no scan); 20270401170100 validates it. Alone in its file: one busy table per
--   transaction. If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270401170000_coupons_one_time_limits.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE coupons ADD CONSTRAINT coupons_one_time_limits_check
  CHECK (auto_source IS NULL OR auto_source NOT IN ('flow', 'campaign')
    OR (kind = 'percent' AND value BETWEEN 100 AND 5000 AND ends_at IS NOT NULL AND ends_at - created_at <= interval '192 hours')) NOT VALID;

COMMIT;
