-- Validates the check added NOT VALID in 20270401120200 (SHARE UPDATE EXCLUSIVE: reads and writes go on). Additive.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE flows VALIDATE CONSTRAINT flows_trigger_type_check;
COMMIT;
