-- Validates what was added NOT VALID in 20270410231200 (reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointment_calendar_events VALIDATE CONSTRAINT appointment_calendar_events_meet_state_check;
ALTER TABLE appointment_calendar_events VALIDATE CONSTRAINT appointment_calendar_events_meet_attempt_check;
ALTER TABLE appointment_calendar_events VALIDATE CONSTRAINT appointment_calendar_events_meet_error_code_check;
COMMIT;
