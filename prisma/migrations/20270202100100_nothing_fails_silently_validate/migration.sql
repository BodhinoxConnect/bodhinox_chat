SET LOCAL lock_timeout = '5s';

-- Validate the superset checks 20270202100000_nothing_fails_silently added NOT VALID (every existing row
-- satisfies them: 'flow_failed' is only added). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and
-- does not block reads or writes.
ALTER TABLE notifications VALIDATE CONSTRAINT notifications_type_check;
ALTER TABLE notification_preferences VALIDATE CONSTRAINT notification_preferences_event_check;
ALTER TABLE notification_email_queue VALIDATE CONSTRAINT notification_email_queue_event_check;
ALTER TABLE notification_push_queue VALIDATE CONSTRAINT notification_push_queue_event_check;
