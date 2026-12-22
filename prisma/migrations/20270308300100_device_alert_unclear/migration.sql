-- fix-c: the mail server may have taken the new-device email (line lost after hand-over): never sent again, kept for review.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE auth_known_devices ADD COLUMN alert_unclear_at timestamptz;
COMMIT;
