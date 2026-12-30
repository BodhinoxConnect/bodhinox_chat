-- Validates the check added NOT VALID in 20270410230100 (reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE appointments VALIDATE CONSTRAINT appointments_customer_timezone_check;
COMMIT;
