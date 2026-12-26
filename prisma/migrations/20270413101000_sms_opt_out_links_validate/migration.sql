-- v2.3-b: validates the key that 20270413100900 added NOT VALID, on a table that is still empty. Reads and writes continue.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270413101000_sms_opt_out_links_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE sms_opt_out_links VALIDATE CONSTRAINT sms_opt_out_links_contact_fkey;

COMMIT;
