-- Backlog 186: the team is told when a buyer rates an order with this many stars or fewer. NULL = off.
-- Read and written only while FORM_ALERTS_ENABLED is "true". Admins write it (column grant, existing policy). Additive.
-- Rollback: unset the switch; the column can stay. If this fails, nothing is applied:
-- prisma migrate resolve --rolled-back 20270427120200_low_review_alert, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE commerce_settings
  ADD COLUMN low_review_alert_max smallint,
  ADD CONSTRAINT commerce_settings_low_review_alert_check CHECK (low_review_alert_max BETWEEN 1 AND 5) NOT VALID; -- validated in 20270427120300
GRANT UPDATE (low_review_alert_max) ON commerce_settings TO bodhinox_app;
COMMIT;
