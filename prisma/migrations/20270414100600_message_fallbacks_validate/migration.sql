-- v2.3-d: validates what 20270414100100, 100200, 100400 and 100500 added NOT VALID. VALIDATE CONSTRAINT holds SHARE UPDATE EXCLUSIVE, so reads and
-- writes continue; the new columns are NULL everywhere and the new tables are empty.
-- If it aborts on lock_timeout: prisma migrate resolve --rolled-back 20270414100600_message_fallbacks_validate.
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_fallback_rule_check;
ALTER TABLE broadcasts VALIDATE CONSTRAINT broadcasts_fallback_max_check;
ALTER TABLE commerce_event_rules VALIDATE CONSTRAINT commerce_event_rules_fallback_rule_check;
ALTER TABLE message_fallbacks VALIDATE CONSTRAINT message_fallbacks_contact_fkey;
ALTER TABLE message_fallback_steps VALIDATE CONSTRAINT message_fallback_steps_sms_fkey;

COMMIT;
