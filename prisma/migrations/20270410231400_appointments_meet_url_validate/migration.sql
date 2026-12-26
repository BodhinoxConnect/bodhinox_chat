-- Validates what was added NOT VALID in 20270410231100 (reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointments VALIDATE CONSTRAINT appointments_meet_url_check;
COMMIT;
