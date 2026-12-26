-- Backlog 330 c: the Google Meet link we made for this booking, also copied to meeting_url. Additive.
--   It tells our link from any other one: only a meeting_url equal to meet_url is ever replaced or removed by itself. It is
--   here and not on the calendar event row, because that row is deleted when a member connects their calendar again.
--   Written by the worker role only; the app role gets no right to change it.
-- 20270410231400 validates the check.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270410231100_appointments_meet_url.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointments ADD COLUMN meet_url text;
ALTER TABLE appointments ADD CONSTRAINT appointments_meet_url_check
  CHECK (meet_url IS NULL OR (meet_url LIKE 'https://meet.google.com/%' AND char_length(meet_url) <= 2048)) NOT VALID;
COMMIT;
