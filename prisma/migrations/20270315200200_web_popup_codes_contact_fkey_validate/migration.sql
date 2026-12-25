-- v2.2-f: validates the key added NOT VALID in 20270315200100. The table is new, so there is next to nothing to check, and row writes go
-- on meanwhile.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270315200200_web_popup_codes_contact_fkey_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE web_popup_codes VALIDATE CONSTRAINT web_popup_codes_contact_fkey;
COMMIT;
