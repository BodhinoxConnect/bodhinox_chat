-- v3.1-c: validates the key added in 20270322200200 (the table is new and empty).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_labels VALIDATE CONSTRAINT broadcast_labels_account_id_broadcast_id_fkey;

COMMIT;
