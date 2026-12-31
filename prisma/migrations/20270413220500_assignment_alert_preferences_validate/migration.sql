-- A03 (236): validates the check of 20270413220100 (every stored row passes: one event was only added). Reads and writes go on.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413220500_assignment_alert_preferences_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notification_preferences VALIDATE CONSTRAINT notification_preferences_event_check;
COMMIT;
