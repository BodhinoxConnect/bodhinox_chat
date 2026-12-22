-- ie-g: validates the key added NOT VALID in 20270314200100. The table is new, so there is next to nothing to check, and row writes go on
-- meanwhile.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270314200200_indiamart_leads_contact_fkey_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE indiamart_leads VALIDATE CONSTRAINT indiamart_leads_contact_fkey;
COMMIT;
