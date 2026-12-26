-- Validate what 20270317100100 added NOT VALID (no row uses the new sources yet; the superset check accepts every old row).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointments VALIDATE CONSTRAINT appointments_source_check;
ALTER TABLE external_booking_refs VALIDATE CONSTRAINT external_booking_refs_appointment_fk;
COMMIT;
