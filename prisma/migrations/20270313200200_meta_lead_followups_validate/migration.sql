-- ie-d: validates the key added NOT VALID in 20270313200100. The table is new, so there is next to nothing to check, and
-- row writes go on meanwhile.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270313200200_meta_lead_followups_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE meta_lead_followups VALIDATE CONSTRAINT meta_lead_followups_lead_fkey;
COMMIT;
