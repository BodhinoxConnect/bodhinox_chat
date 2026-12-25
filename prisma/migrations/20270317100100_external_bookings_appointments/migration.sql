-- v2.2-h: appointments may come from Calendly or Zoho Bookings (a superset of the old list), and each booking-app id
-- points at its appointment. Both are NOT VALID here and validated in 20270317100200, so the locks are short.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270317100100_external_bookings_appointments.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE appointments DROP CONSTRAINT appointments_source_check; -- additive-exception: replaced below, in the same transaction, by a superset of the old list.
ALTER TABLE appointments ADD CONSTRAINT appointments_source_check
  CHECK (source IN ('staff','public','flow','calendly','zoho_bookings')) NOT VALID;

ALTER TABLE external_booking_refs ADD CONSTRAINT external_booking_refs_appointment_fk
  FOREIGN KEY (account_id, appointment_id) REFERENCES appointments(account_id, id) ON DELETE CASCADE NOT VALID;

COMMIT;
