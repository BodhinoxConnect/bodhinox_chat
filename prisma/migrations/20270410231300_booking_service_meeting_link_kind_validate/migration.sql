-- Validates what was added NOT VALID in 20270410231000 (reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointment_services VALIDATE CONSTRAINT appointment_services_meeting_link_kind_check;
COMMIT;
