BEGIN;
SET LOCAL lock_timeout = '5s';

-- Validate the check 20270213200000_external_orders added NOT VALID (the columns are new, so every existing row
-- has them NULL). VALIDATE takes a SHARE UPDATE EXCLUSIVE lock and does not block reads or writes.
ALTER TABLE orders VALIDATE CONSTRAINT orders_external_fields_check;
COMMIT;
