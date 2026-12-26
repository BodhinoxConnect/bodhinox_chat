-- Backlog 330 c: how far the Google Meet link of one calendar event is. Additive.
--   meet_state NULL = none asked for. meet_attempt is part of the request id sent to Google, so a repeat is the same request;
--   it goes up only when staff ask for a new try. Worker-written, as the rest of the row (existing policies and grants).
-- 20270410231500 validates the checks.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270410231200_calendar_events_meet.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointment_calendar_events
  ADD COLUMN meet_state text,
  ADD COLUMN meet_attempt integer NOT NULL DEFAULT 0,
  ADD COLUMN meet_error_code text;
ALTER TABLE appointment_calendar_events
  ADD CONSTRAINT appointment_calendar_events_meet_state_check
    CHECK (meet_state IS NULL OR meet_state IN ('pending','ready','failed')) NOT VALID,
  ADD CONSTRAINT appointment_calendar_events_meet_attempt_check CHECK (meet_attempt BETWEEN 0 AND 9999) NOT VALID,
  ADD CONSTRAINT appointment_calendar_events_meet_error_code_check
    CHECK (meet_error_code IS NULL OR meet_error_code ~ '^[a-z0-9_]{1,64}$') NOT VALID;
COMMIT;
