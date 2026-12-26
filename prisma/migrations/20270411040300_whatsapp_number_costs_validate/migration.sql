-- Backlog 321: validates the key 20270411040100 added NOT VALID (a lighter lock, so reads and writes go on).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_number_costs VALIDATE CONSTRAINT whatsapp_number_costs_number_fkey;
COMMIT;
