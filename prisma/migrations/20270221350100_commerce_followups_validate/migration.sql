-- v1.4-c: validates the check and the key added NOT VALID in 20270221350000_commerce_rule_followups and
-- 20270221350020_commerce_event_followups_event_fkey (reads without blocking writes; the column is NULL everywhere and the table is empty).
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270221350100_commerce_followups_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE commerce_event_rules VALIDATE CONSTRAINT commerce_event_rules_followups_check;
ALTER TABLE commerce_event_followups VALIDATE CONSTRAINT commerce_event_followups_event_fkey;

COMMIT;
