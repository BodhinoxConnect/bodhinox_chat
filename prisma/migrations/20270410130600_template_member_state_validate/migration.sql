-- A02: validates the two keys added NOT VALID in 20270410130300 and 20270410130400. The table is new, so there is next to
-- nothing to check, and row writes go on meanwhile.
-- If this fails, nothing is applied: prisma migrate resolve --rolled-back 20270410130600_template_member_state_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE template_member_state
  VALIDATE CONSTRAINT template_member_state_template_fkey,
  VALIDATE CONSTRAINT template_member_state_member_fkey;
COMMIT;
