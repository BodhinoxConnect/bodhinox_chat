-- v1.4-l: validates the keys added NOT VALID in 20270222500010 and 20270222500020 (the table is new and every
-- variant_id is NULL).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcast_variants VALIDATE CONSTRAINT broadcast_variants_broadcast_fkey;
ALTER TABLE broadcast_recipients VALIDATE CONSTRAINT broadcast_recipients_variant_fkey;

COMMIT;
