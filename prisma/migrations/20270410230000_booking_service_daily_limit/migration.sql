-- Backlog 330 a: the most bookings a service takes per day of a location. Additive.
--   NULL = no limit, as before. Read only while BOOKING_DAILY_LIMIT_ENABLED is on.
-- Admins write it (column grant, existing policy). 20270410230200 validates the check.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270410230000_booking_service_daily_limit.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointment_services ADD COLUMN daily_limit smallint;
ALTER TABLE appointment_services ADD CONSTRAINT appointment_services_daily_limit_check
  CHECK (daily_limit IS NULL OR daily_limit BETWEEN 1 AND 500) NOT VALID;
GRANT UPDATE (daily_limit) ON appointment_services TO bodhinox_app;
COMMIT;
