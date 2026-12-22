-- fix-c: forced = queued whatever the member's email choice (phone-app disconnect warning); send_unclear_at = the mail
-- server may have taken the email (line lost after hand-over): never sent again, kept for review.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE notification_email_queue
  ADD COLUMN forced boolean NOT NULL DEFAULT false,
  ADD COLUMN send_unclear_at timestamptz;
COMMIT;
