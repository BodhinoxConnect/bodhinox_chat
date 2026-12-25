-- v1.4-i: validates the key added NOT VALID in 20270221500010 (the table is new and empty).
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE contact_purchase_stats VALIDATE CONSTRAINT contact_purchase_stats_contact_fkey;

COMMIT;
