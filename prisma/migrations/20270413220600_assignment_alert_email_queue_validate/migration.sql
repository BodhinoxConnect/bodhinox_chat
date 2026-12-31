-- A03 (236): validates the check of 20270413220200 (every stored row passes: one event was only added). Reads and writes go on.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413220600_assignment_alert_email_queue_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notification_email_queue VALIDATE CONSTRAINT notification_email_queue_event_check;
COMMIT;
