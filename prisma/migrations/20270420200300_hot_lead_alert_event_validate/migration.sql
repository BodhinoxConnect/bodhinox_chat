-- v3.4-a: validates the four checks of 20270420200200 to 200230 (every stored row passes: events were only added). VALIDATE CONSTRAINT holds SHARE
-- UPDATE EXCLUSIVE, so reads and writes go on.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270420200300_hot_lead_alert_event_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notification_preferences VALIDATE CONSTRAINT notification_preferences_event_check;
ALTER TABLE notifications VALIDATE CONSTRAINT notifications_type_check;
ALTER TABLE notification_email_queue VALIDATE CONSTRAINT notification_email_queue_event_check;
ALTER TABLE notification_push_queue VALIDATE CONSTRAINT notification_push_queue_event_check;
COMMIT;
