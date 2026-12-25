-- v2.2-e: validates the keys of 20270316100300 (row writes go on meanwhile).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE ticket_field_values VALIDATE CONSTRAINT ticket_field_values_ticket_fkey;
ALTER TABLE ticket_customer_notices VALIDATE CONSTRAINT ticket_customer_notices_ticket_fkey;
COMMIT;
