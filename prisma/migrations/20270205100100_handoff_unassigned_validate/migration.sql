SET LOCAL lock_timeout = '5s';

-- Validate the checks 20270205100000_handoff_unassigned added NOT VALID (every existing row satisfies
-- them: 'handoff_unassigned' is only added, and the new column defaults to 15). VALIDATE takes a SHARE
-- UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE notifications VALIDATE CONSTRAINT notifications_type_check;
ALTER TABLE notification_preferences VALIDATE CONSTRAINT notification_preferences_event_check;
ALTER TABLE notification_email_queue VALIDATE CONSTRAINT notification_email_queue_event_check;
ALTER TABLE notification_push_queue VALIDATE CONSTRAINT notification_push_queue_event_check;
ALTER TABLE workspace_inbox_settings VALIDATE CONSTRAINT workspace_inbox_settings_handoff_reminder_check;
