-- v2.0-h: validates the CHECK added NOT VALID in 20270211800000_call_bridges (every existing row has NULL).
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE whatsapp_calls VALIDATE CONSTRAINT whatsapp_calls_ring_user_ids_check;
COMMIT;
