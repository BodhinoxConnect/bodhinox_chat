-- ca2-b: a booking made by an AI phone agent has the source 'voice'. A file of its own, because appointments is a busy table:
-- a brief lock, no scan (NOT VALID); 20270411211600 validates it without blocking writes.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270411211500_voice_booking_source.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointments DROP CONSTRAINT appointments_source_check; -- additive-exception: replaced below, in the same transaction, by a superset of the old list.
ALTER TABLE appointments ADD CONSTRAINT appointments_source_check
  CHECK (source IN ('staff','public','flow','calendly','zoho_bookings','voice')) NOT VALID;
COMMIT;
