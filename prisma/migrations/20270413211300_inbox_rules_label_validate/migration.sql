-- A04: validates what 20270413211100 added NOT VALID. Row writes go on meanwhile.
-- If this fails (lock timeout), nothing is applied: prisma migrate resolve --rolled-back 20270413211300_inbox_rules_label_validate, then deploy again.
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE inbox_rules
  VALIDATE CONSTRAINT inbox_rules_label_fkey;
COMMIT;
