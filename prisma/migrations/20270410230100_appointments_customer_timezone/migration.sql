-- Backlog 330 b: the time zone the customer booked in (IANA name), for their messages and their booking page. Additive.
--   NULL = the location's zone, as before. Written once by the booking itself (worker role), only for online services and
--   while BOOKING_VISITOR_TIMEZONE_ENABLED is on; emptied when the contact is erased. The app role gets no right to change it.
-- 20270410230300 validates the check.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270410230100_appointments_customer_timezone.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointments ADD COLUMN customer_timezone text;
ALTER TABLE appointments ADD CONSTRAINT appointments_customer_timezone_check
  CHECK (customer_timezone IS NULL OR char_length(customer_timezone) BETWEEN 1 AND 64) NOT VALID;
COMMIT;
