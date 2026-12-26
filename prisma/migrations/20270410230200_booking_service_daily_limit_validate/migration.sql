-- Validates the check added NOT VALID in 20270410230000 (every row is NULL; reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointment_services VALIDATE CONSTRAINT appointment_services_daily_limit_check;
COMMIT;
